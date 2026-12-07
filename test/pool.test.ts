import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPool, classify, PoolError, REST } from "../src/accounts.ts";
import { HttpError } from "../src/types.ts";
import { fakeModel } from "./helpers.ts";

process.env.POOL_KEY = "sk-pool";
const acct = (id: string, url: string, extra: any = {}) => ({ id, provider: "openai" as const, baseUrl: url, model: "m", apiKeyEnv: "POOL_KEY", ...extra });
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

test("classify: status codes and bilingual keywords", () => {
  const k = (s: number, m = "x") => classify(new HttpError(s, m)).kind;
  assert.equal(k(400), "bad_request");
  assert.equal(k(413), "bad_request");
  assert.equal(k(422), "bad_request");
  assert.equal(k(400, "This model's maximum context length is 65536 tokens"), "bad_request");
  assert.equal(k(500, "context_length_exceeded"), "bad_request");
  assert.equal(k(404), "model_not_found");
  assert.equal(k(400, "Model Not Exist"), "model_not_found");
  assert.equal(k(401), "auth");
  assert.equal(k(403), "auth");
  assert.equal(k(402, "Insufficient Balance"), "no_credit");
  assert.equal(k(400, '{"error":{"message":"余额不足，请充值"}}'), "no_credit");
  assert.equal(k(429, "You exceeded your current quota, please check your plan and billing details"), "no_credit");
  assert.equal(k(429), "rate_limit");
  assert.equal(k(500), "server");
  assert.equal(k(503, "network: ECONNREFUSED"), "server");
  assert.equal(k(529), "server");
});

