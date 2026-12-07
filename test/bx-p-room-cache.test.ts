// BX-P08 Rooms.cache / maxIds 永不淘汰：每个被打开过的群聊的完整记录都常驻内存（会话缓存已在 BX-S09 限到 32 个空闲，群聊没有）。
// 不调用上游：直接写群聊记录，再用一个新的 Crane 逐个打开。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { tempHome } from "./helpers.ts";

test("BX-P08 打开过的群聊完整记录全部常驻内存，缓存没有上限", async (t: TestContext) => {
  const dirs = tempHome([
    { id: "ra", name: "甲", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] },
    { id: "rb", name: "乙", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] },
  ]);
  const writer = new Crane(dirs);
  const ROOMS = 120, PER = 80, text = "群聊记录。".repeat(400); // ≈2000 字/条
  const ids: string[] = [];
  for (let i = 0; i < ROOMS; i++) {
    const id = (writer.rooms.create(["ra", "rb"], `群 ${i}`) as any).id;
    ids.push(id);
    for (let k = 0; k < PER; k++) (writer.rooms as any).append(id, { from: k % 2 ? "ra" : "user", text, to: [] });
  }
  await writer.close();

  const crane = new Crane(dirs);
  t.after(() => crane.close());
  (globalThis as any).gc?.();
  const before = process.memoryUsage().heapUsed;
  for (const id of ids) crane.rooms.entries(id, 0).length; // UI 逐个点开群聊（或渠道桥接读取）
  (globalThis as any).gc?.();
  const grewMB = (process.memoryUsage().heapUsed - before) / 1048576;
  const cached = (crane.rooms as any).cache.size as number;
  assert.ok(cached <= 32, `打开 ${ROOMS} 个群聊后 ${cached} 份完整记录常驻内存（heap +${grewMB.toFixed(0)} MB），没有淘汰`);
});

test("BX-P08 被淘汰的群聊再次读取时从磁盘恢复，新条目编号接着原来的最大编号", async (t: TestContext) => {
  const dirs = tempHome([
    { id: "ra", name: "甲", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] },
    { id: "rb", name: "乙", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] },
  ]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());
  const first = (crane.rooms.create(["ra", "rb"], "最早") as any).id as string;
  for (let k = 0; k < 5; k++) (crane.rooms as any).append(first, { from: "user", text: `第 ${k} 条`, to: [] });
  for (let i = 0; i < 40; i++) crane.rooms.entries((crane.rooms.create(["ra", "rb"], `群 ${i}`) as any).id, 0);
  assert.equal((crane.rooms as any).cache.has(first), false, "最早的空闲群聊已被淘汰");
  const e = (crane.rooms as any).append(first, { from: "user", text: "再来一条", to: [] });
  assert.equal(e.id, 6);
  assert.deepEqual(crane.rooms.entries(first, 0).map((x: any) => x.id), [1, 2, 3, 4, 5, 6]);
});
