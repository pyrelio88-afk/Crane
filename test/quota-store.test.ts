import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { QuotaStore, QUOTA_MIN_INTERVAL_MS, redactQuota } from "../src/quota-store.ts";
import { ProviderVault } from "../src/vault.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const RAW = [
  { provider: "codex", kind: "subscription", user: "person@example.test · Team", token: "private-token", plan: "team",
    windows: [{ name: "5 hours", used: 76, remaining: 24, resetsAt: "2099-01-01T00:00:00Z", secret: "private-secret" }], readAt: "2026-11-17T07:00:00Z" },
  { provider: "deepseek", kind: "balance", balance: "¥20.00", windows: [] },
];

test("quota snapshot: only redacted fields reach disk, and survive a restart", async () => {
  const { home } = tempHome([]);
  const vault = new ProviderVault(home);
  const p = vault.add({ preset: "ollama" });
  const store = new QuotaStore(home);
  assert.equal(store.get(p.id), null, "never read = null, not zeros");
  const snap = await store.refresh(p.id, async () => ({ accounts: RAW }));
  assert.equal(snap.accounts.length, 2);
  assert.deepEqual(snap.accounts[0].windows, [{ name: "5 hours", used: 76, remaining: 24, resetsAt: "2099-01-01T00:00:00Z" }]);
  const raw = fs.readFileSync(join(home, "state", "quotas.json"), "utf8");
  assert.ok(!raw.includes("person@") && !raw.includes("private-"), raw);
  for (const a of JSON.parse(raw).providers[p.id].accounts)
    for (const k of Object.keys(a)) assert.ok(["id", "provider", "kind", "plan", "balance", "readAt", "windows", "poolAccount", "poolAccountId", "error"].includes(k), k);
  assert.deepEqual(new QuotaStore(home).get(p.id), snap);
  assert.deepEqual(Object.keys(redactQuota({ user: "x@y.test", name: "n", token: "t" })).sort(), ["id", "kind", "provider", "windows"]);
});

test("quota snapshot: reads are rate-limited; failures keep the old snapshot", async () => {
  const { home } = tempHome([]);
  const store = new QuotaStore(home);
  const now = Date.now();
  await store.refresh("p", async () => ({ accounts: RAW }), now);
  await assert.rejects(store.refresh("p", async () => ({ accounts: [] }), now + 1000), (e: any) => e.status === 429 && e.retryAfterMs > 0);
  assert.ok(store.wait("p", now + 1000) > 0);
  assert.equal(store.wait("p", Date.now() + QUOTA_MIN_INTERVAL_MS + 1), 0);
  const before = store.get("p");
  const other = new QuotaStore(home);   // fresh process: limit comes from the stored time
  await assert.rejects(other.refresh("p", async () => ({ accounts: [] })), { status: 429 });
  const later = Date.now() + QUOTA_MIN_INTERVAL_MS + 1;
  await assert.rejects(other.refresh("p", async () => { throw Object.assign(new Error("gateway down"), { status: 502 }); }, later), /gateway down/);
  assert.deepEqual(other.get("p"), before, "a failed read never overwrites the snapshot");
  await assert.rejects(other.refresh("p", async () => ({ accounts: [] }), later + 1000), { status: 429 }, "short back-off after a failure");
});

test("quota snapshot: a corrupt store reads as 'not read yet'", () => {
  const { home } = tempHome([]);
  fs.mkdirSync(join(home, "state"), { recursive: true });
  for (const text of ["{", "null", "[]", '{"version":2}', '{"version":1,"providers":[]}']) {
    fs.writeFileSync(join(home, "state", "quotas.json"), text);
    assert.equal(new QuotaStore(home).get("p"), null);
  }
});

test("API: legacy /api/pool/:id/quotas routes return 404 while DELETE /api/pool/:id cleans up snapshot", async (t) => {
  const { home, rolesDir } = tempHome([]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const token = devices.create("quota-test").token;
  const call = async (path: string, method = "GET") => { const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { authorization: `Bearer ${token}` } }); return { status: r.status, body: await r.json() as any }; };
  const p = crane.vault.add({ preset: "ollama" });
  await crane.quotas.refresh(p.id, async () => ({ accounts: RAW }));
  assert.equal((await call(`/pool/${p.id}/quotas`, "GET")).status, 404);
  assert.equal((await call(`/pool/${p.id}/quotas`, "POST")).status, 404);
  assert.equal((await call(`/pool/${p.id}`, "DELETE")).status, 200);
  assert.equal(new QuotaStore(home).get(p.id), null, "removing the provider drops its snapshot");
});
