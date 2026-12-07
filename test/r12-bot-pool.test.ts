import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { BotAccountStore, decideMountProxy, partitionForBotAccount } from "../src/bot-accounts.ts";

const roles = [{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }];

test("Bot pool only accepts Bot platforms; Code CLI/API providers are rejected with a pointer to the Code pool", () => {
  const dirs = tempHome(roles as any);
  const store = new BotAccountStore(dirs.home);
  for (const code of ["claude", "codex", "gemini", "openai", "anthropic", ""]) {
    assert.throws(() => store.beginLogin({ platformId: code }), /不是 Bot 平台/);
  }
  const { account, loginUrl, partition } = store.beginLogin({ platformId: "grok" });
  assert.equal(loginUrl, "https://grok.com");
  assert.equal(partition, partitionForBotAccount(account.id));
  assert.match(partition, /^persist:crane-bot-account-/);
  assert.equal(account.status, "pending");
  assert.equal(store.summary().totalAccounts, 0, "pending logins are not shown in the pool");
});

test("each account gets its own partition; cancel discards the half-made account and its secrets", () => {
  const dirs = tempHome(roles as any);
  const store = new BotAccountStore(dirs.home);
  const a = store.beginLogin({ platformId: "muse" }).account;
  const b = store.beginLogin({ platformId: "muse" }).account;
  assert.notEqual(a.partition, b.partition);
  store.importCredential(b.id, "token", "tok-123");
  assert.equal(store.hasCredential(b.id), true);
  assert.equal(store.cancelLogin(b.id), false, "a signed-in account is not cancelled");
  assert.equal(store.cancelLogin(a.id), true);
  assert.equal(store.get(a.id), undefined);
  const raw = readFileSync(store.file, "utf8");
  assert.equal(raw.includes("tok-123"), false, "pasted credentials never land in bot-accounts.json");
  assert.equal(readFileSync(store.secretsFile, "utf8").includes("tok-123"), false, "secret store is encrypted");
});

test("paste import validates kind and JSON, and marks the account signed in", () => {
  const dirs = tempHome(roles as any);
  const store = new BotAccountStore(dirs.home);
  const a = store.beginLogin({ platformId: "dot" }).account;
  assert.throws(() => store.importCredential(a.id, "password", "x"), /token \/ cookie \/ json/);
  assert.throws(() => store.importCredential(a.id, "json", "{bad"), /JSON/);
  assert.equal(store.importCredential(a.id, "cookie", "sid=1").status, "signed-in");
  assert.equal(store.summary().signedIn, 1);
});

test("one account, one IP: the same proxy host:port cannot be bound twice; labels are masked", () => {
  const dirs = tempHome(roles as any);
  const store = new BotAccountStore(dirs.home);
  const a = store.beginLogin({ platformId: "grok", proxyUrl: "socks5://u:secret@10.0.0.1:1080" }).account;
  assert.equal(a.hasProxy, true);
  assert.equal(a.proxyFailClosed, true);
  assert.equal(a.proxyLabel?.includes("secret"), false);
  const b = store.beginLogin({ platformId: "grok" }).account;
  assert.throws(() => store.bindProxy(b.id, "socks5://other:pw@10.0.0.1:1080"), (e: any) => e.status === 409);
  assert.equal(store.bindProxy(b.id, "socks5://u:p@10.0.0.2:1080").hasProxy, true);
  assert.throws(() => store.bindProxy(b.id, "ftp://x:1"), /代理/);
});

test("fail-closed proxy policy: a configured proxy that cannot be acquired blocks; never direct", async () => {
  assert.deepEqual(decideMountProxy({ proxyConfigured: false }), { action: "direct" });
  assert.equal(decideMountProxy({ proxyConfigured: true, acquired: { proxyServerUri: "http://127.0.0.1:5000" } }).action, "proxy");
  for (const bad of [{ acquired: null }, { acquired: {} }, { error: new Error("refused") }, { acquired: { proxyServerUri: "http://x" }, error: new Error("late") }]) {
    assert.equal(decideMountProxy({ proxyConfigured: true, ...bad }).action, "block");
  }
  const desktop = await import("../desktop/electron/proxy-policy.mjs");
  const cases = [{ proxyConfigured: false }, { proxyConfigured: true, acquired: { proxyServerUri: "http://127.0.0.1:1" } }, { proxyConfigured: true, acquired: null },
    { proxyConfigured: true, error: new Error("x") }, { proxyConfigured: true, acquired: { proxyServerUri: "http://a" }, error: 1 }];
  for (const c of cases) assert.deepEqual(desktop.decideMountProxy(c), decideMountProxy(c), "desktop and core policies are identical");
  const main = readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
  assert.match(main, /decideMountProxy\(\{ proxyConfigured: true, acquired, error \}\)/, "bot view mount uses the fail-closed policy");
  assert.doesNotMatch(main, /proxy-acquire`, "POST", desktopToken, \{\}\);\n\s*\} catch \{\}/, "old fail-open swallow is gone");
  assert.match(main, /crane-desktop:bot-account-login/);
});

test("status reports are read-only health/quota; the pool never moves bots between accounts", () => {
  const dirs = tempHome(roles as any);
  const store = new BotAccountStore(dirs.home);
  const a = store.beginLogin({ platformId: "grok", botId: "bot-1" }).account;
  store.completeLogin(a.id);
  const r = store.reportStatus(a.id, { status: "expired", quota: { label: "今日剩余", remaining: 0, limit: 50 } });
  assert.equal(r.status, "expired");
  assert.deepEqual(r.botIds, ["bot-1"], "an expired account keeps its bot; no rotation");
  const src = readFileSync(new URL("../src/bot-accounts.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /rotate\(|migrateGoal|nextAccount/);
});

test("HTTP: Bot pool and Code pool stay separate in both directions", async (t) => {
  const dirs = tempHome(roles as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("r12");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d())); });
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/api`;
  const started = await (await fetch(`${base}/bot-accounts/login`, { method: "POST", headers: h, body: JSON.stringify({ platformId: "grok" }) })).json();
  assert.ok(started.account.id && started.loginUrl);
  const done = await (await fetch(`${base}/bot-accounts/${started.account.id}/complete`, { method: "POST", headers: h, body: JSON.stringify({ displayName: "Elio Grok" }) })).json();
  assert.equal(done.status, "signed-in");
  const rejected = await fetch(`${base}/bot-accounts/login`, { method: "POST", headers: h, body: JSON.stringify({ platformId: "claude" }) });
  assert.equal(rejected.status, 400);
  const pool = await (await fetch(`${base}/bot-accounts`, { headers: h })).json();
  assert.equal(pool.summary.totalAccounts, 1);
  assert.ok(pool.accounts.every((a: any) => a.platformId === "grok" && !("value" in a)));
  assert.ok(pool.platforms.some((p: any) => p.id === "antigravity-web"));
  // Code pool views never contain Bot accounts.
  const codeText = await (await fetch(`${base}/quotas/unified`, { headers: h })).text();
  assert.equal(codeText.includes(started.account.id), false);
  const inst = await (await fetch(`${base}/provider-instances`, { headers: h })).text();
  assert.equal(inst.includes(started.account.id), false);
  assert.equal(inst.includes("bacc_"), false);
  assert.equal((await fetch(`${base}/bot-accounts`)).status, 401);
});
