import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountPool, PoolError } from "../src/accounts.ts";
import { AffinityStore, memberOrder, quotaView, ruleMatches, validateRouting, type RouteTrace, type QuotaView } from "../src/routing.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
const slot = (id: string, extra: any = {}) => ({ id, provider: "openai" as const, baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKey: `sk-${id}-0000`, priority: 0, ...extra });
const ids = (pool: AccountPool) => pool.order().map((s) => s.cfg.id);
const st = (pool: AccountPool, id: string) => pool.slots.find((s) => s.cfg.id === id)!.st;
const H = 3_600_000;
const tmp = () => mkdtempSync(join(tmpdir(), "crane-routing-"));

// ── smart / pace ──

test("smart: among accounts with headroom the soonest reset goes first; unknown keeps its place after them; spent goes last", () => {
  const now = Date.now();
  const q: Record<string, QuotaView> = {
    late: { known: true, headroom: true, resetsAt: now + 50 * H, remaining: 80 },
    soon: { known: true, headroom: true, resetsAt: now + 2 * H, remaining: 10 },
    spent: { known: true, headroom: false, resetsAt: now + 1 * H, remaining: 0 },
  };
  const pool = new AccountPool(["u1", "late", "spent", "soon", "u2"].map((id) => slot(id, { poolMode: "smart" })) as any, { quota: (c) => q[c.id] });
  assert.deepEqual(ids(pool), ["soon", "late", "u1", "u2", "spent"]);
});

test("smart / pace never invent quota: with no snapshot the configured order stands", () => {
  for (const mode of ["smart", "pace"]) {
    const pool = new AccountPool(["a", "b", "c"].map((id) => slot(id, { poolMode: mode })) as any);
    assert.deepEqual(ids(pool), ["a", "b", "c"]);
    const throwing = new AccountPool(["a", "b"].map((id) => slot(id, { poolMode: mode })) as any, { quota: () => { throw new Error("broken store"); } });
    assert.deepEqual(ids(throwing), ["a", "b"], "a broken quota source is unknown, not an error");
  }
});

test("pace: highest remaining-per-hour-until-reset first", () => {
  const now = Date.now();
  const q: Record<string, QuotaView> = {
    week: { known: true, headroom: true, resetsAt: now + 100 * H, remaining: 90 },  // 0.9 %/h
    fiveh: { known: true, headroom: true, resetsAt: now + 4 * H, remaining: 40 },   // 10 %/h
    tomorrow: { known: true, headroom: true, resetsAt: now + 20 * H, remaining: 60 }, // 3 %/h
  };
  const pool = new AccountPool(["x", "week", "fiveh", "tomorrow"].map((id) => slot(id, { poolMode: "pace" })) as any, { quota: (c) => q[c.id] });
  assert.deepEqual(ids(pool), ["fiveh", "tomorrow", "week", "x"]);
});

test("quotaView: deciding window is the latest reset; past resets and errors are unknown; used% becomes remaining%", () => {
  const now = Date.parse("2026-11-17T00:00:00Z");
  const e = (windows: any[], extra: any = {}) => ({ id: "a", provider: "codex", kind: "subscription", windows, ...extra });
  const v = quotaView(e([{ name: "5h", used: 76, resetsAt: "2026-11-17T04:00:00Z" }, { name: "7d", used: 50, resetsAt: "2026-11-20T00:00:00Z" }]), now);
  assert.deepEqual(v, { known: true, headroom: true, resetsAt: Date.parse("2026-11-20T00:00:00Z"), remaining: 50 });
  assert.equal(quotaView(e([{ name: "5h", used: 100, resetsAt: "2026-11-17T04:00:00Z" }, { name: "7d", used: 10, resetsAt: "2026-11-20T00:00:00Z" }]), now).headroom, false, "any spent window means no headroom");
  assert.deepEqual(quotaView(e([{ name: "5h", used: 100, resetsAt: "2026-11-16T04:00:00Z" }]), now), { known: false }, "a window past its reset is stale");
  assert.deepEqual(quotaView(e([{ name: "x", used: 10 }], { error: "Magpie 暂未取得此账号额度" }), now), { known: false });
  assert.deepEqual(quotaView(e([{ name: "unl", unlimited: true }]), now), { known: false });
  assert.deepEqual(quotaView(undefined, now), { known: false });
});

