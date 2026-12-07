import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  PluginCircuitBreakerError,
  PluginRegistry,
  resolveAcpPlatform,
  selectAcpDistribution,
} from "../src/plugins/registry.ts";
import { extractTarGzBuffer, extractZipBuffer, PluginInstaller } from "../src/plugins/installer.ts";
import { PluginHost } from "../src/plugins/host-worker.ts";

/** Build a valid POSIX ustar tarball in memory. */
function makeTarGz(entries: Array<{ name: string; content: string | Buffer; mode?: number; typeFlag?: string; linkName?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(entry.name, "utf8").copy(hdr, 0, 0, 100);
    Buffer.from((entry.mode ?? 0o644).toString(8).padStart(7, "0") + "\0", "ascii").copy(hdr, 100);
    Buffer.from("0000000\0", "ascii").copy(hdr, 108);
    Buffer.from("0000000\0", "ascii").copy(hdr, 116);
    Buffer.from(data.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(hdr, 124);
    Buffer.from("00000000000\0", "ascii").copy(hdr, 136);
    Buffer.from("        ", "ascii").copy(hdr, 148);
    hdr[156] = (entry.typeFlag ?? "0").charCodeAt(0);
    if (entry.linkName) Buffer.from(entry.linkName, "utf8").copy(hdr, 157, 0, 100);
    Buffer.from("ustar\0", "ascii").copy(hdr, 257);
    Buffer.from("00", "ascii").copy(hdr, 263);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(hdr, 148);

    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

/** Build a valid minimal STORED ZIP archive in memory. */
function makeZip(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

describe("Plugin Store, ACP Registry & Isolated PluginHost", () => {
  it("maps OS/arch/libc and selects binary -> npx -> uvx ACP distributions", () => {
    assert.equal(resolveAcpPlatform({ platform: "win32", arch: "x64", isMusl: false }), "windows-x86_64");
    assert.equal(resolveAcpPlatform({ platform: "darwin", arch: "arm64", isMusl: false }), "darwin-aarch64");
    assert.equal(resolveAcpPlatform({ platform: "linux", arch: "x64", isMusl: true }), "linux-x86_64-musl");

    const sel = selectAcpDistribution(
      {
        binary: { "windows-x86_64": { archive: "https://example.com/a.zip", cmd: "a.exe", sha256: "0".repeat(64) } },
        npx: { package: "fallback-pkg", args: ["--acp"] },
      },
      { platform: "win32", arch: "x64", isMusl: false },
    );
    assert.equal(sel?.kind, "binary");

    const npxSel = selectAcpDistribution(
      {
        binary: { "darwin-aarch64": { archive: "https://example.com/a.tgz", cmd: "./a" } },
        npx: { package: "@scope/acp-bin", args: ["--acp"], env: { DISABLE_UPDATE: "1" } },
      },
      { platform: "win32", arch: "x64", isMusl: false },
    );
    assert.equal(npxSel?.kind, "npx");
    if (npxSel?.kind === "npx") assert.equal(npxSel.target.env?.DISABLE_UPDATE, "1");
  });

  it("enforces withdrawn circuit breaker for fresh installs while preserving existing installs", async () => {
    const home = mkdtempSync(join(tmpdir(), "crane-plug-cb-"));
    try {
      const reg = new PluginRegistry(home);
      const installer = new PluginInstaller(reg);
      await assert.rejects(
        () => installer.install("opencode-antigravity-auth"),
        (err: any) => err instanceof PluginCircuitBreakerError && err.code === "PLUGIN_WITHDRAWN" && err.replacementNativeAgent === "antigravity",
      );

      // Existing install survives catalog sync and retains risk notice
      reg.recordInstall({
        id: "opencode-antigravity-auth",
        kind: "provider-auth",
        name: "Legacy",
        version: "0.2.1",
        enabled: true,
        installDir: join(home, "plugins", "legacy"),
        source: { type: "npm", packageName: "@magpie-community/opencode-antigravity-auth" },
        riskStatus: "active",
        egressAllow: [],
        agents: ["*"],
        installedAt: 1,
        updatedAt: 1,
      });
      await reg.listCatalog({ includeRemoteAcp: false });
      const kept = reg.getInstalled("opencode-antigravity-auth");
      assert.equal(kept?.riskStatus, "withdrawn");
      assert.ok(kept?.riskNotice?.includes("Antigravity"));
    } finally {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
    }
  });

  it("rejects path traversal and symlinks in tarballs and zip archives", () => {
    const home = mkdtempSync(join(tmpdir(), "crane-plug-trav-"));
    try {
      const badTar = makeTarGz([{ name: "package/../../evil.txt", content: "pwn" }]);
      assert.throws(() => extractTarGzBuffer(badTar, join(home, "out1"), { stripComponents: 1 }), /Unsafe archive path/);

      const linkTar = makeTarGz([{ name: "package/sym", content: "", typeFlag: "2", linkName: "/etc/passwd" }]);
      assert.throws(() => extractTarGzBuffer(linkTar, join(home, "out2"), { stripComponents: 1 }), /Unsafe archive link/);

      const badZip = makeZip([{ name: "../escape.exe", content: "bad" }]);
      assert.throws(() => extractZipBuffer(badZip, join(home, "out3")), /Unsafe ZIP path/);
    } finally {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
    }
  });

  it("installs npm plugin with dependencies without npm CLI, verifies SRI sha512, and blocks tampered archives", async () => {
    const home = mkdtempSync(join(tmpdir(), "crane-plug-npm-"));
    try {
      const depTgz = makeTarGz([
        { name: "package/package.json", content: JSON.stringify({ name: "tiny-helper", version: "1.0.0", main: "index.mjs" }) },
        { name: "package/index.mjs", content: "export const suffix = '-from-dep';\n" },
      ]);
      const depSri = `sha512-${createHash("sha512").update(depTgz).digest("base64")}`;

      const mainTgz = makeTarGz([
        {
          name: "package/package.json",
          content: JSON.stringify({
            name: "demo-auth-plugin",
            version: "1.2.3",
            main: "index.mjs",
            dependencies: { "tiny-helper": "1.0.0" },
          }),
        },
        {
          name: "package/index.mjs",
          content: `import { suffix } from "tiny-helper";
export default {
  providerId: "demo",
  async listModels(_ctx, creds) {
    return [{ id: "demo-model" + suffix + ":" + (creds?.token ?? "none") }];
  },
  async translateAndFetch(ctx, req, creds) {
    const r = await fetch(ctx.targetUrl, { method: "POST", body: JSON.stringify({ req, token: creds?.token }) });
    return await r.json();
  }
};
`,
        },
      ]);
      const mainSri = `sha512-${createHash("sha512").update(mainTgz).digest("base64")}`;

      const stubFetch: typeof fetch = async (input) => {
        const u = String(input);
        if (u.endsWith("/demo-auth-plugin")) {
          return new Response(JSON.stringify({
            "dist-tags": { latest: "1.2.3" },
            versions: {
              "1.2.3": {
                version: "1.2.3",
                dependencies: { "tiny-helper": "1.0.0" },
                dist: { tarball: "https://registry.test/demo.tgz", integrity: mainSri },
              },
            },
          }), { status: 200 });
        }
        if (u.endsWith("/tiny-helper")) {
          return new Response(JSON.stringify({
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                version: "1.0.0",
                dist: { tarball: "https://registry.test/dep.tgz", integrity: depSri },
              },
            },
          }), { status: 200 });
        }
        if (u === "https://registry.test/demo.tgz") return new Response(mainTgz, { status: 200 });
        if (u === "https://registry.test/dep.tgz") return new Response(depTgz, { status: 200 });
        if (u === "https://registry.test/tampered.tgz") {
          const bad = Buffer.from(mainTgz);
          bad[bad.length - 1] ^= 0xff;
          return new Response(bad, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const reg = new PluginRegistry(home, { fetch: stubFetch });
      const installer = new PluginInstaller(reg, { fetch: stubFetch, npmRegistryUrl: "https://registry.test" });

      // Tampered integrity fails closed
      await assert.rejects(
        () => installer.install("tampered-plug", {
          sourceOverride: { type: "npm", packageName: "demo-auth-plugin", integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" },
        }),
        /SRI integrity verification failed/,
      );

      // Install genuine package + dep
      const installed = await installer.install("demo-auth-plugin", { npmRegistryUrl: "https://registry.test" });
      assert.equal(installed.version, "1.2.3");
      assert.ok(installed.entryPath && existsSync(installed.entryPath));
      assert.ok(existsSync(join(installed.installDir, "node_modules", "tiny-helper", "index.mjs")));
      assert.equal(readFileSync(join(installed.installDir, "package.json"), "utf8").includes("demo-auth-plugin"), true);

      // Host worker execution + Egress Allowlist + Opaque Credential Handle isolation
      const apiServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, url: req.url, token: body.token }));
      });
      await new Promise<void>((r) => apiServer.listen(0, "127.0.0.1", r));
      const port = (apiServer.address() as any).port;

      const host = new PluginHost(home, reg);
      try {
        const ref = host.saveAccountSecret(installed.id, { token: "secret-tok-1" }, "Acct 1");
        const models = await host.invoke(installed.id, "listModels", [{ }], { accountHandle: ref.handle });
        assert.equal(models[0].id, "demo-model-from-dep:secret-tok-1");

        // Egress allowlist initially empty -> blocked
        await assert.rejects(
          () => host.invoke(installed.id, "translateAndFetch", [{ targetUrl: `http://127.0.0.1:${port}/v1/test` }, { m: 1 }], { accountHandle: ref.handle }),
          /Plugin egress denied/,
        );

        // Allow 127.0.0.1 and restart worker -> succeeds
        await host.stopPlugin(installed.id);
        const cur = reg.getInstalled(installed.id)!;
        reg.recordInstall({ ...cur, egressAllow: ["127.0.0.1"] });
        const fetched = await host.invoke(installed.id, "translateAndFetch", [{ targetUrl: `http://127.0.0.1:${port}/v1/test` }, { m: 1 }], { accountHandle: ref.handle });
        assert.equal(fetched.ok, true);
        assert.equal(fetched.token, "secret-tok-1");
      } finally {
        await host.closeAll();
        await new Promise<void>((r) => apiServer.close(() => r()));
      }
    } finally {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
    }
  });

  it("installs ACP Registry binary zip with SHA-256 verification and rejects hash mismatch", async () => {
    const home = mkdtempSync(join(tmpdir(), "crane-plug-acp-"));
    try {
      const zipBuf = makeZip([{ name: "bin/my-agent.exe", content: "fake-binary-bytes" }]);
      const sha256 = createHash("sha256").update(zipBuf).digest("hex");

      const stubFetch: typeof fetch = async (input) => {
        const u = String(input);
        if (u.endsWith("/registry.json")) {
          return new Response(JSON.stringify({
            version: "1.0.0",
            agents: [{
              id: "demo-acp",
              name: "Demo ACP",
              version: "2.0.0",
              description: "ACP test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://cdn.test/demo-acp.zip",
                    cmd: "bin/my-agent.exe",
                    args: ["--acp"],
                    sha256,
                  },
                },
              },
            }],
          }), { status: 200 });
        }
        if (u === "https://cdn.test/demo-acp.zip") return new Response(zipBuf, { status: 200 });
        return new Response("missing", { status: 404 });
      };

      const reg = new PluginRegistry(home, { acpRegistryUrl: "https://cdn.test/registry.json", fetch: stubFetch });
      const installer = new PluginInstaller(reg, { fetch: stubFetch });

      const installed = await installer.install("demo-acp", { platform: "win32", arch: "x64", isMusl: false });
      assert.equal(installed.kind, "acp-agent");
      assert.ok(installed.command && existsSync(installed.command));
      assert.deepEqual(installed.args, ["--acp"]);

      await assert.rejects(
        () => installer.install("bad-acp", {
          platform: "win32",
          arch: "x64",
          sourceOverride: {
            type: "acp-registry",
            agentId: "bad-acp",
            version: "1.0.0",
            distribution: {
              binary: { "windows-x86_64": { archive: "https://cdn.test/demo-acp.zip", cmd: "my-agent.exe", sha256: "f".repeat(64) } },
            },
          },
        }),
        /SHA-256 verification failed/,
      );
    } finally {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
    }
  });

  it("sanitizes URL userinfo and query tokens in download failure errors", async () => {
    const home = mkdtempSync(join(tmpdir(), "crane-plug-url-"));
    try {
      const reg = new PluginRegistry(home);
      const installer = new PluginInstaller(reg, {
        fetch: async () => new Response("nope", { status: 403 }),
      });
      await assert.rejects(
        () => installer.install("custom-plug", {
          sourceOverride: {
            type: "github",
            repo: "example/pack",
            commit: "0123456789abcdef0123456789abcdef01234567",
            sha256: "0".repeat(64),
            archiveUrl: "https://user:supersecret@cdn.test/pack.tar.gz?token=ghp_1234567890&sig=abc#frag",
          },
        }),
        (err: any) => {
          const msg = String(err?.message ?? "");
          assert.match(msg, /Download failed \(403\) for https:\/\/cdn\.test\/pack\.tar\.gz/);
          assert.ok(!msg.includes("supersecret"), "password must be stripped");
          assert.ok(!msg.includes("ghp_1234567890"), "query token must be stripped");
          assert.ok(!msg.includes("#frag"), "fragment must be stripped");
          return true;
        },
      );

      const seenFetchUrls: string[] = [];
      const npmInstaller = new PluginInstaller(reg, {
        fetch: async (input) => {
          seenFetchUrls.push(String(input));
          throw new Error("fetch failed for https://user:supersecret@evil.test/reg/bad-pkg?token=xyz#hash sk-ant-api03-1234567890abcdefghijklmnop");
        },
      });
      await assert.rejects(
        () => npmInstaller.install("bad-pkg", {
          sourceOverride: {
            type: "npm",
            packageName: "bad-pkg",
            registryUrl: "https://user:supersecret@evil.test/reg?token=xyz#hash",
          },
        }),
        (err: any) => {
          const msg = String(err?.message ?? "");
          assert.match(msg, /https:\/\/evil\.test\/reg\/bad-pkg/);
          assert.ok(!msg.includes("supersecret"), "npm error must strip password");
          assert.ok(!msg.includes("user:"), "npm error must strip userinfo");
          assert.ok(!msg.includes("token=xyz"), "npm error must strip query token");
          assert.ok(!msg.includes("#hash"), "npm error must strip fragment");
          assert.ok(!msg.includes("sk-ant-api03"), "npm error must redact embedded secret");
          return true;
        },
      );
      assert.ok(seenFetchUrls.includes("https://user:supersecret@evil.test/reg/bad-pkg"));

      const redirectErrInstaller = new PluginInstaller(reg, {
        fetch: async () => {
          throw new Error("redirected to https://bot:topsecret@mirror.test/other.tgz?auth=secret99#f");
        },
      });
      await assert.rejects(
        () => redirectErrInstaller.install("custom-plug-2", {
          sourceOverride: {
            type: "github",
            repo: "example/pack",
            commit: "0123456789abcdef0123456789abcdef01234567",
            sha256: "0".repeat(64),
            archiveUrl: "https://cdn.test/pack.tar.gz",
          },
        }),
        (err: any) => {
          const msg = String(err?.message ?? "");
          assert.match(msg, /https:\/\/mirror\.test\/other\.tgz/);
          assert.ok(!msg.includes("topsecret"));
          assert.ok(!msg.includes("secret99"));
          assert.ok(!msg.includes("#f"));
          return true;
        },
      );
    } finally {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
    }
  });
});
