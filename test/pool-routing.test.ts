import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPool } from "../src/accounts.ts";
import { fakeModel } from "./helpers.ts";

// Lock the in-pool routing semantics (VaultProvider.mode → poolMode on each expanded slot).
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
const slot = (id: string, poolMode: string, extra: any = {}) => ({ id, provider: "openai" as const, baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKey: `sk-${id}`, priority: 0, poolMode, ...extra });
const ids = (pool: AccountPool) => pool.order().map((s) => s.cfg.id);
const st = (pool: AccountPool, id: string) => pool.slots.find((s) => s.cfg.id === id)!.st;

test("routing: two modes mixed in one tier keep their own semantics", () => {
  const pool = new AccountPool([slot("a1", "order"), slot("b1", "usage"), slot("a2", "order"), slot("b2", "usage")] as any);
  st(pool, "a1").okCount = 9;              // order ignores usage
  st(pool, "b1").okCount = 3;
  assert.deepEqual(ids(pool), ["a1", "a2", "b2", "b1"]);
  st(pool, "b2").okCount = 5;
  assert.deepEqual(ids(pool), ["a1", "a2", "b1", "b2"]);
});

test("routing: fast with no history keeps the configured order; measured slots go first", () => {
  const pool = new AccountPool([slot("f1", "fast"), slot("f2", "fast"), slot("f3", "fast")] as any);
  assert.deepEqual(ids(pool), ["f1", "f2", "f3"]);
  st(pool, "f3").ttftMs = 400; st(pool, "f2").ttftMs = 120;
  assert.deepEqual(ids(pool), ["f2", "f3", "f1"]);
});

test("routing: usage moves to the next account after one success", async () => {
  const model = await fakeModel([{ text: "one" }, { text: "two" }, { text: "three" }]);
  const pool = new AccountPool([slot("u1", "usage", { baseUrl: model.url }), slot("u2", "usage", { baseUrl: model.url })] as any);
  for (let i = 0; i < 3; i++) await pool.complete(req);
  assert.deepEqual(model.requests.map((r: any) => r.headers.authorization), ["Bearer sk-u1", "Bearer sk-u2", "Bearer sk-u1"]);
  assert.equal(st(pool, "u1").okCount, 2); assert.equal(st(pool, "u2").okCount, 1);
});

test("routing: fast records a real first-token latency (non-negative, per request)", async () => {
  const model = await fakeModel([{ text: "hello", stallMs: 40 }, { text: "hi" }]);
  const pool = new AccountPool([slot("slow", "fast", { baseUrl: model.url }), slot("quick", "fast", { baseUrl: model.url })] as any);
  await pool.complete(req, { onDelta: () => {} });
  const t = st(pool, "slow").ttftMs!;
  assert.ok(t >= 30 && t < 10_000, `ttft ${t} ms`);
  assert.deepEqual(ids(pool), ["slow", "quick"], "measured slot first, unmeasured after");
  await pool.complete(req, { onDelta: () => {} });   // still slow first (only known one)
  assert.ok(st(pool, "slow").ttftMs! >= 0);
});

test("routing: a corrupt (negative) saved ttft from older builds is treated as unmeasured", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const file = join(mkdtempSync(join(tmpdir(), "crane-ttft-")), "pool.json");
  writeFileSync(file, JSON.stringify({ version: 1, accounts: { f1: { ttftMs: -1794900084998 }, f2: { ttftMs: 300 } } }));
  const pool = new AccountPool([slot("f1", "fast"), slot("f2", "fast")] as any, { stateFile: file });
  assert.equal(st(pool, "f1").ttftMs, undefined);
  assert.deepEqual(ids(pool), ["f2", "f1"]);
});

test("routing: drain sticks to the last account that succeeded and does not switch back", async () => {
  const model = await fakeModel([{ text: "a" }, { status: 429, retryAfter: 1 }, { text: "b" }, { text: "b again" }]);
  const pool = new AccountPool([slot("d1", "drain", { baseUrl: model.url }), slot("d2", "drain", { baseUrl: model.url })] as any);
  assert.deepEqual(ids(pool), ["d1", "d2"], "never-used accounts keep list order");
  await pool.complete(req);                                   // d1 serves
  await pool.complete(req);                                   // d1 is rate-limited → d2 serves
  assert.deepEqual(model.requests.map((r: any) => r.headers.authorization), ["Bearer sk-d1", "Bearer sk-d1", "Bearer sk-d2"]);
  st(pool, "d1").cooldownUntil = 0;                           // d1 recovers (its last success is older)…
  st(pool, "d2").lastOkAt = Date.now() + 1;                   // (same-millisecond guard)
  await pool.complete(req);                                   // …but drain stays on d2
  assert.equal(model.requests.at(-1).headers.authorization, "Bearer sk-d2");
  assert.deepEqual(ids(pool).slice(0, 1), ["d2"]);
});

test("routing: the vault accepts drain, smart and pace and still rejects unknown modes", async () => {
  const { ProviderVault } = await import("../src/vault.ts");
  const { tempHome } = await import("./helpers.ts");
  const vault = new ProviderVault(tempHome([]).home);
  const p = vault.add({ preset: "deepseek", key: "sk-test-12345678", mode: "drain", defaultModel: "m" });
  assert.equal(p.mode, "drain");
  assert.equal(vault.expand({ id: "x", use: p.id }, "r")[0].poolMode, "drain");
  assert.equal(vault.update(p.id, { mode: "pace" }).mode, "pace");
  assert.equal(vault.update(p.id, { mode: "smart" }).mode, "smart");
  assert.equal(vault.update(p.id, { mode: "weight" }).mode, "weight");
  assert.equal(vault.update(p.id, { mode: "cheap" }).mode, "cheap");
  assert.equal(vault.update(p.id, { mode: "expiring" }).mode, "expiring");
  assert.throws(() => vault.update(p.id, { mode: "bogus" as any }), { status: 400 });
  assert.equal(vault.update(p.id, { affinity: "strict" }).affinity, "strict");
  assert.equal(vault.expand({ id: "x", use: p.id }, "r")[0].poolAffinity, "strict");
  assert.throws(() => vault.update(p.id, { affinity: "sticky" as any }), { status: 400 });
});
