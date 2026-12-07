import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WebContentsViewManager,
  BOT_ALLOWED_PERMISSIONS,
  botPartitionAllowed,
  botWebPreferences,
  createGoogleOAuthHandoff,
  decidePopup,
  hardenBotSession,
  isGoogleOAuthUrl,
  safeDownloadName,
  topLevelUrlAllowed,
// @ts-expect-error bot-views.mjs is plain JS
} from "../desktop/electron/bot-views.mjs";
import { BotRegistry } from "../src/bots.ts";

// ---------------------------------------------------------------------------
// Synthetic Electron mock: sessions per partition, WebContentsView, window.
// ---------------------------------------------------------------------------

type Handler = (...args: any[]) => any;

class MockSession extends EventEmitter {
  proxyConfigs: unknown[] = [];
  failProxy = false;
  closedConnections = 0;
  requestHandler?: Handler;
  checkHandler?: Handler;
  deviceHandler?: Handler;
  displayHandler?: Handler;
  partition: string;
  constructor(partition: string) { super(); this.partition = partition; }
  async setProxy(config: unknown) {
    if (this.failProxy) throw new Error("synthetic setProxy failure");
    this.proxyConfigs.push(config);
  }
  async closeAllConnections() { this.closedConnections++; }
  setPermissionRequestHandler(h: Handler) { this.requestHandler = h; }
  setPermissionCheckHandler(h: Handler) { this.checkHandler = h; }
  setDevicePermissionHandler(h: Handler) { this.deviceHandler = h; }
  setDisplayMediaRequestHandler(h: Handler) { this.displayHandler = h; }
}

let nextWcId = 1;
class MockContents extends EventEmitter {
  id = nextWcId++;
  url = "";
  loads: string[] = [];
  crashed = false;
  destroyed = false;
  openHandler?: Handler;
  userAgentWrites = 0;
  navigationHistory = { canGoBack: () => false, canGoForward: () => false, goBack() {}, goForward() {} };
  partition: string;
  constructor(partition: string) { super(); this.partition = partition; }
  getURL() { return this.url; }
  async loadURL(url: string) { this.loads.push(url); this.url = url; }
  setWindowOpenHandler(h: Handler) { this.openHandler = h; }
  setUserAgent() { this.userAgentWrites++; }
  getUserAgent() { return "Mozilla/5.0 Chrome/140 Electron/45.3.3"; }
  isCrashed() { return this.crashed; }
  isDestroyed() { return this.destroyed; }
  isLoading() { return false; }
  isLoadingMainFrame() { return false; }
  reload() {}
  close() { if (!this.destroyed) { this.destroyed = true; this.emit("destroyed"); } }
}

function harness(opts: { defaultSessionFor?: string; unhardened?: string; failProxyFor?: string; downloadsDir?: string | null } = {}) {
  const sessions = new Map<string, MockSession>();
  const defaultSession = new MockSession("");
  const fromPartitionCalls: string[] = [];
  const session = {
    defaultSession,
    fromPartition(name: string) {
      fromPartitionCalls.push(name);
      if (!name || name === opts.defaultSessionFor) return defaultSession;
      let ses = sessions.get(name);
      if (!ses) {
        ses = new MockSession(name);
        if (name === opts.unhardened) (ses as any).setPermissionCheckHandler = undefined;
        if (name === opts.failProxyFor) ses.failProxy = true;
        sessions.set(name, ses);
      }
      return ses;
    },
  };
  const views: any[] = [];
  class MockView {
    webContents: MockContents;
    options: { webPreferences: Record<string, unknown> };
    constructor(options: { webPreferences: Record<string, unknown> }) {
      this.options = options;
      this.webContents = new MockContents(String(options.webPreferences.partition));
      views.push(this);
    }
    setBounds() {}
  }
  const attached: any[] = [];
  const sent: Array<[string, any]> = [];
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
  const shell = { openExternal: async (url: string) => { opened.push(url); } };
  const mgr = new WebContentsViewManager(() => win, {
    session, WebContentsView: MockView, shell,
    ...(opts.downloadsDir !== undefined ? { downloadsDir: opts.downloadsDir } : {}),
  });
  const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  return { mgr, sessions, defaultSession, fromPartitionCalls, views, attached, sent, opened, settle };
}

