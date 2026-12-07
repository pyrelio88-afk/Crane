// BX-P MCP stdio 子进程生命周期复现。只起本机 node 子进程（repro 夹具 bx-p-fixture-mcp.mjs），不联网，不调用上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Crane } from "../src/engine.ts";
import { McpClient } from "../src/mcp.ts";
import { RoomMcp } from "../src/room-mcp.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/bx-p-fixture-mcp.mjs", import.meta.url));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const scratch = () => mkdtempSync(join(tmpdir(), "bxp-mcp-"));

test("BX-P01 Crane.close()（SIGTERM / /api/shutdown 走的同一路径）后，MCP 服务器起的孙进程不应继续存活", async (t: TestContext) => {
  const dir = scratch();
  const gpidFile = join(dir, "grandchild.pid");
  const crane = new Crane(tempHome([{ id: "m", name: "m", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false },
    accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }],
    mcpServers: { helper: { command: process.execPath, args: [FIXTURE, "--grandchild", gpidFile] } } }]));
  const failed = await crane.agent("m").mcp.ensureStarted();
  assert.deepEqual(failed, []);
  const gpid = Number(readFileSync(gpidFile, "utf8"));
  t.after(() => { try { process.kill(gpid, "SIGKILL"); } catch {} });
  assert.ok(alive(gpid), "孙进程已启动");
  await crane.close();
  await sleep(500);
  assert.equal(alive(gpid), false, `crane.close() 之后 MCP 服务器的孙进程 ${gpid} 仍在运行（只关了 stdin / 只信号了直接子进程）`);
});

test("BX-P01b McpClient.close()：服务器靠 stdin EOF 退出时，它的子进程完全没被信号到", async (t: TestContext) => {
  const dir = scratch();
  const gpidFile = join(dir, "grandchild.pid");
  const c = new McpClient("x", { command: process.execPath, args: [FIXTURE, "--grandchild", gpidFile] }, { env: { PATH: process.env.PATH ?? "" }, cwd: dir });
  await c.start();
  const gpid = Number(readFileSync(gpidFile, "utf8"));
  t.after(() => { try { process.kill(gpid, "SIGKILL"); } catch {} });
  await c.close();
  await sleep(300);
  assert.equal(alive(gpid), false, `close() 之后孙进程 ${gpid} 存活`);
});

test("BX-P02 群聊 MCP：每个成员回合都新起一个 stdio 服务器进程（不复用）", async (t: TestContext) => {
  const model = await fakeModel([{ text: "收到。" }]);
  const dirs = tempHome([
    { id: "ra", name: "甲", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "local-test-key" }] },
    { id: "rb", name: "乙", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "local-test-key" }] },
  ]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());
  const pidFile = join(dirs.home, "spawned.pids");
  const room = crane.rooms.create(["ra", "rb"], "MCP 群") as any;
  crane.roomMcp.change(room.id, { mcpServers: { helper: { command: process.execPath, args: [FIXTURE, "--pidfile", pidFile] } } });
  for (let i = 0; i < 4; i++) {
    crane.rooms.post(room.id, `第 ${i} 句 @甲 @乙`);
    for (let w = 0; w < 500 && crane.rooms.isRunning(room.id); w++) await sleep(10);
  }
  const spawned = existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim().split("\n").length : 0;
  assert.ok(spawned > 0, "MCP 服务器确实被启动过");
  assert.ok(spawned <= 2, `4 条群消息共启动了 ${spawned} 个 MCP 服务器进程（每个成员回合 spawn + 握手 + 关闭一次）`);
});

test("BX-P03 群聊 MCP 挂起不回 initialize：第二个成员回合不应再等一次启动超时（失败被记住）", { timeout: 90_000 }, async (t: TestContext) => {
  // 修复后群聊 MCP manager 按「群聊 + 成员 + 配置」缓存，回合结束不再关闭；关闭由 RoomMcp（删除群聊、改配置、crane.close()、空闲超时）负责。
  const home = scratch();
  const rm = new RoomMcp(home);
  t.after(() => rm.closeAll());
  rm.change("r1", { mcpServers: { hung: { command: process.execPath, args: [FIXTURE, "--hang-init"] } } });
  const role: any = { id: "ra", workspace: home, network: { mode: "open" } };
  const times: number[] = [];
  for (let i = 0; i < 2; i++) {
    const m = rm.open("r1", role)!;
    const t0 = Date.now();
    const failed = await m.ensureStarted({ reportFailed: true });
    times.push(Date.now() - t0);
    assert.equal(failed.length, 1, `第 ${i + 1} 次打开应报告挂起的服务器不可用`);
  }
  assert.ok(times[1] < 5_000, `第二个群聊回合仍被挂起的 MCP 服务器拖住 ${Math.round(times[1] / 1000)} s（第一次 ${Math.round(times[0] / 1000)} s）；每个成员回合都会这样`);
});

test("BX-P01c MCP 服务器崩溃（直接子进程被杀）后，它留下的孙进程也被清理", async (t: TestContext) => {
  const dir = scratch();
  const gpidFile = join(dir, "grandchild.pid");
  const c = new McpClient("x", { command: process.execPath, args: [FIXTURE, "--grandchild", gpidFile] }, { env: { PATH: process.env.PATH ?? "" }, cwd: dir });
  t.after(() => c.close());
  await c.start();
  const gpid = Number(readFileSync(gpidFile, "utf8"));
  t.after(() => { try { process.kill(gpid, "SIGKILL"); } catch {} });
  (c as any).t.child.kill("SIGKILL");
  for (let w = 0; w < 100 && alive(gpid); w++) await sleep(20);
  assert.equal(alive(gpid), false, `服务器崩溃 2 s 后孙进程 ${gpid} 仍在运行`);
});

test("BX-P04 stdout 不带换行的输出无上限缓冲：服务器往 stdout 写 200 MB 无换行字节，Core 堆随之增长", { timeout: 90_000 }, async () => {
  const dir = scratch();
  const c = new McpClient("x", { command: process.execPath, args: [FIXTURE, "--nonl", "200"], startupTimeoutMs: 12_000 }, { env: { PATH: process.env.PATH ?? "" }, cwd: dir });
  (globalThis as any).gc?.();
  const before = process.memoryUsage();
  let peakHeap = 0, peakRss = 0;
  const timer = setInterval(() => { const m = process.memoryUsage(); peakHeap = Math.max(peakHeap, m.heapUsed + m.external); peakRss = Math.max(peakRss, m.rss); }, 20);
  let err: any;
  try { await c.start(); } catch (e) { err = e; }
  clearInterval(timer);
  await c.close();
  const grewMB = (peakHeap - before.heapUsed - before.external) / 1048576;
  const rssMB = (peakRss - before.rss) / 1048576;
  assert.ok(grewMB < 64 && rssMB < 128, `一行未结束的 stdout 让 Core 的 heap+external 峰值增长 ${grewMB.toFixed(0)} MB、rss 增长 ${rssMB.toFixed(0)} MB（start ${err ? "失败: " + err.message.slice(0, 80) : "成功"}）`);
});

