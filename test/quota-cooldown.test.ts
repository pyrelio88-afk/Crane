import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = { id: "r", name: "r", persona: "synthetic", runtime: "chat", tools: [], skills: [], projectInstructions: false, snapshots: { enabled: false }, accounts: [{ id: "shared", use: "*" }] };
const future = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();

async function setup(t: TestContext) {
  const { home, rolesDir } = tempHome([role]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(async () => { await crane.close(); fs.rmSync(home, { recursive: true, force: true }); });
  let p = crane.changePool((v) => v.upsertPluginAccount({
    id: "kiro-pool",
    name: "Kiro Pool",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:1/v1",
    pluginId: "opencode-kiro-auth",
    handle: "ph_0123456789abcdef01234567",
    accountLabel: "Account A",
    plan: "Team",
    models: ["deepseek-chat"],
    defaultModel: "deepseek-chat",
  }));
  p = crane.changePool((v) => v.upsertPluginAccount({
    id: "kiro-pool",
    name: "Kiro Pool",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:1/v1",
    pluginId: "opencode-kiro-auth",
    handle: "ph_fedcba9876543210fedcba98",
    accountLabel: "Account B",
    plan: "Team",
    models: ["deepseek-chat"],
    defaultModel: "deepseek-chat",
  }));
  const a = p.accounts![0];
  const b = p.accounts![1];
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const token = devices.create("cooldown-test").token;
  const call = async (path: string, method = "GET", data?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: r.status, body: await r.json() as any };
  };
  const slotOf = () => (crane.agent("r").pool.status() as any[]).find((s) => s.poolAccount === a.id);
  return { crane, p, a, b, call, slotOf };
}

test("auto-cooldown is OFF by default: an empty window does not rest the account", async (t) => {
  const { crane, p, a, slotOf } = await setup(t);
  const cooled = crane.applyQuotaCooldown(p.id, [{ poolAccountId: a.id, windows: [{ remaining: 0, used: 100, resetsAt: future(2) }] }]);
  assert.equal(cooled, 0);
  assert.equal(slotOf().ready, true);
});

test("auto-cooldown ON: rests until resetsAt, shows why, and manual reset always releases it", async (t) => {
  const { crane, p, a, call, slotOf } = await setup(t);
  assert.equal((await call(`/pool/${p.id}`, "PATCH", { autoCooldown: true })).status, 200);
  assert.equal((await call(`/pool/${p.id}`, "PATCH", { autoCooldown: "yes" })).status, 400);
  const cooled = crane.applyQuotaCooldown(p.id, [{
    poolAccountId: a.id,
    windows: [{ remaining: 0, used: 100, resetsAt: future(2) }, { remaining: 60, used: 40, resetsAt: future(48) }],
  }]);
  assert.equal(cooled, 1);
  const s = slotOf();
  assert.equal(s.ready, false); assert.equal(s.restSource, "quota");
  assert.ok(s.cooldownMs > 1.9 * 3600e3 && s.cooldownMs <= 2 * 3600e3);
  const view = (await call("/pool")).body.providers.find((x: any) => x.id === p.id);
  assert.deepEqual(view.accounts.map((x: any) => x.live?.state), ["rest", "ok"]);
  assert.equal(view.accounts[0].live.reason, "quota");
  // The other account keeps serving.
  assert.equal(crane.agent("r").pool.order("deepseek-chat")[0].cfg.id.endsWith(view.accounts[1].id), true);
  assert.equal((await call(`/pool/${p.id}/reset`, "POST")).status, 200);
  assert.equal(slotOf().ready, true, "manual release is always available");
  assert.equal(JSON.parse(fs.readFileSync(crane.vault.file, "utf8")).providers[0].autoCooldown, true);
  await call(`/pool/${p.id}`, "PATCH", { autoCooldown: false });
  assert.equal(JSON.parse(fs.readFileSync(crane.vault.file, "utf8")).providers[0].autoCooldown, undefined);
});

for (const [label, windows] of [
  ["a reset time in the past", [{ remaining: 0, resetsAt: new Date(Date.now() - 60e3).toISOString() }]],
  ["an unreadable reset time", [{ remaining: 0, resetsAt: "Wed 6:00 PM somewhere" }]],
  ["no reset time", [{ remaining: 0 }]],
  ["a reset beyond 31 days", [{ remaining: 0, resetsAt: future(24 * 40) }]],
  ["quota left", [{ used: 99, remaining: 1, resetsAt: future(1) }]],
  ["an unknown remaining share", [{ resetsAt: future(1) }]],
] as [string, any[]][]) test(`auto-cooldown ON never rests on ${label}`, async (t) => {
  const { crane, p, a, call, slotOf } = await setup(t);
  await call(`/pool/${p.id}`, "PATCH", { autoCooldown: true });
  assert.equal(crane.applyQuotaCooldown(p.id, [{ poolAccountId: a.id, windows }]), 0);
  assert.equal(slotOf().ready, true);
});

test("auto-cooldown never shortens a longer rest and never revives a disabled slot", async (t) => {
  const { crane, p, a } = await setup(t);
  const pool = crane.agent("r").pool;
  const slot = pool.slots.find((s: any) => s.cfg.poolAccount === a.id)!;
  slot.st.cooldownUntil = Date.now() + 10 * 3600e3;
  assert.equal(pool.restForQuota(p.id, a.id, Date.now() + 3600e3), 0);
  slot.st.cooldownUntil = 0; slot.st.disabled = { reason: "auth", at: Date.now() };
  assert.equal(pool.restForQuota(p.id, a.id, Date.now() + 3600e3), 0);
  assert.equal(slot.st.cooldownUntil, 0);
});

test("legacy Magpie /quotas and /subscriptions endpoints return 404", async (t) => {
  const { p, call } = await setup(t);
  assert.equal((await call(`/pool/${p.id}/quotas`, "GET")).status, 404);
  assert.equal((await call(`/pool/${p.id}/quotas`, "POST")).status, 404);
  assert.equal((await call(`/pool/${p.id}/subscriptions`, "GET")).status, 404);
});