test("400 / context-length goes straight back to the caller: no failover, no cooldown", async () => {
  const a = await fakeModel([{ status: 400, body: '{"error":"maximum context length exceeded"}' }]);
  const b = await fakeModel([{ text: "B" }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  await assert.rejects(pool.complete(req), (e: any) => e instanceof PoolError && e.kind === "bad_request" && e.status === 400);
  assert.equal(b.requests.length, 0, "must not fail over");
  assert.equal(pool.status()[0].ready, true, "must not cool down");
  await a.close(); await b.close();
});

test("404 marks (account, model) unsupported and fails over", async () => {
  const a = await fakeModel([{ status: 404, body: "model not found" }]);
  const b = await fakeModel([{ text: "B" }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  assert.equal((await pool.complete(req)).text, "B");
  const st = pool.status()[0];
  assert.deepEqual(st.unsupported, ["m"]);
  assert.equal(pool.order().map((s) => s.cfg.id).join(), "B");
  await a.close(); await b.close();
});

test("401 disables the account with a reason; disabled accounts are never tried", async () => {
  const a = await fakeModel([{ status: 401, body: "invalid api key" }]);
  const b = await fakeModel([{ text: "B" }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  await pool.complete(req);
  await pool.complete(req);
  assert.equal(a.requests.length, 1);
  assert.match(pool.status()[0].disabled!, /auth 401/);
  await a.close(); await b.close();
});

test("insufficient balance (余额不足) rests the account 30 minutes", async () => {
  const a = await fakeModel([{ status: 400, body: '{"error":{"message":"账户余额不足"}}' }]);
  const b = await fakeModel([{ text: "B" }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  await pool.complete(req);
  const st = pool.status()[0];
  assert.equal(st.restKind, "no_credit");
  assert.ok(Math.abs(st.cooldownMs - REST.noCreditMs) < 2000);
  await a.close(); await b.close();
});

test("429 honours Retry-After capped at 1h, otherwise 60s doubling to 30min", async () => {
  const a = await fakeModel([{ status: 429, retryAfter: 7200 }, { status: 429 }, { status: 429 }]);
  const b = await fakeModel([{ text: "B" }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  await pool.complete(req);
  assert.ok(Math.abs(pool.status()[0].cooldownMs - 3600_000) < 2000, "capped at 1h");
  const slot = pool.slots[0];
  slot.st.cooldownUntil = 0; await pool.complete(req);
  assert.ok(Math.abs(pool.status()[0].cooldownMs - 120_000) < 2000, "second consecutive 429 → 120s");
  slot.st.cooldownUntil = 0; slot.st.streak = 10; await pool.complete(req);
  assert.ok(Math.abs(pool.status()[0].cooldownMs - REST.rateCapMs) < 2000, "capped at 30 min");
  await a.close(); await b.close();
});

test("5xx backs off 1min doubling to 10min, then success clears it", async () => {
  const a = await fakeModel([{ status: 502 }, { status: 503 }, { text: "A ok" }]);
  const b = await fakeModel([{ text: "B" }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  await pool.complete(req);
  assert.ok(Math.abs(pool.status()[0].cooldownMs - 60_000) < 2000);
  pool.slots[0].st.cooldownUntil = 0; await pool.complete(req);
  assert.ok(Math.abs(pool.status()[0].cooldownMs - 120_000) < 2000);
  pool.slots[0].st.cooldownUntil = 0;
  assert.equal((await pool.complete(req)).text, "A ok");
  assert.equal(pool.status()[0].fails, 0);
  assert.equal(pool.status()[0].cooldownMs, 0);
  await a.close(); await b.close();
});

test("priority tiers are strict; weight is a weighted share within a tier", () => {
  const cfg = [acct("low1", "x", { priority: 1, weight: 100 }), acct("hi1", "x", { priority: 0, weight: 3 }), acct("hi2", "x", { priority: 0, weight: 1 })];
  const firsts: Record<string, number> = {};
  const pool = new AccountPool(cfg);
  for (let i = 0; i < 4000; i++) {
    const o = pool.order().map((s) => s.cfg.id);
    assert.equal(o[2], "low1", "lower tier always last");
    firsts[o[0]] = (firsts[o[0]] ?? 0) + 1;
  }
  const share = firsts.hi1 / 4000;
  assert.ok(share > 0.7 && share < 0.8, `hi1 should win ~75%, got ${share}`);
});

test("legacy configs (no priority anywhere): higher weight is tried first, deterministically", () => {
  const pool = new AccountPool([acct("B", "x", { weight: 1 }), acct("A", "x", { weight: 5 })]);
  for (let i = 0; i < 50; i++) assert.deepEqual(pool.order().map((s) => s.cfg.id), ["A", "B"]);
});

test("never fails over once output has been delivered", async () => {
  const { AccountPool: P } = await import("../src/accounts.ts");
  const prov = await import("../src/providers/index.ts");
  const calls: string[] = [];
  const orig = prov.providerOverride.fn;
  prov.providerOverride.fn = (cfg: any) => ({
    async complete(_r: any, onDelta: any) {
      calls.push(cfg.id);
      if (cfg.id === "A") { onDelta?.({ type: "text", text: "partial" }); throw new HttpError(502, "upstream reset"); }
      return { text: "B", toolCalls: [], stop: "end" };
    },
  });
  try {
    const pool = new P([acct("A", "x", { priority: 0 }), acct("B", "x", { priority: 1 })]);
    await assert.rejects(pool.complete(req), /after output started/);
    assert.deepEqual(calls, ["A"]);
  } finally { prov.providerOverride.fn = orig; }
});

test("missing key env is skipped without penalising the account", async () => {
  const b = await fakeModel([{ text: "B" }]);
  const pool = new AccountPool([acct("A", "x", { priority: 0, apiKeyEnv: "NOPE_NOT_SET" }), acct("B", b.url, { priority: 1 })]);
  assert.equal((await pool.complete(req)).text, "B");
  assert.equal(pool.status()[0].ready, true);
  assert.equal(pool.status()[0].disabled, undefined);
  await b.close();
});

test("when every account is rate-limited the PoolError says when the soonest one is ready again", async () => {
  const a = await fakeModel([{ status: 429, retryAfter: 600 }]);
  const b = await fakeModel([{ status: 429, retryAfter: 300 }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  const t0 = Date.now();
  const err: any = await pool.complete(req).catch((e) => e);
  assert.ok(err instanceof PoolError);
  assert.ok(Math.abs(err.coolUntil! - (t0 + 300_000)) < 3000, "soonest of the two cooldowns");
  await a.close(); await b.close();
});

test("a mixed failure (rate limit + server error) carries no cooldown time", async () => {
  const a = await fakeModel([{ status: 429, retryAfter: 600 }]);
  const b = await fakeModel([{ status: 500 }]);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  const err: any = await pool.complete(req).catch((e) => e);
  assert.ok(err instanceof PoolError); assert.equal(err.coolUntil, undefined);
  await a.close(); await b.close();
});