// ── affinity ──

async function twoSlots(t: TestContext, extra: any = {}, script: any[] = [{ text: "ok" }]) {
  const model = await fakeModel(script);
  t.after(() => model.close());
  const file = join(tmp(), "affinity.json");
  const pool = new AccountPool([slot("a", { baseUrl: model.url, poolMode: "usage", accountLabel: "someone@example.test" }), slot("b", { baseUrl: model.url, poolMode: "usage" })] as any,
    { affinity: new AffinityStore(file), ...extra });
  const traces: RouteTrace[] = [];
  const call = (h: any = {}) => pool.complete(req, { session: "s1", onTrace: (x) => traces.push(x), ...h });
  const keys = () => model.requests.map((r: any) => r.headers.authorization.slice(10, 11));
  return { pool, call, traces, keys, file, model };
}

test("affinity auto: stays within a turn and across turns while the cache is warm; afresh once it expires", async (t) => {
  const { pool, call, traces, keys } = await twoSlots(t);
  await call({ turn: 1 });                 // usage: a (0 ok) first
  await call({ turn: 1 });                 // usage alone would pick b; affinity keeps a
  await call({ turn: 2 });                 // new turn, cache warm (< 5 min) → still a
  assert.deepEqual(keys(), ["a", "a", "a"]);
  assert.equal(traces[1].affinity.outcome, "kept"); assert.equal(traces[1].affinity.reason, "same_turn");
  assert.equal(traces[2].affinity.reason, "cache_warm");
  assert.equal(traces[2].candidates.find((c) => c.state === "chosen")!.code, "affinity_kept");
  (pool.opts.affinity as any).map.forEach((e: any) => { e.at -= 10 * 60_000; }); // the cache has gone cold
  await call({ turn: 3 });
  assert.equal(keys().at(-1), "b", "routing decides afresh (usage → b)");
  assert.equal(traces.at(-1)!.affinity.outcome, "new"); assert.equal(traces.at(-1)!.affinity.reason, "cache_expired");
});

test("affinity turn / off / session", async (t) => {
  const turn = await twoSlots(t, { routing: { affinity: "turn" } });
  await turn.call({ turn: 1 }); await turn.call({ turn: 1 }); await turn.call({ turn: 2 });
  assert.deepEqual(turn.keys(), ["a", "a", "b"], "turn: kept inside turn 1, afresh in turn 2");
  assert.equal(turn.traces[2].affinity.reason, "new_turn");

  const off = await twoSlots(t, { routing: { affinity: "off" } });
  await off.call({ turn: 1 }); await off.call({ turn: 1 });
  assert.deepEqual(off.keys(), ["a", "b"]);
  assert.equal(off.traces[1].affinity.outcome, "off");

  const session = await twoSlots(t, { routing: { affinity: "session" } });
  await session.call({ turn: 1 });
  (session.pool.opts.affinity as any).map.forEach((e: any) => { e.at -= 24 * H; });
  await session.call({ turn: 9 });
  assert.deepEqual(session.keys(), ["a", "a"], "session: pinned for the whole session");
});

test("affinity: a pinned account that is cooling breaks affinity (auto) and the trace says why", async (t) => {
  const { pool, call, traces, keys } = await twoSlots(t, { routing: { affinity: "session" } });
  await call({ turn: 1 });
  st(pool, "a").cooldownUntil = Date.now() + 60_000; st(pool, "a").restKind = "rate_limit";
  await call({ turn: 2 });
  assert.deepEqual(keys(), ["a", "b"]);
  assert.equal(traces[1].affinity.outcome, "broken"); assert.equal(traces[1].affinity.reason, "cooling");
  const a = traces[1].candidates.find((c) => c.slot === "a")!;
  assert.equal(a.state, "untried"); assert.equal(a.code, "cooling"); assert.ok(a.until! > Date.now());
});

