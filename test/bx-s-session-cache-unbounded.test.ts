// BX-S: Crane.session() 把每个被访问过的会话（连同全部事件）放进 this.logs，永不淘汰；不存在的会话 id 也会建一个空 SessionLog 常驻。
// 任一已登录设备对随机 sid 发 GET …/events?stream=0 或 …/review，就能让常驻表无限增长；长跑时打开过的所有历史都常驻内存。不调用上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

test("BX-S session cache: unknown session ids must not be cached (and the cache must be bounded)", async (t: TestContext) => {
  const crane = new Crane(tempHome([{ id: "coder", name: "c", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] }]));
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  const { token } = devices.create("bx");
  const before = (crane as any).logs.size as number;
  const statuses = new Set<number>();
  for (let i = 0; i < 300; i++) {
    const r = await fetch(`http://127.0.0.1:${port}/api/roles/coder/sessions/no-such-${i}/events?since=0&stream=0`, { headers: { authorization: `Bearer ${token}` } });
    statuses.add(r.status); await r.text();
  }
  const grown = (crane as any).logs.size - before;
  assert.ok(grown < 300, `300 requests for sessions that do not exist left ${grown} resident SessionLogs (statuses ${[...statuses]})`);
});
