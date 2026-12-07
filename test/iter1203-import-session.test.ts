// 云栖台 iteration (2026-12-03) — user image 4: after importing an account, the Bot's native page is still the
// platform's signed-out login page. Root cause (AUDIT #4): webProfile only used the account's partition when the
// account was signed in through the window (source != "paste") with status signed-in/expired, so a pasted account
// and a BotArk-imported one (status "unknown") fell back to the Bot's own empty partition. Now every account that has
// a session (anything but "pending") is used. 合成数据，本机，不连外网。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

async function setup(t: import("node:test").TestContext) {
  const dirs = tempHome([{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }] as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const { token } = devices.create("iter1203-import");
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" };
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: h });
    return { status: res.status, body: await res.json() as any };
  };
  return { crane, call };
}

test("a pasted account's partition is the Bot's native page session", async (t) => {
  const { call } = await setup(t);
  const bot = (await call("/bots", { method: "POST", body: JSON.stringify({ presetId: "grok", name: "Grok" }) })).body;
  const own = (await call(`/bots/${bot.id}/web-session`)).body;
  assert.equal(own.partition, `persist:crane-bot-${bot.id}`, "no account yet: the Bot's own partition");
  const started = (await call("/bot-accounts/login", { method: "POST", body: JSON.stringify({ platformId: "grok", botId: bot.id }) })).body;
  const acc = started.account;
  // pending (never signed in) still opens the Bot's own partition
  assert.equal((await call(`/bots/${bot.id}/web-session`)).body.partition, `persist:crane-bot-${bot.id}`);
  const imported = await call(`/bot-accounts/${acc.id}/import`, { method: "POST", body: JSON.stringify({ kind: "cookie", value: "sid=synthetic" }) });
  assert.equal(imported.status, 200);
  assert.equal(imported.body.source, "paste");
  const ws = (await call(`/bots/${bot.id}/web-session`)).body;
  assert.equal(ws.partition, acc.partition, "the imported account's partition, where its cookies were written");
  assert.equal(ws.accountId, acc.id);
  const view = (await call(`/bots/${bot.id}`)).body;
  assert.ok(String(view.webSessionKey).startsWith(`${acc.partition}:`), "the webview remounts on the account session");
});

test("a BotArk-imported account (status unknown) is used too", async (t) => {
  const { crane, call } = await setup(t);
  const bot = (await call("/bots", { method: "POST", body: JSON.stringify({ presetId: "grok", name: "Grok" }) })).body;
  const acc = (await call("/bot-accounts/login", { method: "POST", body: JSON.stringify({ platformId: "grok", botId: bot.id }) })).body.account;
  crane.botAccounts.reportStatus(acc.id, { status: "unknown" });
  assert.equal(crane.botAccounts.list().find((a) => a.id === acc.id)?.status, "unknown");
  const ws = (await call(`/bots/${bot.id}/web-session`)).body;
  assert.equal(ws.partition, acc.partition);
});
