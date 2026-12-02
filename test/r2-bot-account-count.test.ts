import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const roles = [{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }];

// End-to-end with synthetic accounts in an isolated temp home: the count the pool reports is the count of
// accounts the user actually finished signing in to. Half-made or cancelled logins never count.
test("HTTP: pending → confirmed is counted, cancelled/failed is not, and Bot vs proxy stores stay isolated", async (t) => {
  const dirs = tempHome(roles as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("r2-count");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d())); });
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/api`;
  const post = async (path: string, body: unknown = {}) => (await fetch(`${base}${path}`, { method: "POST", headers: h, body: JSON.stringify(body) })).json();
  const pool = async () => (await fetch(`${base}/bot-accounts`, { headers: h })).json();

  // 1. pending: reserved but invisible and uncounted
  const a = (await post("/bot-accounts/login", { platformId: "grok", proxyUrl: "socks5://u:secretpw@10.9.0.1:1080" })).account;
  const b = (await post("/bot-accounts/login", { platformId: "grok" })).account;
  assert.equal(a.status, "pending");
  let p = await pool();
  assert.equal(p.summary.totalAccounts, 0);
  assert.equal(p.accounts.length, 0);

  // 2./3. confirm a → counted as usable, same number in list and summary
  assert.equal((await post(`/bot-accounts/${a.id}/complete`, { displayName: "Synthetic A" })).status, "signed-in");
  p = await pool();
  assert.equal(p.summary.totalAccounts, 1);
  assert.equal(p.summary.signedIn, 1);
  assert.equal(p.summary.withProxy, 1);
  assert.equal(p.accounts.filter((x: any) => x.status === "signed-in").length, p.summary.signedIn);

  // 6. user cancels b half-way → dropped, never counted; cancelling a signed-in account is refused
  assert.equal((await post(`/bot-accounts/${b.id}/cancel`)).ok, true);
  assert.equal((await post(`/bot-accounts/${a.id}/cancel`)).ok, false);
  p = await pool();
  assert.equal(p.summary.totalAccounts, 1);
  assert.equal(p.accounts.some((x: any) => x.id === b.id), false);

  // a desktop probe marking it expired lowers signedIn but keeps the account
  await post(`/bot-accounts/${a.id}/status`, { status: "expired" });
  p = await pool();
  assert.deepEqual([p.summary.totalAccounts, p.summary.signedIn], [1, 0]);
  await post(`/bot-accounts/${a.id}/complete`);
  assert.equal((await pool()).summary.signedIn, 1);

  // 5. isolation: own partition; proxy secret only in the encrypted proxy store; never in the Code pool
  const full = (await pool()).accounts[0];
  assert.match(full.partition, /^persist:crane-bot-account-/);
  assert.equal(JSON.stringify(full).includes("secretpw"), false);
  assert.equal(readFileSync(crane.botAccounts.file, "utf8").includes("secretpw"), false);
  assert.equal((await (await fetch(`${base}/quotas/unified`, { headers: h })).text()).includes(a.id), false);
  assert.equal((await (await fetch(`${base}/provider-instances`, { headers: h })).text()).includes("bacc_"), false);
});
