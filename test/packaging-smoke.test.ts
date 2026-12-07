import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
// @ts-expect-error build.mjs is untyped JS
import { build as buildPortable } from "../desktop/build.mjs";
// @ts-expect-error bundle-core.mjs is untyped JS
import { bundleCore } from "../scripts/bundle-core.mjs";

function httpJson(url: string, method = "POST", body?: unknown): Promise<{ status: number; data: any }> {
  return new Promise((resolvePromise, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined;
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: {
        host: parsed.host,
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data: any = {};
        try { data = JSON.parse(text); } catch {}
        resolvePromise({ status: res.statusCode ?? 500, data });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const ROOT = resolve(".");

async function verifyStagedCore(coreRoot: string, homeDir: string, entry: "source" | "bundled" = "source") {
  const cli = entry === "bundled" ? join(coreRoot, "core-dist", "cli.mjs") : join(coreRoot, "src", "cli.ts");
  assert.ok(existsSync(cli), `missing ${cli}`);
  if (entry === "bundled") assert.ok(existsSync(join(coreRoot, "core-dist", "worker-runner.mjs")), "bundled plugin worker missing");
  const secret = randomBytes(24).toString("base64url");
  const child = spawn(
    process.execPath,
    [...(entry === "bundled" ? [] : ["--experimental-strip-types"]), "--no-warnings", cli, "serve", "--desktop", "--port", "0"],
    {
      cwd: coreRoot,
      env: { ...process.env, CRANE_HOME: homeDir, CRANE_DESKTOP_SECRET: secret },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d.toString(); });
  child.stderr.on("data", (d) => { stderr += d.toString(); });

  try {
    const stateFile = join(homeDir, "state", "desktop.json");
    const deadline = Date.now() + 20_000;
    let port = 0;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Core exited prematurely (${child.exitCode}): ${stderr || stdout}`);
      }
      if (existsSync(stateFile)) {
        try {
          const data = JSON.parse(readFileSync(stateFile, "utf8"));
          if (data?.pid === child.pid && Number.isInteger(data?.port) && data.port > 0) {
            port = data.port;
            break;
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(port > 0, `Core did not publish desktop.json in time. stderr=${stderr}`);

    const baseUrl = `http://127.0.0.1:${port}`;
    const pingRes = await fetch(`${baseUrl}/api/ping`);
    assert.equal(pingRes.status, 200);
    const bootRes = await httpJson(`${baseUrl}/api/desktop/bootstrap`, "POST", { secret });
    assert.equal(bootRes.status, 200);
    const { token } = bootRes.data as { token: string };
    assert.ok(token?.startsWith("crd_"));

    const healthRes = await fetch(`${baseUrl}/api/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean };
    assert.equal(health.ok, true);

    const termRes = await fetch(`${baseUrl}/api/terminals`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ threadKey: "pkg-smoke", cwd: coreRoot }),
    });
    assert.equal(termRes.status, 201);
    const term = (await termRes.json()) as { id: string; running: boolean };
    assert.ok(term.id, "terminal should be created cleanly in staged core layout");

    await fetch(`${baseUrl}/api/terminals/${encodeURIComponent(term.id)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }).catch(() => {});
  } finally {
    try { child.kill(); } catch {}
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) return resolveExit();
      const timer = setTimeout(() => resolveExit(), 3000);
      child.once("exit", () => { clearTimeout(timer); resolveExit(); });
    });
  }
}

test("Electron extraResources core layout cold-starts and creates terminal without desktop/ directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crane-pkg-electron-"));
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, "desktop", "electron", "package.json"), "utf8"));
    const extraResources = pkg.build.extraResources as Array<{ from: string; to: string }>;
    const electronDir = join(ROOT, "desktop", "electron");
    // The dist:* scripts bundle the Core before electron-builder runs; do the same here, into a scratch copy.
    const coreDist = extraResources.find((r) => r.to === "core/core-dist");
    assert.ok(coreDist, "Electron package must ship the pre-bundled Core (core/core-dist)");
    for (const script of ["dist:linux", "dist:win", "dist:mac", "dist:dir"]) {
      assert.match(pkg.scripts[script], /bundle-core\.mjs.*electron-builder/, `${script} must bundle the Core first`);
    }
    bundleCore({ out: resolve(electronDir, coreDist.from), log: () => {} });
    for (const item of extraResources) {
      const src = resolve(electronDir, item.from);
      const dst = resolve(dir, item.to);
      mkdirSync(resolve(dst, ".."), { recursive: true });
      cpSync(src, dst, { recursive: true });
    }
    const coreRoot = join(dir, "core");
    assert.equal(existsSync(join(coreRoot, "desktop")), false, "packaged core must stay self-contained without desktop/");
    await verifyStagedCore(coreRoot, join(dir, "home"), "bundled");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
});

test("Portable desktop/build.mjs staged layout cold-starts and creates terminal without desktop/ directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crane-pkg-portable-"));
  try {
    const outDir = join(dir, "dist", "Crane");
    buildPortable({ out: outDir, skipCompile: true, log: () => {} });
    assert.equal(existsSync(join(outDir, "desktop")), false, "portable bundle must stay self-contained without desktop/");
    await verifyStagedCore(outDir, join(dir, "home"));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
});
