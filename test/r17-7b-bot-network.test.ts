import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WebContentsViewManager,
  accountPartitionAllowed,
  accountPartitionFor,
  grantablePermissions,
  identityProviderRefusal,
  importSessionCookies,
  legacyAccountPartitionFor,
  pageLoadFailure,
  parseSessionCookies,
// @ts-expect-error bot-views.mjs is plain JS
} from "../desktop/electron/bot-views.mjs";
import { BotRegistry } from "../src/bots.ts";
import { BotAccountStore, legacyPartitionForBotAccount, partitionForBotAccount } from "../src/bot-accounts.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

// Round 7b: visible per-Bot network mode (跟随系统代理 / 直连 / 专用代理), same-partition sign-in popups with
// IdP-refusal recovery, Core-derived account partitions, and per-Bot permission prompts. Synthetic fixtures only.

type Handler = (...args: any[]) => any;
class MockSession extends EventEmitter {
  proxyConfigs: unknown[] = [];
  failProxy = false;
  requestHandler?: Handler;
  checkHandler?: Handler;
  cookieJar: any[] = [];
  proxyRule = "DIRECT";
  cookies = { set: async (c: any) => { if (c.name === "boom") throw new Error("x"); this.cookieJar.push(c); }, flushStore: async () => {} };
  async setProxy(config: unknown) { if (this.failProxy) throw new Error("synthetic"); this.proxyConfigs.push(config); }
  async closeAllConnections() {}
  async resolveProxy() { return this.proxyRule; }
  setPermissionRequestHandler(h: Handler) { this.requestHandler = h; }
  setPermissionCheckHandler(h: Handler) { this.checkHandler = h; }
  setDevicePermissionHandler() {}
  setDisplayMediaRequestHandler() {}
}
let wcId = 500;
class MockContents extends EventEmitter {
  id = wcId++;
  url = "";
  failNext = 0;
  openHandler?: Handler;
  closed = false;
  navigationHistory = { canGoBack: () => false, canGoForward: () => false };
  getURL() { return this.url; }
  async loadURL(url: string) {
    this.url = url;
    if (this.failNext) { const errno = this.failNext; this.failNext = 0; throw Object.assign(new Error("fail"), { errno, code: "ERR" }); }
  }
  setWindowOpenHandler(h: Handler) { this.openHandler = h; }
  isCrashed() { return false; }
  isDestroyed() { return this.closed; }
  isLoading() { return false; }
  isLoadingMainFrame() { return false; }
  close() { if (!this.closed) { this.closed = true; this.emit("destroyed"); } }
}

function harness(deps: Record<string, unknown> = {}) {
  const sessions = new Map<string, MockSession>();
  const defaultSession = new MockSession();
  const session = {
    defaultSession,
    fromPartition(name: string) {
      if (!sessions.has(name)) sessions.set(name, new MockSession());
      return sessions.get(name)!;
    },
  };
  const views: any[] = [];
  class View {
    webContents = new MockContents();
    options: any;
    constructor(options: any) { this.options = options; views.push(this); }
    setBounds() {}
  }
  const sent: Array<[string, any]> = [];
  const attached: any[] = [];
  const win = {
    isDestroyed: () => false,
    webContents: { send: (topic: string, data: any) => sent.push([topic, data]), getZoomFactor: () => 1 },
    contentView: {
      get children() { return attached; },
      addChildView(v: any) { if (!attached.includes(v)) attached.push(v); },
      removeChildView(v: any) { const i = attached.indexOf(v); if (i >= 0) attached.splice(i, 1); },
    },
  };
  const opened: string[] = [];
  const mgr = new WebContentsViewManager(() => win, { session, WebContentsView: View, shell: { openExternal: async (u: string) => { opened.push(u); } }, ...deps });
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const states = () => sent.filter(([t]) => t === "crane-desktop:bot-view-state").map(([, s]) => s);
  return { mgr, sessions, defaultSession, views, sent, opened, settle, states };
}
const lease = (port: number) => async () => ({
  proxy: { id: `b-${port}`, listenPort: port, proxyServerUri: `http://127.0.0.1:${port}`, bridgeUser: "u", bridgeSecret: "s" },
  release: () => {},
});

