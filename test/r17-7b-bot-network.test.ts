import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotRegistry } from "../src/bots.ts";
import { BotAccountStore, legacyPartitionForBotAccount, partitionForBotAccount } from "../src/bot-accounts.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

// Round 7b (Core side): per-Bot network mode, Core-derived Bot partitions and the desktop session endpoints.
// Synthetic fixtures only. The desktop shell's own handling is covered by cargo test in desktop/tauri.

test("partitions: account partitions are derived from the id; a.b and a_b never collide", () => {
  // The Tauri shell re-derives the same names in Rust (desktop/tauri/src-tauri/src/bots.rs, cargo test).
  for (const id of ["bacc_0123456789abcdef", "a_b", "a-b", "a.b", "中文", "x/../y", "A".repeat(128)]) {
    const safe = /^[A-Za-z0-9_-]{1,128}$/.test(id);
    const expected = safe ? `persist:crane-bot-account-${id}` : `persist:crane-bot-account-.${createHash("sha256").update(id, "utf8").digest("hex")}`;
    assert.equal(partitionForBotAccount(id), expected, id);
    assert.equal(legacyPartitionForBotAccount(id), `persist:crane-bot-account-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`, id);
  }
  assert.notEqual(partitionForBotAccount("a.b"), partitionForBotAccount("a_b"));
  assert.equal(partitionForBotAccount("bacc_1"), "persist:crane-bot-account-bacc_1", "minted ids keep their historic partition");

  const home = mkdtempSync(join(tmpdir(), "crane-r177b-acc-"));
  try {
    const now = 1;
    const acc = (id: string, partition?: string) => ({ id, platformId: "grok", displayName: id, partition, status: "signed-in", source: "login", botIds: [], hasProxy: false, createdAt: now, updatedAt: now, lastCheckedAt: now });
    writeFileSync(join(home, "bot-accounts.json"), JSON.stringify({ version: 1, accounts: [acc("solo.one", "persist:crane-bot-account-solo_one")] }));
    let store = new BotAccountStore(home);
    assert.equal(store.get("solo.one")?.partition, "persist:crane-bot-account-solo_one", "a lone legacy account keeps its signed-in jar");
    assert.equal(store.get("solo.one")?.status, "signed-in");
    writeFileSync(join(home, "bot-accounts.json"), JSON.stringify({ version: 1, accounts: [
      acc("a.b", "persist:crane-bot-account-a_b"), acc("a_b", "persist:crane-bot-account-a_b"),
    ] }));
    store = new BotAccountStore(home);
    assert.equal(store.get("a_b")?.partition, "persist:crane-bot-account-a_b");
    assert.equal(store.get("a.b")?.partition, partitionForBotAccount("a.b"), "the colliding account moves to its own jar");
    assert.notEqual(store.get("a.b")?.partition, store.get("a_b")?.partition);
    assert.equal(store.get("a.b")?.status, "unknown", "a moved account must be signed in again");
    assert.equal(store.get("a_b")?.status, "unknown", "its jar may hold the other account's old session");
    assert.deepEqual(store.loginSession("a_b"), { accountId: "a_b", partition: "persist:crane-bot-account-a_b", loginUrl: "https://grok.com", platformName: "Grok Bot", hasProxy: false });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Core: network default (migrates to 跟随系统代理), per-Bot mode, grants and the desktop session endpoints", async () => {
  const home = mkdtempSync(join(tmpdir(), "crane-r177b-reg-"));
  try {
    writeFileSync(join(home, "bots.json"), JSON.stringify({ version: 1, bots: [
      { id: "old", kind: "platform", presetId: "dot", name: "Old", url: "https://chatgpt.com", transport: "webview", createdAt: 1, updatedAt: 1, networkMode: "bogus",
        webPermissions: [{ origin: "https://chatgpt.com/x", permission: "microphone" }, { origin: "javascript:1", permission: "camera" }, { origin: "https://a.example", permission: "geolocation" }] },
    ] }));
    const reg = new BotRegistry(home, { userHome: home });
    assert.equal(reg.getDefaultNetworkMode(), "system", "pre-7b data: Bots without a proxy follow the system proxy");
    assert.equal(reg.get("old")?.networkMode, undefined, "invalid stored modes are dropped (follow default)");
    assert.equal(reg.effectiveNetwork(reg.get("old")!), "system");
    assert.deepEqual(reg.listWebPermissions("old").map((g) => [g.origin, g.permission]), [["https://chatgpt.com", "microphone"]]);
    reg.update("old", { networkMode: "direct" });
    assert.equal(reg.effectiveNetwork(reg.get("old")!), "direct");
    reg.setDefaultNetworkMode("direct");
    reg.update("old", { networkMode: "system" });
    assert.equal(reg.effectiveNetwork(reg.get("old")!), "system", "a per-Bot choice beats the default");
    reg.update("old", { networkMode: "default" });
    assert.equal(reg.effectiveNetwork(reg.get("old")!), "direct");
    assert.throws(() => reg.update("old", { networkMode: "tun" as any }), /network mode/);
    assert.throws(() => reg.setDefaultNetworkMode("proxy"), /network mode/);
    reg.update("old", { proxyUrl: "http://10.0.0.9:8080" });
    assert.equal(reg.effectiveNetwork(reg.get("old")!), "proxy");
    const reread = new BotRegistry(home, { userHome: home });
    assert.equal(reread.getDefaultNetworkMode(), "direct");
    assert.equal(JSON.parse(readFileSync(join(home, "bots.json"), "utf8")).network.defaultMode, "direct");
    assert.throws(() => reread.grantWebPermission("old", "file:///x", "microphone"), /origin/);
    assert.throws(() => reread.grantWebPermission("old", "https://chatgpt.com", "geolocation"), /permission/);
    reread.grantWebPermission("old", "https://chatgpt.com/c/1", "camera");
    assert.equal(reread.hasWebPermission("old", "https://chatgpt.com", "camera"), true);
    reread.revokeWebPermission("old", "https://chatgpt.com", "camera");
    assert.equal(reread.hasWebPermission("old", "https://chatgpt.com", "camera"), false);
    assert.equal(reread.hasWebPermission("old", "https://chatgpt.com", "microphone"), true);
    reread.revokeWebPermission("old");
    assert.deepEqual(reread.listWebPermissions("old"), []);
  } finally { rmSync(home, { recursive: true, force: true }); }

  const dirs = tempHome([{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }] as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  try {
    const { token } = devices.create("r7b");
    const base = `http://127.0.0.1:${port}/api`;
    const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const call = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: h });
      return { status: res.status, body: await res.json() };
    };
    const created = await call("/bots", { method: "POST", body: JSON.stringify({ presetId: "dot", name: "GPT" }) });
    const id = created.body.id;
    let list = await call("/bots");
    assert.equal(list.body.network.defaultMode, "system");
    let bot = list.body.bots.find((b: any) => b.id === id);
    assert.equal(bot.webNetworkMode, "system", "a new Bot without a proxy follows the system proxy");
    let ws = await call(`/bots/${id}/web-session`);
    assert.equal(ws.body.network, "system");
    assert.equal(ws.body.partition, `persist:crane-bot-${id}`);
    assert.equal(ws.body.proxyPath, undefined);
    assert.deepEqual(ws.body.permissions, []);
    await call(`/bots/${id}`, { method: "PATCH", body: JSON.stringify({ networkMode: "direct", webPermissions: [{ origin: "https://chatgpt.com", permission: "camera" }] }) });
    ws = await call(`/bots/${id}/web-session`);
    assert.equal(ws.body.network, "direct");
    assert.deepEqual(ws.body.permissions, [], "PATCH can never write grants");
    bot = (await call(`/bots/${id}`)).body;
    assert.match(bot.webSessionKey, /:direct$/, "a mode change remounts the page");
    assert.equal((await call("/bots/network-default", { method: "PUT", body: JSON.stringify({ mode: "nope" }) })).status, 400);
    assert.equal((await call("/bots/network-default", { method: "PUT", body: JSON.stringify({ mode: "direct" }) })).body.defaultMode, "direct");
    // R17.7 round 9: only the desktop shell (its prompt path) can write an "always allow" grant.
    assert.equal((await call(`/bots/${id}/web-permissions`, { method: "POST", body: JSON.stringify({ origin: "https://chatgpt.com/c/1", permission: "microphone" }) })).status, 403);
    const desk = devices.replaceDesktop();
    const callDesk = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: { ...h, authorization: `Bearer ${desk.token}` } });
      return { status: res.status, body: await res.json() };
    };
    const granted = await callDesk(`/bots/${id}/web-permissions`, { method: "POST", body: JSON.stringify({ origin: "https://chatgpt.com/c/1", permission: "microphone" }) });
    assert.deepEqual(granted.body.permissions.map((g: any) => [g.origin, g.permission]), [["https://chatgpt.com", "microphone"]]);
    assert.equal((await callDesk(`/bots/${id}/web-permissions`, { method: "POST", body: JSON.stringify({ origin: "https://chatgpt.com", permission: "usb" }) })).status, 400);
    assert.equal((await call(`/bots/${id}/web-session`)).body.permissions.length, 1);
    const revoked = await call(`/bots/${id}/web-permissions`, { method: "DELETE", body: JSON.stringify({ origin: "https://chatgpt.com", permission: "microphone" }) });
    assert.deepEqual(revoked.body.permissions, []);
    await call(`/bots/${id}`, { method: "PATCH", body: JSON.stringify({ proxyUrl: "http://10.1.2.3:8080" }) });
    ws = await call(`/bots/${id}/web-session`);
    assert.equal(ws.body.network, "proxy");
    assert.match(ws.body.proxyPath, /desktop-proxy$/);

    const started = await call("/bot-accounts/login", { method: "POST", body: JSON.stringify({ platformId: "grok" }) });
    const session = await call(`/bot-accounts/${started.body.account.id}/login-session`);
    assert.deepEqual(session.body, { accountId: started.body.account.id, partition: partitionForBotAccount(started.body.account.id),
      loginUrl: "https://grok.com", platformName: "Grok Bot", network: "direct" });
    assert.equal((await call("/bot-accounts/nope/login-session")).status, 404);
    assert.equal((await fetch(`${base}/bot-accounts/${started.body.account.id}/login-session`)).status, 401);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("partitions: stored Bot partitions are re-derived from the id; a Bot id may not alias an account partition", () => {
  const home = mkdtempSync(join(tmpdir(), "crane-r177-iso-"));
  try {
    writeFileSync(join(home, "bots.json"), JSON.stringify({ version: 1, bots: [
      { id: "web-a", kind: "platform", presetId: "grok", name: "A", url: "https://a.example", transport: "webview", partition: "persist:shared", createdAt: 1, updatedAt: 1 },
      { id: "web-b", kind: "platform", presetId: "grok", name: "B", url: "https://b.example", transport: "webview", partition: "persist:shared", createdAt: 1, updatedAt: 1 },
    ] }));
    const reg = new BotRegistry(home, { userHome: home });
    assert.equal(reg.get("web-a")?.partition, "persist:crane-bot-web-a", "stored partitions are re-derived from the id");
    assert.equal(reg.get("web-b")?.partition, "persist:crane-bot-web-b");
    assert.throws(() => reg.create({ id: "account-abc", name: "alias", transport: "webview" } as any), /invalid Bot id/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
