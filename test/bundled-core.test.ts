// 预打包 Core（scripts/bundle-core.mjs → core-dist/）里的插件 worker 仍能在 Node 权限模型下运行，
// 且只放行打包目录的读权限（不是整个安装目录）。插件是临时目录里的本地模块，不调用任何上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
// @ts-expect-error bundle-core.mjs is untyped JS
import { bundleCore } from "../scripts/bundle-core.mjs";

const ROOT = resolve(".");

test("bundled Core: plugin worker runs from core-dist/worker-runner.mjs with read access limited to core-dist", async (t: TestContext) => {
  const out = mkdtempSync(join(tmpdir(), "crane-core-dist-"));
  let dir: string | undefined;
  let home: string | undefined;
  let host: { closeAll(): Promise<void> } | undefined;
  t.after(async () => {
    // Stop the worker before deleting its cwd on Windows; otherwise rmSync(dir) throws EPERM and aborts host.closeAll().
    try { await host?.closeAll(); }
    finally {
      for (const dirPath of [home, dir, out]) {
        if (dirPath) rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });
  const { files } = bundleCore({ out, log: () => {} });
  assert.deepEqual(files.map((f: { file: string }) => f.file).sort(), [join(out, "cli.mjs"), join(out, "worker-runner.mjs")].sort());

  // Bundle the host the same way the Core bundle carries it, beside the bundled runner.
  const esbuild = createRequire(join(ROOT, "ui", "package.json"))("esbuild");
  esbuild.buildSync({
    entryPoints: [join(ROOT, "src", "plugins", "host-worker.ts")], outfile: join(out, "host.mjs"),
    bundle: true, platform: "node", format: "esm", target: "node22", packages: "external", logLevel: "warning",
  });
  const { PluginHost } = await import(pathToFileURL(join(out, "host.mjs")).href);

  dir = mkdtempSync(join(tmpdir(), "crane-bundled-plugin-"));
  writeFileSync(join(dir, "index.mjs"), `export default { listModels: async () => ["bundled-ok"] };\n`);
  const p = { id: "bnd", kind: "provider-auth", name: "bnd", version: "1.0.0", enabled: true, installDir: dir, entryPath: join(dir, "index.mjs"), source: { type: "local" }, riskStatus: "ok", egressAllow: [], agents: [] };
  home = mkdtempSync(join(tmpdir(), "crane-bundled-home-"));
  const pluginHost = new PluginHost(home, { getInstalled: (id: string) => (id === p.id ? p : undefined) });
  host = pluginHost;

  assert.deepEqual(await pluginHost.invoke("bnd", "listModels", [{}], { timeoutMs: 10_000 }), ["bundled-ok"]);
  const child = pluginHost.workers.get("bnd").child;
  const args: string[] = child.spawnargs;
  assert.ok(args.includes(join(out, "worker-runner.mjs")), `worker must run the bundled runner: ${args.join(" ")}`);
  assert.ok(args.includes(`--allow-fs-read=${out}`), `read access must be limited to the bundle folder: ${args.join(" ")}`);
  assert.ok(existsSync(join(out, "worker-runner.mjs")));
});