const lease = (port: number, released: string[] = []) => async () => ({
  proxy: { id: `bridge-${port}`, listenPort: port, proxyServerUri: `http://127.0.0.1:${port}`, bridgeUser: "fixture-user", bridgeSecret: "fixture-secret" },
  release: () => { released.push(String(port)); },
});

// ---------------------------------------------------------------------------

test("isolation: every Bot gets its own persist partition and session; the default session is never used", async () => {
  const h = harness();
  try {
    const a = await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    const b = await h.mgr.mount({ botId: "beta", url: "https://b.example/" });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(a.partition, "persist:crane-bot-alpha");
    assert.equal(b.partition, "persist:crane-bot-beta");
    assert.notEqual(a.partition, b.partition);
    assert.deepEqual(h.views.map((v) => v.options.webPreferences.partition), ["persist:crane-bot-alpha", "persist:crane-bot-beta"]);
    assert.ok(!h.fromPartitionCalls.includes(""), "never asks for the default (empty) partition");
    assert.equal(h.defaultSession.proxyConfigs.length, 0);
    assert.equal(h.defaultSession.requestHandler, undefined, "default session untouched");
    assert.equal(h.sessions.size, 2);
    // Re-entering alpha reuses alpha's own warm view, never beta's.
    const again = await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    assert.equal(again.partition, "persist:crane-bot-alpha");
    await h.settle();
    assert.deepEqual(h.attached, [h.mgr.views.get("alpha").view], "only the active Bot's own view is attached");
    assert.equal(h.views.length, 2, "no extra views for a warm re-entry");
  } finally { h.mgr.disposeAll(); }
});