test("affinity strict: never switches — a cooling pin fails the request, and a failing pin does not fail over", async (t) => {
  const { pool, call, traces, keys } = await twoSlots(t, { routing: { affinity: "strict" } }, [{ text: "ok" }, { status: 429 }, { text: "never" }]);
  await call({ turn: 1 });
  await assert.rejects(call({ turn: 2 }), (e: any) => e instanceof PoolError && /strict affinity/.test(e.message));
  assert.deepEqual(keys(), ["a", "a"], "b was never asked");
  assert.equal(traces[1].affinity.outcome, "strict_failed");
  assert.equal(traces[1].candidates.find((c) => c.slot === "a")!.code, "failed_rate_limit");
  // a is now cooling: strict refuses up front
  await assert.rejects(call({ turn: 3 }), /strict affinity: .*cooling/);
  assert.equal(traces[2].affinity.reason, "cooling");
  assert.equal(keys().length, 2);
  assert.ok(st(pool, "a").cooldownUntil > Date.now());
});

test("affinity is persisted without identities (hashed keys, slot ids only)", async (t) => {
  const { call, file } = await twoSlots(t);
  await call({ turn: 1 });
  const text = readFileSync(file, "utf8");
  assert.ok(!text.includes("someone@example.test") && !text.includes("s1") && !text.includes("sk-"));
  const saved = JSON.parse(text);
  assert.deepEqual(Object.values(saved.entries).map((e: any) => e.slot), ["a"]);
  assert.equal(new AffinityStore(file).get("s1")!.slot, "a", "survives a restart");
});

test("compaction requests neither follow nor move a conversation's affinity", async (t) => {
  const { call, keys, traces } = await twoSlots(t, { routing: { affinity: "session" } });
  await call({ turn: 1 });
  await call({ turn: 1, affinity: "off", context: { compaction: true } });
  await call({ turn: 2 });
  assert.deepEqual(keys(), ["a", "b", "a"]);
  assert.equal(traces[1].compaction, true);
});

// ── route groups ──