test("network: 跟随系统代理 is an explicit setProxy({mode:'system'}); 直连 is direct; 专用代理 is fixed and fail-closed", async () => {
  const h = harness();
  try {
    await h.mgr.mount({ botId: "sys", url: "https://s.example/", proxy: null, network: "system" });
    await h.mgr.mount({ botId: "dir", url: "https://d.example/", proxy: null, network: "direct" });
    await h.mgr.mount({ botId: "pro", url: "https://p.example/", network: "system" }, lease(19801));
    assert.deepEqual(h.sessions.get("persist:crane-bot-sys")!.proxyConfigs, [{ mode: "system" }]);
    assert.deepEqual(h.sessions.get("persist:crane-bot-dir")!.proxyConfigs, [{ mode: "direct" }]);
    assert.deepEqual(h.sessions.get("persist:crane-bot-pro")!.proxyConfigs,
      [{ mode: "fixed_servers", proxyRules: "http://127.0.0.1:19801", proxyBypassRules: "localhost,127.0.0.1,::1" }], "a dedicated proxy always wins");
    assert.equal(h.mgr.views.get("sys").state.network, "system", "the state tells the shell which network is in use");
    assert.equal(h.mgr.views.get("pro").state.network, "proxy");
    // Switching 系统 -> 直连 re-applies explicitly.
    await h.mgr.mount({ botId: "sys", url: "https://s.example/", proxy: null, network: "direct" });
    assert.deepEqual(h.sessions.get("persist:crane-bot-sys")!.proxyConfigs, [{ mode: "system" }, { mode: "direct" }]);
    // A failed dedicated proxy never falls back to the system proxy, even when the Bot's mode is "system".
    const failing = harness();
    failing.sessions.set("persist:crane-bot-pf", Object.assign(new MockSession(), { failProxy: true }));
    const blocked = await failing.mgr.mount({ botId: "pf", url: "https://p.example/", network: "system" }, lease(19802));
    assert.equal(blocked.blocked, true);
    assert.match(blocked.reason, /不会改用系统代理/);
    assert.equal(failing.views.length, 0);
    assert.deepEqual(failing.sessions.get("persist:crane-bot-pf")!.proxyConfigs, []);
    const unacquired = await failing.mgr.mount({ botId: "pq", url: "https://p.example/", network: "system" },
      async () => ({ ok: false, blocked: true, reason: "代理不可用，已断开（不会用本机真实 IP 连接）" }) as any);
    assert.equal(unacquired.blocked, true);
    assert.equal(failing.sessions.has("persist:crane-bot-pq"), false, "no session is configured when the lease is refused");
    failing.mgr.disposeAll();
  } finally { h.mgr.disposeAll(); }
});

test("network: a direct Bot that cannot connect while the OS has a proxy says so and offers 跟随系统代理", async () => {
  const h = harness();
  try {
    h.defaultSession.proxyRule = "PROXY 127.0.0.1:7890";
    await h.mgr.mount({ botId: "dir", url: "https://chat.example/", proxy: null, network: "direct" });
    await h.settle();
    const wc = h.mgr.views.get("dir").view.webContents as MockContents;
    wc.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "https://chat.example/", true);
    await h.settle();
    const last = h.states().at(-1);
    assert.equal(last.status, "error");
    assert.equal(last.action, "use-system-proxy");
    assert.match(last.reason, /系统代理/);
    assert.match(last.reason, /直连/);
    // No OS proxy => plain direct copy, no switch offered.
    const plain = harness();
    await plain.mgr.mount({ botId: "dir", url: "https://chat.example/", proxy: null, network: "direct" });
    (plain.mgr.views.get("dir").view.webContents as MockContents).emit("did-fail-load", {}, -118, "TIMED_OUT", "https://chat.example/", true);
    await plain.settle();
    assert.equal(plain.states().at(-1).action, undefined);
    assert.match(plain.states().at(-1).reason, /直连/);
    plain.mgr.disposeAll();
    assert.match(pageLoadFailure(-105, "system"), /跟随系统代理/);
    assert.match(pageLoadFailure(-130, "system"), /系统代理无法连接/);
    assert.match(pageLoadFailure(-130, "proxy"), /不会改用系统代理/);
  } finally { h.mgr.disposeAll(); }
});