test("isolation: partition policy refuses empty, shared, foreign and aliasing partitions (fail-closed)", async () => {
  assert.equal(botPartitionAllowed("alpha", "persist:crane-bot-alpha"), true);
  assert.equal(botPartitionAllowed("alpha", "persist:crane-bot-account-acc_1", "acc_1"), true);
  assert.equal(botPartitionAllowed("alpha", "persist:crane-bot-account-acc_1"), false, "an account partition needs its account id");
  assert.equal(botPartitionAllowed("alpha", "persist:crane-bot-account-acc_1", "acc_2"), false, "account X never opens account Y's jar");
  for (const bad of ["", "crane-bot-alpha", "persist:crane-bot-beta", "persist:shared", "persist:crane-bot-", "persist:crane-bot-account-", "persist:crane-bot-account-../x"]) {
    assert.equal(botPartitionAllowed("alpha", bad), false, bad);
  }
  assert.equal(botPartitionAllowed("account-x", "persist:crane-bot-account-x"), false, "a Bot id may not alias a pool account partition");

  const h = harness({ defaultSessionFor: "persist:crane-bot-gamma", unhardened: "persist:crane-bot-delta" });
  try {
    const foreign = await h.mgr.mount({ botId: "alpha", url: "https://a.example/", partition: "persist:crane-bot-beta" });
    assert.equal(foreign.blocked, true);
    const leaked = await h.mgr.mount({ botId: "gamma", url: "https://g.example/" });
    assert.equal(leaked.blocked, true, "a session that resolves to the default session is refused");
    const unhardened = await h.mgr.mount({ botId: "delta", url: "https://d.example/" });
    assert.equal(unhardened.blocked, true, "a session without deny-by-default handlers is refused");
    assert.equal(h.views.length, 0, "no view (and so no load) is ever created for a refused session");
    assert.equal(h.mgr.activeBotId, null);
  } finally { h.mgr.disposeAll(); }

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

test("isolation: each session gets its own proxy before the first load; no proxy => direct, never system", async () => {
  const h = harness();
  try {
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" }, lease(19701));
    await h.mgr.mount({ botId: "beta", url: "https://b.example/" }, lease(19702));
    await h.mgr.mount({ botId: "plain", url: "https://p.example/", proxy: null });
    const a = h.sessions.get("persist:crane-bot-alpha")!;
    const b = h.sessions.get("persist:crane-bot-beta")!;
    const p = h.sessions.get("persist:crane-bot-plain")!;
    assert.deepEqual(a.proxyConfigs, [{ mode: "fixed_servers", proxyRules: "http://127.0.0.1:19701", proxyBypassRules: "localhost,127.0.0.1,::1" }]);
    assert.deepEqual(b.proxyConfigs, [{ mode: "fixed_servers", proxyRules: "http://127.0.0.1:19702", proxyBypassRules: "localhost,127.0.0.1,::1" }]);
    assert.deepEqual(p.proxyConfigs, [{ mode: "direct" }]);
    for (const ses of [a, b, p]) {
      assert.ok(!ses.proxyConfigs.some((c: any) => c.mode === "system"), "never the system proxy");
      assert.equal(ses.closedConnections, 1, "pooled sockets are dropped after a proxy change");
    }
    // Ordering: setProxy resolved before loadURL was issued for that view.
    for (const view of h.views) assert.equal(view.webContents.loads.length, 1);
    // Proxy auth answers only the view's own bridge.
    const answered: string[] = [];
    const ev = { preventDefault() {} };
    const wcA = h.mgr.views.get("alpha").view.webContents;
    const wcB = h.mgr.views.get("beta").view.webContents;
    assert.equal(h.mgr.handleAppLogin(ev, wcA, { isProxy: true, port: 19702 }, (u: string) => answered.push(u)), false, "A never answers B's bridge");
    assert.equal(h.mgr.handleAppLogin(ev, wcB, { isProxy: true, port: 19702 }, (u: string) => answered.push(u)), true);
    assert.equal(h.mgr.handleAppLogin(ev, wcA, { isProxy: false, port: 19701 }, (u: string) => answered.push(u)), false, "site auth is never auto-answered");
    assert.deepEqual(answered, ["fixture-user"]);
  } finally { h.mgr.disposeAll(); }
});

test("isolation: setProxy rejection blocks the load and creates no view; a later success recovers", async () => {
  const h = harness({ failProxyFor: "persist:crane-bot-alpha" });
  const released: string[] = [];
  try {
    const result = await h.mgr.mount({ botId: "alpha", url: "https://a.example/" }, lease(19711, released));
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.reason, /不会改用系统代理/);
    assert.equal(h.views.length, 0, "no view => nothing can load through the system/default route");
    assert.deepEqual(released, ["19711"], "the proxy lease is released on the failed mount");
    assert.equal(h.mgr.activeBotId, null);
    const direct = await h.mgr.mount({ botId: "alpha", url: "https://a.example/", proxy: null });
    assert.equal(direct.blocked, true, "a direct config that cannot be applied is refused too");
    h.sessions.get("persist:crane-bot-alpha")!.failProxy = false;
    const ok = await h.mgr.mount({ botId: "alpha", url: "https://a.example/" }, lease(19712, released));
    assert.equal(ok.ok, true);
    assert.equal(h.views.length, 1);
    assert.deepEqual(h.sessions.get("persist:crane-bot-alpha")!.proxyConfigs,
      [{ mode: "fixed_servers", proxyRules: "http://127.0.0.1:19712", proxyBypassRules: "localhost,127.0.0.1,::1" }]);
  } finally { h.mgr.disposeAll(); }
});

test("isolation: deny-by-default permissions, device and display-media handlers on every Bot session", async () => {
  const h = harness();
  try {
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    const ses = h.sessions.get("persist:crane-bot-alpha")!;
    const ask = (permission: string) => new Promise((resolve) => ses.requestHandler!(null, permission, resolve, {}));
    for (const permission of ["media", "geolocation", "notifications", "clipboard-read", "display-capture", "hid", "usb", "serial", "openExternal", "midiSysex", "unknown", "fileSystem", "local-network-access"]) {
      assert.equal(await ask(permission), false, permission);
      assert.equal(ses.checkHandler!(null, permission, "https://a.example"), false, permission);
    }
    for (const permission of BOT_ALLOWED_PERMISSIONS) {
      assert.equal(await ask(permission), true, permission);
    }
    assert.equal(ses.deviceHandler!({ deviceType: "usb" }), false);
    let display: unknown = "unset";
    ses.displayHandler!({}, (streams: unknown) => { display = streams; });
    assert.equal(display, null, "getDisplayMedia is denied");
    assert.equal(hardenBotSession({}), false, "missing APIs => hardening fails => caller refuses to load");
    assert.equal(hardenBotSession(null), false);
  } finally { h.mgr.disposeAll(); }
});

test("isolation: hardened webPreferences and no user-agent rewriting", async () => {
  const prefs = botWebPreferences("persist:crane-bot-alpha");
  assert.equal(prefs.partition, "persist:crane-bot-alpha");
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.webSecurity, true);
  assert.equal(prefs.allowRunningInsecureContent, false);
  assert.equal(prefs.webviewTag, false);
  assert.ok(!("preload" in prefs), "Bot pages never receive the shell preload");
  const h = harness();
  try {
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    assert.deepEqual(h.views[0].options.webPreferences, prefs);
    assert.equal(h.views[0].webContents.userAgentWrites, 0, "no UA spoofing");
  } finally { h.mgr.disposeAll(); }
  const src = readFileSync(new URL("../desktop/electron/bot-views.mjs", import.meta.url), "utf8")
    + readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /setUserAgent\(|onBeforeSendHeaders|User-Agent/, "no UA rewriting anywhere in the desktop shell");
  // The system proxy is only ever applied as the explicit "跟随系统代理" network key, never as a fallback.
  assert.equal(src.match(/mode:\s*"system"/g)?.length, 1, "exactly one place applies the system proxy");
  assert.match(src, /key === "system" \? \{ mode: "system" \} : \{ mode: "direct" \}/);
});

