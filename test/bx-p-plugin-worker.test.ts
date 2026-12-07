// BX-P 插件 worker（src/plugins/host-worker.ts + worker-runner.ts）生命周期复现。
// 插件是写在临时目录里的本地 JS 模块；egress 只放行 127.0.0.1 上的计数服务器。不调用任何上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PluginHost } from "../src/plugins/host-worker.ts";

const HOST_WORKER = fileURLToPath(new URL("../src/plugins/host-worker.ts", import.meta.url));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function plugin(src: string, egressAllow: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "bxp-plugin-"));
  writeFileSync(join(dir, "index.mjs"), src);
  return { id: "bxp", kind: "provider-auth", name: "bxp", version: "1.0.0", enabled: true, installDir: dir, entryPath: join(dir, "index.mjs"), source: { type: "local" }, riskStatus: "ok", egressAllow, agents: [] } as any;
}
const hostFor = (p: any) => { const home = mkdtempSync(join(tmpdir(), "bxp-home-")); return new PluginHost(home, { getInstalled: (id: string) => (id === p.id ? p : undefined) } as any); };

test("BX-P05 Core 进程异常退出（崩溃守卫 exit(1) / SIGKILL / OOM）后，插件 worker 不随之退出", async (t: TestContext) => {
  // 插件模块里有一个常见的定时器（例如定时刷新 token）。
  const p = plugin(`setInterval(() => {}, 60_000);\nexport default { listModels: async () => ["m"] };\n`);
  const dir = mkdtempSync(join(tmpdir(), "bxp-parent-"));
  const script = join(dir, "parent.mts");
  writeFileSync(script, `
    import { PluginHost } from ${JSON.stringify(pathToFileURL(HOST_WORKER).href)};
    const p = ${JSON.stringify(p)};
    const host = new PluginHost(${JSON.stringify(dir)}, { getInstalled: () => p });
    await host.invoke("bxp", "listModels", [{}]);
    const w = (host as any).workers.get("bxp");
    console.log("WORKER " + w.child.pid);
    process.exit(1); // 与 crash-guard 连续出错时的 exit(1) 相同：不走 crane.close()
  `);
  const parent = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { stdio: ["ignore", "pipe", "inherit"] });
  let out = ""; parent.stdout.on("data", (d) => (out += d));
  await new Promise((r) => parent.once("exit", r));
  const pid = Number(/WORKER (\d+)/.exec(out)?.[1]);
  assert.ok(pid > 0, `父进程输出: ${out}`);
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  await sleep(1500);
  assert.equal(alive(pid), false, `Core 退出 1.5 s 后插件 worker ${pid} 仍在运行（IPC 断开没有处理，成为孤儿）`);
});

test("BX-P06 插件 worker 事件循环卡死：RPC 超时后 worker 不被回收，之后每次调用都等满超时", async (t: TestContext) => {
  const p = plugin(`export default {\n  listModels: async (ctx) => { if (ctx?.hang) for (;;) {} return ["m"]; },\n  checkIn: async () => ({ ok: true }),\n};\n`);
  const host = hostFor(p);
  t.after(() => host.closeAll());
  assert.deepEqual(await host.invoke("bxp", "listModels", [{}], { timeoutMs: 5_000 }), ["m"]);
  await assert.rejects(host.invoke("bxp", "listModels", [{ hang: true }], { timeoutMs: 300 }), /timed out/);
  const results: string[] = [];
  for (let i = 0; i < 3; i++) {
    try { await host.invoke("bxp", "checkIn", [{}], { timeoutMs: 1_500 }); results.push("ok"); }
    catch (e: any) { results.push(e.message); }
  }
  assert.deepEqual(results, ["ok", "ok", "ok"], `卡死的 worker 一直被复用：${JSON.stringify(results)}`);
});

test("BX-P07 插件 worker 崩溃循环：每次调用都重新 fork，没有退避或熔断", async (t: TestContext) => {
  let spawns = 0;
  const counter = createServer((_q, res) => { spawns++; res.end("ok"); });
  await new Promise<void>((r) => counter.listen(0, "127.0.0.1", () => r()));
  t.after(() => { counter.close(); });
  const port = (counter.address() as any).port;
  // 模块加载时报到一次（= 一次 fork），之后每次 listModels 都让 worker 崩溃。
  const p = plugin(`await fetch("http://127.0.0.1:${port}/spawn");\nexport default { listModels: async () => { process.exit(3); } };\n`, [`127.0.0.1:${port}`]);
  const host = hostFor(p);
  t.after(() => host.closeAll());
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) await host.invoke("bxp", "listModels", [{}], { timeoutMs: 5_000 }).catch(() => {});
  const ms = Date.now() - t0;
  assert.ok(spawns <= 3, `10 次调用 fork 了 ${spawns} 个 worker 进程（${ms} ms），崩溃后立即重启、无退避`);
});