test("sign-in: an IdP refusal in a same-partition popup closes it and shows the recovery card (no UA spoofing)", async () => {
  assert.equal(identityProviderRefusal("https://accounts.google.com/v3/signin/rejected?continue=x"), "Google");
  assert.equal(identityProviderRefusal("https://accounts.google.com/signin/rejected"), "Google");
  const authError = Buffer.from("\n\x14disallowed_useragent\x12x").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  assert.equal(identityProviderRefusal(`https://accounts.google.com/signin/oauth/error?authError=${authError}`), "Google");
  assert.equal(identityProviderRefusal("https://accounts.google.com/o/oauth2/v2/auth?client_id=x"), null);
  assert.equal(identityProviderRefusal("https://chatgpt.com/auth/login"), null);
  const h = harness();
  try {
    await h.mgr.mount({ botId: "claude", url: "https://claude.example/login", proxy: null, network: "system" });
    await h.settle();
    const wc = h.mgr.views.get("claude").view.webContents as MockContents;
    const googleBlocked = wc.openHandler!({ url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" });
    assert.equal(googleBlocked.action, "deny", "Google OAuth hops directly to the system default browser");
    assert.deepEqual(h.opened, ["https://accounts.google.com/o/oauth2/v2/auth?x=1"]);

    const allowed = wc.openHandler!({ url: "https://idp.example.com/o/oauth2/auth?x=1" });
    assert.equal(allowed.action, "allow");
    assert.equal(allowed.overrideBrowserWindowOptions.webPreferences.partition, "persist:crane-bot-claude");
    const popup = new MockContents();
    wc.emit("did-create-window", { webContents: popup });
    assert.ok(h.mgr.views.get("claude").popups.has(popup));
    popup.emit("did-navigate", {}, "https://idp.example.com/signin/oauth/error?error=disallowed_useragent");
    assert.equal(popup.closed, true, "the refused popup is closed");
    const last = h.states().at(-1);
    assert.equal(last.status, "error");
    assert.equal(last.action, "signin-recovery");
    assert.equal(last.provider, "idp.example.com");
    assert.deepEqual(h.opened, ["https://accounts.google.com/o/oauth2/v2/auth?x=1"], "IdP refusal does not open extra external hops by itself");
  } finally { h.mgr.disposeAll(); }
});

test("sign-in recovery: a pasted session is imported into ONE partition and only for the platform's own site", async () => {
  const header = parseSessionCookies("Cookie: session=abc; __Host-csrf=1; bad name=2", "https://chatgpt.com/");
  assert.deepEqual(header.cookies.map((c: any) => c.name), ["session", "__Host-csrf"]);
  assert.equal(header.skipped, 1);
  assert.ok(header.cookies.every((c: any) => c.url.startsWith("https://chatgpt.com/") && c.domain === undefined));
  const json = parseSessionCookies(JSON.stringify([
    { name: "a", value: "1", domain: ".chatgpt.com", path: "/", secure: true, httpOnly: true, expirationDate: 2000000000, sameSite: "lax" },
    { name: "b", value: "2", domain: "auth.chatgpt.com", path: "/x" },
    { name: "evil", value: "3", domain: ".google.com" },
    { name: "suffix", value: "4", domain: ".com" },
  ]), "https://chatgpt.com/");
  assert.deepEqual(json.cookies.map((c: any) => c.name), ["a", "b"], "other sites and public suffixes are dropped");
  assert.equal(json.cookies[0].domain, ".chatgpt.com");
  assert.equal(json.cookies[0].sameSite, "lax");
  const state = parseSessionCookies(JSON.stringify({ cookies: [{ name: "c", value: "3", domain: "chatgpt.com", expires: 1900000000 }] }), "https://chatgpt.com");
  assert.equal(state.cookies[0].expirationDate, 1900000000);
  assert.throws(() => parseSessionCookies("", "https://chatgpt.com"), /没有可导入/);
  assert.throws(() => parseSessionCookies("{bad", "https://chatgpt.com"), /JSON/);
  assert.throws(() => parseSessionCookies("x".repeat(300 * 1024), "https://chatgpt.com"), /过大/);
  const one = new MockSession();
  const other = new MockSession();
  const result = await importSessionCookies(one, "a=1; boom=2", "https://chatgpt.com/");
  assert.deepEqual(result, { imported: 1, skipped: 1 });
  assert.equal(other.cookieJar.length, 0);
  // The desktop shell derives the target partition from Core for both surfaces.
  const main = readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
  const viewImport = main.slice(main.indexOf('"crane-desktop:bot-view-import-session"'), main.indexOf('"crane-desktop:bot-account-import-session"'));
  assert.match(viewImport, /fetchBotWebSession\(botId\)/);
  assert.match(viewImport, /fromPartition\(target\.partition\)/);
  assert.doesNotMatch(main, /cookies\.get\(\{\}\)[\s\S]{0,200}cookies\.set/, "never copies a whole jar between sessions");
  const hop = main.slice(main.indexOf('"crane-desktop:bot-view-open-signin-external"'), main.indexOf('"crane-desktop:bot-view-import-session"'));
  assert.match(hop, /network === "proxy"/, "a proxied Bot never hops to the system browser (it would bypass the proxy)");
});

test("partitions: account partitions are derived from the id (Core and desktop agree); a.b and a_b never collide", () => {
  for (const id of ["bacc_0123456789abcdef", "a_b", "a-b", "a.b", "中文", "x/../y", "A".repeat(128)]) {
    assert.equal(accountPartitionFor(id), partitionForBotAccount(id), id);
    assert.equal(legacyAccountPartitionFor(id), legacyPartitionForBotAccount(id), id);
  }
  assert.notEqual(partitionForBotAccount("a.b"), partitionForBotAccount("a_b"));
  assert.equal(partitionForBotAccount("bacc_1"), "persist:crane-bot-account-bacc_1", "minted ids keep their historic partition");
  assert.equal(accountPartitionAllowed("a.b", partitionForBotAccount("a.b")), true);
  assert.equal(accountPartitionAllowed("a.b", "persist:crane-bot-account-a_b"), true, "legacy jar stays reachable when Core hands it out");
  assert.equal(accountPartitionAllowed("acc_x", "persist:crane-bot-account-acc_y"), false);
  assert.equal(accountPartitionAllowed("acc_x", "persist:crane-bot-account-../x"), false);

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

test("permissions: prompt → allow once / always for this Bot / deny; stored grants drive the check handler; sign-in windows and other permissions stay denied", async () => {
  assert.deepEqual(grantablePermissions("media", { mediaTypes: ["audio", "video"] }), ["microphone", "camera"]);
  assert.equal(grantablePermissions("display-capture", {}), null);
  assert.equal(grantablePermissions("geolocation", {}), null);
  const prompts: any[] = [];
  const persisted: any[] = [];
  const h = harness({
    promptPermission: (p: any) => prompts.push(p),
    persistGrant: async (botId: string, origin: string, permissions: string[]) => {
      persisted.push({ botId, origin, permissions });
      return permissions.map((permission) => ({ origin, permission, grantedAt: 1 }));
    },
  });
  try {
    await h.mgr.mount({ botId: "gpt", url: "https://chatgpt.com/", proxy: null, network: "system",
      permissions: [{ origin: "https://chatgpt.com", permission: "notifications", grantedAt: 1 }] });
    const ses = h.sessions.get("persist:crane-bot-gpt")!;
    const wc = h.mgr.views.get("gpt").view.webContents as MockContents;
    const ask = (contents: any, permission: string, details: any) => new Promise((resolve) => ses.requestHandler!(contents, permission, resolve, details));
    const mic = { mediaTypes: ["audio"], requestingUrl: "https://chatgpt.com/c/1" };
    assert.equal(ses.checkHandler!(wc, "notifications", "https://chatgpt.com", {}), true, "stored grant");
    assert.equal(ses.checkHandler!(wc, "media", "https://chatgpt.com", { mediaType: "audio" }), false);
    assert.equal(await ask(wc, "notifications", { requestingUrl: "https://chatgpt.com/" }), true, "a stored grant never prompts");
    assert.equal(prompts.length, 0);

    const denied = ask(wc, "media", mic);
    await h.settle();
    assert.equal(prompts.length, 1);
    assert.deepEqual({ ...prompts[0], id: undefined }, { botId: "gpt", id: undefined, origin: "https://chatgpt.com", permissions: ["microphone"] });
    assert.deepEqual(h.mgr.pendingPermissionsFor("gpt").map((p: any) => p.id), [prompts[0].id]);
    await h.mgr.respondPermission(prompts[0].id, "deny");
    assert.equal(await denied, false);

    const once = ask(wc, "media", mic);
    await h.settle();
    await h.mgr.respondPermission(prompts[1].id, "once");
    assert.equal(await once, true);
    assert.equal(persisted.length, 0, "allow once is never stored");
    assert.equal(ses.checkHandler!(wc, "media", "https://chatgpt.com", { mediaType: "audio" }), true, "once = this page session");

    const cam = ask(wc, "media", { mediaTypes: ["video"], requestingUrl: "https://chatgpt.com/" });
    await h.settle();
    await h.mgr.respondPermission(prompts[2].id, "always");
    assert.equal(await cam, true);
    assert.deepEqual(persisted, [{ botId: "gpt", origin: "https://chatgpt.com", permissions: ["camera"] }]);

    // Revoke (Core re-read) clears both stored and once grants.
    h.mgr.updateGrants("gpt", []);
    assert.equal(ses.checkHandler!(wc, "media", "https://chatgpt.com", { mediaType: "video" }), false);
    assert.equal(ses.checkHandler!(wc, "media", "https://chatgpt.com", { mediaType: "audio" }), false);

    // Never grantable, never prompted.
    for (const p of ["display-capture", "geolocation", "hid", "serial", "usb", "clipboard-read"]) assert.equal(await ask(wc, p, { requestingUrl: "https://chatgpt.com/" }), false, p);
    // A surface the manager does not own (the pool sign-in window on the same partition) is denied without a prompt.
    const signInWindow = new MockContents();
    assert.equal(await ask(signInWindow, "media", mic), false);
    assert.equal(ses.checkHandler!(signInWindow, "notifications", "https://chatgpt.com", {}), false);
    assert.equal(prompts.length, 3);
    // Closing the view denies its open prompts.
    const pending = ask(wc, "notifications", { requestingUrl: "https://other.chatgpt.com/" });
    await h.settle();
    h.mgr.hibernate("gpt", true);
    assert.equal(await pending, false);
  } finally { h.mgr.disposeAll(); }

  // Without a prompter (e.g. no window) the old deny-by-default holds.
  const bare = harness();
  try {
    await bare.mgr.mount({ botId: "b", url: "https://b.example/", proxy: null });
    const ses = bare.sessions.get("persist:crane-bot-b")!;
    const wc = bare.mgr.views.get("b").view.webContents;
    assert.equal(await new Promise((r) => ses.requestHandler!(wc, "media", r, { mediaTypes: ["audio"], requestingUrl: "https://b.example/" })), false);
  } finally { bare.mgr.disposeAll(); }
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
    assert.match(ws.body.proxyPath, /proxy-acquire$/);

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

test("desktop main: mount and sign-in never accept a partition from the renderer", () => {
  const main = readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
  const mount = main.slice(main.indexOf('"crane-desktop:bot-view-mount"'), main.indexOf('"crane-desktop:bot-view-bounds"'));
  assert.doesNotMatch(mount, /payload\??\.partition/);
  assert.match(mount, /fetchBotWebSession\(botId\)/);
  const fetchSession = main.slice(main.indexOf("async function fetchBotWebSession"), main.indexOf("async function fetchAccountLoginSession"));
  assert.match(fetchSession, /botPartitionAllowed\(botId, data\?\.partition, accountId\)/);
  assert.match(fetchSession, /\(data\.network === "proxy"\) !== \(typeof data\.proxyPath === "string"\)/, "a proxied session must carry its lease path (fail-closed)");
  const preload = readFileSync(new URL("../desktop/electron/preload.cjs", import.meta.url), "utf8");
  assert.match(preload, /respondPermission/);
  assert.match(preload, /importSession/);
});