test("isolation: Google OAuth opens externally once per attempt, with other OAuth and same-site child windows sharing the Bot partition", async () => {
  assert.equal(isGoogleOAuthUrl("https://accounts.google.com/o/oauth2/v2/auth"), true);
  assert.equal(isGoogleOAuthUrl("https://signin.accounts.google.com/v3"), true);
  assert.equal(isGoogleOAuthUrl("https://antigravity.google.com/"), false);
  assert.deepEqual(decidePopup("https://chat.example.com/share/1", "https://chat.example.com/"), { action: "child" });
  assert.deepEqual(decidePopup("https://cdn.example.com/x", "https://chat.example.com/"), { action: "child" });
  assert.deepEqual(
    decidePopup("https://accounts.google.com/o/oauth2/v2/auth?x=1", "https://chat.example.com/"),
    { action: "external", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" },
  );
  assert.deepEqual(decidePopup("https://accounts.google.com/o/oauth2/v2/auth", "https://chat.example.com/", true), { action: "deny" });
  assert.deepEqual(
    decidePopup("https://accounts.google.com/o/oauth2/v2/auth?x=1", "https://antigravity.google.com/"),
    { action: "external", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" },
  );
  // Trailing-dot FQDN Google OAuth hosts must never bypass external redirect.
  assert.equal(isGoogleOAuthUrl("https://accounts.google.com./o/oauth2/v2/auth"), true);
  assert.equal(isGoogleOAuthUrl("https://signin.accounts.google.com./v3"), true);
  assert.deepEqual(
    decidePopup("https://accounts.google.com./o/oauth2/v2/auth", "https://cue.im/"),
    { action: "external", url: "https://accounts.google.com./o/oauth2/v2/auth" },
  );
  assert.deepEqual(
    decidePopup("https://accounts.google.com./o/oauth2/v2/auth", "https://antigravity.google.com/"),
    { action: "external", url: "https://accounts.google.com./o/oauth2/v2/auth" },
  );
  assert.deepEqual(decidePopup("https://login.microsoftonline.com/common/oauth2/v2.0/authorize", "https://chat.example.com/"), { action: "child", auth: true });
  assert.deepEqual(decidePopup("https://chat.example.com/oauth/authorize", "https://chat.example.com/"), { action: "child", auth: true });
  assert.equal(decidePopup("https://news.other.org/a", "https://chat.example.com/").action, "external");
  assert.equal(decidePopup("https://a.example.co.uk/", "https://b.example.co.uk/").action, "child");
  assert.equal(decidePopup("https://evil.co.uk/", "https://b.example.co.uk/").action, "external");
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "data:text/html,hi", "https://user:pw@chat.example.com/", "not a url"]) {
    assert.deepEqual(decidePopup(bad, "https://chat.example.com/"), { action: "deny" }, bad);
  }

  const h = harness();
  try {
    await h.mgr.mount({ botId: "alpha", url: "https://chat.example.com/" });
    const wc = h.views[0].webContents as MockContents;
    const same = wc.openHandler!({ url: "https://chat.example.com/share" });
    assert.equal(same.action, "allow");
    assert.equal(same.overrideBrowserWindowOptions.webPreferences.partition, "persist:crane-bot-alpha");
    assert.equal(same.overrideBrowserWindowOptions.webPreferences.sandbox, true);
    const nonGoogleOauth = wc.openHandler!({ url: "https://login.microsoftonline.com/signin" });
    assert.equal(nonGoogleOauth.action, "allow", "Non-Google OAuth popups open in-app so the session lands in this Bot's partition");
    assert.equal(nonGoogleOauth.overrideBrowserWindowOptions.webPreferences.partition, "persist:crane-bot-alpha");
    assert.equal(nonGoogleOauth.overrideBrowserWindowOptions.webPreferences.sandbox, true);
    assert.deepEqual(wc.openHandler!({ url: "https://accounts.google.com/signin" }), { action: "deny" });
    assert.deepEqual(wc.openHandler!({ url: "https://elsewhere.org/" }), { action: "deny" });
    assert.deepEqual(wc.openHandler!({ url: "javascript:alert(1)" }), { action: "deny" });
    await h.settle();
    assert.deepEqual(h.opened, ["https://accounts.google.com/signin", "https://elsewhere.org/"], "Google OAuth and cross-site targets hop directly to the system browser");

    // A same-partition popup inherits the guards and the Bot's proxy credentials, and nested popups stay tracked.
    const popup = new MockContents("persist:crane-bot-alpha");
    popup.url = "https://chat.example.com/share";
    wc.emit("did-create-window", { webContents: popup });
    assert.ok(h.mgr.views.get("alpha").popups.has(popup));
    assert.equal(popup.openHandler!({ url: "https://auth.openai.com/" }).action, "allow");
    assert.equal(popup.openHandler!({ url: "https://elsewhere.org/" }).action, "deny");
    const nested = new MockContents("persist:crane-bot-alpha");
    popup.emit("did-create-window", { webContents: nested });
    assert.ok(h.mgr.views.get("alpha").popups.has(nested));
    let prevented = false;
    popup.emit("will-navigate", { url: "file:///etc/hosts", isMainFrame: true, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);

    // All redirect channels deny the embedded navigation, even after the popup already initiated a browser handoff.
    const openedBefore = h.opened.length;
    const googleUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test";
    let navPrevented = false;
    let redirPrevented = false;
    popup.emit("will-navigate", { url: googleUrl, isMainFrame: true, preventDefault: () => { navPrevented = true; } });
    popup.emit("will-redirect", { url: googleUrl, isMainFrame: true, preventDefault: () => { redirPrevented = true; } });
    assert.equal(navPrevented, true);
    assert.equal(redirPrevented, true);
    assert.equal(popup.destroyed, true);
    assert.deepEqual(h.opened.slice(openedBefore), [], "different OAuth URLs in one attempt do not open another browser tab");
    const lastState = h.sent.filter(([topic]) => topic === "crane-desktop:bot-view-state").at(-1)?.[1];
    assert.equal(lastState?.action, "google-oauth");
    assert.equal(lastState?.provider, "Google");

    // A trailing-dot OAuth host is still intercepted and does not trigger another handoff.
    const dotGoogleUrl = "https://accounts.google.com./o/oauth2/v2/auth?client_id=dot";
    const openedBeforeDot = h.opened.length;
    assert.deepEqual(wc.openHandler!({ url: dotGoogleUrl }), { action: "deny" });
    wc.emit("did-start-navigation", { url: dotGoogleUrl, isMainFrame: true, isSameDocument: false });
    assert.equal(h.mgr.views.get("alpha").state.action, "google-oauth", "a blocked OAuth navigation does not show a loading screen");
    let dotRedirPrevented = false;
    wc.emit("will-redirect", { url: dotGoogleUrl, isMainFrame: true, preventDefault: () => { dotRedirPrevented = true; } });
    assert.equal(dotRedirPrevented, true);
    // An intermediate platform redirect can report loading before hitting the already-handled OAuth URL.
    wc.emit("did-start-navigation", { url: "https://chat.example.com/login", isMainFrame: true, isSameDocument: false });
    assert.equal(h.mgr.views.get("alpha").state.status, "loading");
    wc.emit("will-redirect", { url: dotGoogleUrl, isMainFrame: true, preventDefault() {} });
    await h.settle();
    assert.equal(h.mgr.views.get("alpha").state.action, "google-oauth", "recovery is restored without another browser handoff");
    assert.deepEqual(h.opened.slice(openedBeforeDot), []);
  } finally { h.mgr.disposeAll(); }
});

test("Google OAuth view loads and redirects never bypass a dedicated proxy or mount a Google page", async () => {
  const h = harness();
  const google = "https://accounts.google.com/o/oauth2/v2/auth?state=fixture";
  try {
    await h.mgr.mount({ botId: "protected", url: "https://chat.example.com/" }, lease(19703));
    const wc = h.views[0].webContents as MockContents;
    assert.deepEqual(wc.openHandler!({ url: google }), { action: "deny" });
    let prevented = false;
    wc.emit("will-redirect", { url: google, isMainFrame: true, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(h.mgr.navigate("protected", google), true);
    await h.settle();
    assert.deepEqual(wc.loads, ["https://chat.example.com/"]);
    assert.deepEqual(h.opened, []);
    assert.match(h.mgr.views.get("protected").state.reason, /专用代理/);

    await h.mgr.mount({ botId: "direct", url: google, proxy: null });
    await h.settle();
    assert.deepEqual(h.views[1].webContents.loads, []);
    assert.deepEqual(h.opened, [google]);
    assert.equal(h.mgr.views.get("direct").state.action, "google-oauth");
    assert.doesNotMatch(JSON.stringify(h.mgr.views.get("direct").state), /state=fixture/);
  } finally { h.mgr.disposeAll(); }
});

test("the account login handoff allows one browser launch, blocks protected accounts, and reports launch errors without URL data", async () => {
  const opened: string[] = [];
  const attempt = createGoogleOAuthHandoff({ openExternal: (url: string) => { opened.push(url); } });
  const google = "https://accounts.google.com/o/oauth2/v2/auth?state=one";
  assert.equal(attempt("https://platform.example/", false), undefined);
  assert.equal(await attempt(google, true), "blocked");
  assert.deepEqual(opened, []);
  const pending = attempt(google, false);
  assert.equal(attempt("https://accounts.google.com./signin?state=two", false), pending);
  assert.equal(await pending, "opened");
  assert.deepEqual(opened, [google]);
  const failed = createGoogleOAuthHandoff({ openExternal: () => Promise.reject(new Error(google)) });
  assert.equal(await failed(google, false), "failed");
});

test("isolation: abnormal top-level URLs are blocked on navigate and redirect; <webview> is refused", async () => {
  for (const ok of ["https://a.example/", "http://127.0.0.1:8642/", "about:blank"]) assert.equal(topLevelUrlAllowed(ok), true, ok);
  for (const bad of ["javascript:void(0)", "file:///C:/Windows", "chrome://gpu", "devtools://x", "data:text/html,<b>x</b>", "blob:https://a.example/1", "view-source:https://a.example", "about:config", "https://u:p@a.example/"]) {
    assert.equal(topLevelUrlAllowed(bad), false, bad);
  }
  const h = harness();
  try {
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    const wc = h.views[0].webContents as MockContents;
    const fire = (event: string, url: string, isMainFrame = true) => {
      let prevented = false;
      wc.emit(event, { url, isMainFrame, preventDefault: () => { prevented = true; } }, url, false, isMainFrame);
      return prevented;
    };
    assert.equal(fire("will-navigate", "javascript:alert(1)"), true);
    assert.equal(fire("will-navigate", "file:///etc/passwd"), true);
    assert.equal(fire("will-navigate", "chrome://settings"), true);
    assert.equal(fire("will-navigate", "data:text/html,x"), true);
    assert.equal(fire("will-redirect", "file:///etc/passwd"), true);
    assert.equal(fire("will-navigate", "https://a.example/next"), false);
    assert.equal(fire("will-redirect", "data:text/html,x", false), false, "sub-frame data: is left to the page");
    let webviewPrevented = false;
    wc.emit("will-attach-webview", { preventDefault: () => { webviewPrevented = true; } });
    assert.equal(webviewPrevented, true);
    assert.equal(h.mgr.navigate("alpha", "javascript:alert(1)"), false);
    assert.equal(h.mgr.navigate("alpha", "file:///etc/passwd"), false);
    // A blocked navigation leaves the committed page usable.
    const lastState = h.sent.filter(([t]) => t === "crane-desktop:bot-view-state").at(-1)?.[1];
    assert.equal(lastState?.status, "ready");
  } finally { h.mgr.disposeAll(); }
});

test("isolation: downloads land in a per-Bot folder, never cross Bots, and report visible state", async () => {
  const root = mkdtempSync(join(tmpdir(), "crane-r177-dl-"));
  const h = harness({ downloadsDir: root });
  try {
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    await h.mgr.mount({ botId: "beta", url: "https://b.example/" });
    const sesA = h.sessions.get("persist:crane-bot-alpha")!;
    const wcA = h.mgr.views.get("alpha").view.webContents;
    const wcB = h.mgr.views.get("beta").view.webContents;
    const item = (name: string) => Object.assign(new EventEmitter(), {
      savePath: "",
      cancelled: false,
      getFilename: () => name,
      setSavePath(p: string) { this.savePath = p; },
      getReceivedBytes: () => 5,
      getTotalBytes: () => 10,
      cancel() { this.cancelled = true; },
    });
    const first = item("../../report.pdf");
    sesA.emit("will-download", {}, first, wcA);
    assert.equal(first.savePath, join(root, "alpha", "report.pdf"), "path traversal stripped; per-Bot folder");
    writeFileSync(first.savePath, "x");
    const second = item("report.pdf");
    sesA.emit("will-download", {}, second, wcA);
    assert.equal(second.savePath, join(root, "alpha", "report (1).pdf"), "never overwrites an earlier download");
    // beta's view does not adopt a download started in alpha's WebContents (and vice versa)
    const foreign = item("b.txt");
    h.sessions.get("persist:crane-bot-beta")!.emit("will-download", {}, foreign, wcA);
    assert.equal(foreign.savePath, "");
    const own = item("b.txt");
    h.sessions.get("persist:crane-bot-beta")!.emit("will-download", {}, own, wcB);
    assert.equal(own.savePath, join(root, "beta", "b.txt"));
    first.emit("done", {}, "completed");
    const events = h.sent.filter(([t]) => t === "crane-desktop:bot-view-download").map(([, d]) => d);
    assert.ok(events.some((e) => e.botId === "alpha" && e.state === "progressing" && e.filename === "report.pdf"));
    const done = events.find((e) => e.botId === "alpha" && e.state === "completed");
    assert.ok(done);
    assert.ok(!JSON.stringify(events).includes(root), "the renderer never sees absolute paths");
    assert.equal(h.mgr.downloadPath("alpha", done.id), first.savePath);
    assert.equal(h.mgr.downloadPath("beta", done.id), null, "another Bot cannot reveal alpha's file");
    assert.equal(h.mgr.hibernate("alpha"), false, "an active download keeps the view alive");
    assert.equal(safeDownloadName("..\\..\\x:y?.exe"), "x_y_.exe");
    assert.equal(safeDownloadName(""), "download");
  } finally { h.mgr.disposeAll(); rmSync(root, { recursive: true, force: true }); }

  const noRoot = harness({ downloadsDir: null });
  try {
    await noRoot.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    const dl = Object.assign(new EventEmitter(), { cancelled: false, getFilename: () => "x", setSavePath() { throw new Error("must not be called"); }, cancel() { this.cancelled = true; } });
    noRoot.sessions.get("persist:crane-bot-alpha")!.emit("will-download", {}, dl, noRoot.mgr.views.get("alpha").view.webContents);
    assert.equal(dl.cancelled, true, "no per-Bot folder => download is cancelled, never saved to a shared default");
  } finally { noRoot.mgr.disposeAll(); }
});

test("lifecycle: crash -> error -> remount same partition; LRU recycle and re-entry never leak across Bots; dispose closes all", async () => {
  const h = harness();
  try {
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    await h.settle();
    const first = h.mgr.views.get("alpha").view;
    assert.equal(h.attached[0], first);
    first.webContents.crashed = true;
    first.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    assert.equal(h.attached.length, 0, "a crashed page is detached");
    const crashState = h.sent.filter(([t]) => t === "crane-desktop:bot-view-state").at(-1)?.[1];
    assert.equal(crashState.status, "error");
    assert.equal(h.mgr.reload("alpha"), false, "reload refuses a crashed renderer so the UI remounts");
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    await h.settle();
    const second = h.mgr.views.get("alpha").view;
    assert.notEqual(second, first);
    assert.equal(second.options.webPreferences.partition, "persist:crane-bot-alpha");
    assert.equal(first.webContents.destroyed, true, "crashed WebContents is closed");

    await h.mgr.mount({ botId: "beta", url: "https://b.example/" });
    await h.settle();
    h.mgr.views.get("alpha").lastUsedAt = Date.now() - 120_000;
    h.mgr.sweepWarmViews();
    assert.equal(h.mgr.views.has("alpha"), false, "idle alpha recycled");
    assert.equal(h.mgr.views.get("beta").view.webContents.destroyed, false, "active beta untouched");
    await h.mgr.mount({ botId: "alpha", url: "https://a.example/" });
    await h.settle();
    const third = h.mgr.views.get("alpha").view;
    assert.equal(third.options.webPreferences.partition, "persist:crane-bot-alpha", "re-entry after recycle uses alpha's partition again");
    assert.equal(h.attached.length, 1);
    assert.equal(h.attached[0], third, "only the active Bot is attached");
    const partitions = new Set(h.views.map((v) => v.options.webPreferences.partition));
    assert.deepEqual([...partitions].sort(), ["persist:crane-bot-alpha", "persist:crane-bot-beta"]);

    h.mgr.windowClosed();
    assert.equal(h.mgr.activeBotId, null);
    h.mgr.disposeAll();
    for (const v of h.views) assert.equal(v.webContents.destroyed, true);
    assert.equal(h.mgr.views.size, 0);
    assert.equal((await h.mgr.mount({ botId: "alpha", url: "https://a.example/" })).ok, false, "no mounts after dispose");
  } finally { h.mgr.disposeAll(); }
  assert.ok(existsSync(new URL("../desktop/electron/bot-views.mjs", import.meta.url)));
});