test("group validation: self inclusion, loops, depth > 8, unknown groups, bad rules", () => {
  assert.deepEqual(validateRouting({ affinity: "auto", groups: { g: { members: ["ds/m", "group/h"] }, h: { members: ["ds/x"] } } }), []);
  assert.match(validateRouting({ groups: { g: { members: ["group/g"] } } }).join(), /cannot include itself/);
  assert.match(validateRouting({ groups: { a: { members: ["group/b"] }, b: { members: ["group/a"] } } }).join(), /loop/);
  const deep: any = {};
  for (let i = 0; i < 10; i++) deep[`g${i}`] = { members: i < 9 ? [`group/g${i + 1}`] : ["p/m"] };
  assert.match(validateRouting({ groups: deep }).join(), /more than 8 deep/);
  const ok: any = {};
  for (let i = 0; i < 8; i++) ok[`g${i}`] = { members: i < 7 ? [`group/g${i + 1}`] : ["p/m"] };
  assert.deepEqual(validateRouting({ groups: ok }), [], "8 deep is allowed");
  assert.match(validateRouting({ groups: { g: { members: ["group/nope"] } } }).join(), /not a defined group/);
  assert.match(validateRouting({ groups: { g: { members: ["justamodel"] } } }).join(), /provider\/model/);
  assert.match(validateRouting({ groups: { g: { members: ["p/a"], rules: [{ use: "p/b", images: true }] } } }).join(), /must name one of the group's members/);
  assert.match(validateRouting({ groups: { g: { members: ["p/a"], rules: [{ use: "p/a" }] } } }).join(), /at least one condition/);
  assert.match(validateRouting({ groups: { g: { members: ["p/a"], rules: [{ use: "p/a", hours: "25:00-26:00" }] } } }).join(), /hours/);
  assert.match(validateRouting({ affinity: "sticky" }).join(), /affinity/);
  assert.match(validateRouting({ groups: { "Bad Id": { members: ["p/a"] } } }).join(), /group id/);
});

test("rule matching: tokens, images, effort, compaction, hours across midnight, weekdays", () => {
  const at = (iso: string) => new Date(iso);
  assert.ok(ruleMatches({ use: "x", minTokens: 1000 }, { tokens: 1000 }));
  assert.ok(!ruleMatches({ use: "x", minTokens: 1000 }, { tokens: 999 }));
  assert.ok(ruleMatches({ use: "x", maxTokens: 1000 }, {}));
  assert.ok(ruleMatches({ use: "x", images: true }, { images: true }) && !ruleMatches({ use: "x", images: true }, {}));
  assert.ok(ruleMatches({ use: "x", effort: "medium" }, { effort: "high" }) && !ruleMatches({ use: "x", effort: "medium" }, { effort: "low" }));
  assert.ok(ruleMatches({ use: "x", compaction: true }, { compaction: true }) && !ruleMatches({ use: "x", compaction: false }, { compaction: true }));
  const night = { use: "x", hours: "22:00-06:00" };
  assert.ok(ruleMatches(night, { now: at("2026-11-17T23:30:00") }) && ruleMatches(night, { now: at("2026-11-18T05:59:00") }) && !ruleMatches(night, { now: at("2026-11-18T06:00:00") }));
  assert.ok(ruleMatches({ use: "x", days: ["tue"] }, { now: at("2026-11-17T12:00:00") }) && !ruleMatches({ use: "x", days: ["sat", "sun"] }, { now: at("2026-11-17T12:00:00") }));
  assert.ok(!ruleMatches({ use: "x", minTokens: 10, images: true }, { tokens: 50 }), "every condition must hold");
  const g = { members: ["a/1", "b/2", "c/3"], rules: [{ use: "c/3", images: true }, { use: "b/2", minTokens: 100 }] };
  assert.deepEqual(memberOrder(g, { tokens: 500 }), { members: ["b/2", "a/1", "c/3"], rule: { index: 1, use: "b/2" } });
  assert.deepEqual(memberOrder(g, { tokens: 500, images: true }).members, ["c/3", "a/1", "b/2"], "first matching rule wins");
  assert.deepEqual(memberOrder(g, {}).members, ["a/1", "b/2", "c/3"]);
});

test("group routing: rule picks the member, failover follows member order, nested groups, unbound members are explained", async (t) => {
  const model = await fakeModel([{ text: "ok" }]);
  t.after(() => model.close());
  const s = (id: string, prov: string, m: string) => slot(id, { baseUrl: model.url, model: m, poolProvider: prov, poolMode: "order" });
  const routing = {
    groups: {
      main: { members: ["ds/v4", "group/cheap", "nowhere/x"], rules: [{ use: "group/cheap", maxTokens: 50 }] },
      cheap: { members: ["kimi/k2", "ds/flash"] },
    },
  };
  const pool = new AccountPool([s("ds1", "ds", "v4"), s("ds2", "ds", "flash"), s("k1", "kimi", "k2")] as any, { routing });
  const traces: RouteTrace[] = [];
  await pool.complete(req, { model: "group/main", context: { tokens: 10 }, onTrace: (x) => traces.push(x) });
  assert.equal(model.requests[0].body.model, "k2", "short turn → rule sends it to group/cheap → kimi first");
  assert.deepEqual(traces[0].rule, { group: "main", index: 0, use: "group/cheap" });
  assert.equal(traces[0].candidates.find((c) => c.state === "chosen")!.code, "rule_matched");
  assert.ok(traces[0].candidates.some((c) => c.slot === "nowhere/x" && c.code === "not_bound"), "a member this role is not bound to is explained");
  assert.deepEqual(traces[0].candidates.filter((c) => c.state === "untried").map((c) => c.slot), ["ds2", "ds1"]);

  await pool.complete(req, { model: "group/main", context: { tokens: 5000 }, onTrace: (x) => traces.push(x) });
  assert.equal(model.requests[1].body.model, "v4", "no rule → member order");
  assert.equal(traces[1].rule, undefined);
  assert.ok(pool.servingSlots("group/main").length === 3);
  await assert.rejects(pool.complete(req, { model: "group/ghost" }), /not defined/);
});

test("trace explains failures: cooling until X, auth-disabled, failed attempts, then the failover that answered", async (t) => {
  const model = await fakeModel([{ status: 429, retryAfter: 30 }, { text: "ok" }]);
  t.after(() => model.close());
  const pool = new AccountPool(["c", "d", "f", "g"].map((id) => slot(id, { baseUrl: model.url, poolMode: "order", accountLabel: id === "f" ? "someone@example.test · Team" : undefined })) as any);
  st(pool, "c").cooldownUntil = Date.now() + 120_000; st(pool, "c").restKind = "server";
  st(pool, "d").disabled = { reason: "auth 401: invalid key for someone@example.test", at: Date.now() };
  let trace!: RouteTrace;
  await pool.complete(req, { onTrace: (x) => { trace = x; } });
  const by = (id: string) => trace.candidates.find((c) => c.slot === id)!;
  assert.equal(by("d").state, "skipped"); assert.equal(by("d").code, "disabled_auth");
  assert.ok(!JSON.stringify(trace).includes("someone@example.test"), "identities are scrubbed from the trace");
  assert.equal(by("f").state, "failed"); assert.equal(by("f").code, "failed_rate_limit"); assert.ok(by("f").until! >= Date.now() + 25_000);
  assert.equal(by("g").state, "chosen"); assert.equal(by("g").code, "failover");
  assert.equal(by("c").state, "untried"); assert.equal(by("c").code, "cooling");
  assert.equal(trace.chosen, "g"); assert.equal(trace.outcome, "ok");

  const model2 = await fakeModel([{ status: 500 }]);
  t.after(() => model2.close());
  const dead = new AccountPool([slot("x", { baseUrl: model2.url })] as any);
  let t2!: RouteTrace;
  await assert.rejects(dead.complete(req, { onTrace: (x) => { t2 = x; } }));
  assert.equal(t2.outcome, "error"); assert.match(t2.error!, /all accounts failed/);
  assert.equal(t2.candidates[0].code, "failed_server");
});

test("role API: routing groups are validated on load and the session routing timeline is served", async (t) => {
  const model = await fakeModel([{ text: "hello" }]);
  t.after(() => model.close());
  const role = (over: any = {}) => ({
    id: "r", name: "R", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false },
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "local-test-key" }],
    model: "group/g", routing: { affinity: "session", groups: { g: { members: ["a/m"] } } }, ...over,
  });
  assert.throws(() => new Crane(tempHome([role({ routing: { groups: { g: { members: ["group/g"] } } } })])), /cannot include itself/);
  assert.throws(() => new Crane(tempHome([role({ model: "group/nope" })])), /not a group defined/);
  const crane = new Crane(tempHome([role()]));
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("routing-test");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  await crane.send("r", "s1", "hi");
  const res = await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions/s1/routing`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.affinity, "session");
  assert.deepEqual(body.groups.map((g: any) => g.id), ["g"]);
  assert.equal(body.turns.length, 1);
  const tr = body.turns[0].requests[0].trace;
  assert.equal(tr.group, "g"); assert.equal(tr.chosen, "a"); assert.equal(tr.outcome, "ok");
  assert.ok(!JSON.stringify(body).includes("local-test-key"));
  const bad = await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions/bad.id/routing`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(bad.status, 400);
});
