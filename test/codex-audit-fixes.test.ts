import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { DeviceStore } from "../src/auth.ts";
import { BotDelivery } from "../src/bot-delivery.ts";
import { BotRegistry } from "../src/bots.ts";
import { fakeModel, readSSE, tempHome } from "./helpers.ts";
// @ts-expect-error bot-views.mjs is plain JS
import { alignBoundsToDisplay, decidePopup, isGoogleOAuthUrl, WebContentsViewManager } from "../desktop/electron/bot-views.mjs";

test("native Bot page reports main-frame loading, failure and recovery without exposing URLs", async () => {
  let finishLoad!: () => void;
  let rejectLoad!: (error: Error) => void;
  let viewId = 10;
  let canGoBack = false;
  const messages: Array<Record<string, unknown>> = [];
  class Contents extends EventEmitter {
    id = viewId++;
    getUserAgent() { return "Crane"; }
    setUserAgent() {}
    loadURL() { return new Promise<void>((resolve, reject) => { finishLoad = resolve; rejectLoad = reject; }); }
    isCrashed() { return false; }
    close() { this.emit("destroyed"); }
    navigationHistory = {
      canGoBack: () => canGoBack, canGoForward: () => false,
      goBack: () => { canGoBack = false; this.emit("did-navigate-in-page", {}, "https://example.test/", true); },
    };
  }
  class View {
    webContents = new Contents();
    setBounds() {}
  }
  const attached: View[] = [];
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (_topic: string, data: Record<string, unknown>) => messages.push(data),
      getZoomFactor: () => 1.25,
    },
    contentView: {
      children: attached,
      addChildView: (view: View) => attached.push(view),
      removeChildView: (view: View) => { const index = attached.indexOf(view); if (index >= 0) attached.splice(index, 1); },
    },
  };
  const views = new WebContentsViewManager(() => win, {
    WebContentsView: View,
    session: { fromPartition: () => hardenedSession() },
  });
  try {
    const botId = "page";
    const params = { botId, url: "https://example.test/?private=hello", bounds: { x: 2.5, y: 24.1, width: 20.4, height: 30.2 } };
    assert.deepEqual(alignBoundsToDisplay(win, params.bounds), { x: 3, y: 30, width: 26, height: 38 });
    const mounted = await views.mount(params);
    assert.equal(mounted.state.status, "loading");
    assert.equal(attached.length, 0);
    const wc = views.views.get(botId).view.webContents;
    wc.emit("did-fail-load", {}, -7, "detail", params.url, false);
    assert.equal(messages.at(-1)?.status, "loading", "subframe failures leave main page state alone");
    finishLoad();
    await Promise.resolve();
    assert.equal(attached.length, 1);
    assert.equal(messages.at(-1)?.status, "ready");
    canGoBack = true;
    wc.emit("did-navigate-in-page", {}, params.url, true);
    assert.equal(messages.at(-1)?.canGoBack, true);
    assert.equal(views.history("other", "back"), false);
    assert.equal(views.history(botId, "back"), true);
    assert.equal(messages.at(-1)?.canGoBack, false);
    assert.equal(views.setBounds(params.bounds, "other"), false);
    wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    assert.equal(messages.at(-1)?.status, "loading");
    wc.emit("will-prevent-unload");
    assert.equal(messages.at(-1)?.status, "ready", "reload cancellation leaves the running page accessible");
    wc.emit("did-fail-load", {}, -7, "detail", params.url, true);
    assert.equal(attached.length, 0);
    assert.equal(messages.at(-1)?.status, "error");
    assert.doesNotMatch(JSON.stringify(messages), /example\.test|private=hello/);
    const retried = await views.mount(params);
    assert.equal(retried.state.status, "loading");
    finishLoad();
    await Promise.resolve();
    assert.equal(messages.at(-1)?.status, "ready");
    assert.equal(attached.length, 1);

    let resolveOlder!: (value: { url: string; partition: string; accountId?: string }) => void;
    const older = views.mount({ botId: "older" }, undefined, () => new Promise((resolve) => { resolveOlder = resolve; }));
    await views.mount({ botId: "current" }, undefined, async () => ({ url: params.url, partition: "persist:crane-bot-account-new", accountId: "new" }));
    resolveOlder({ url: params.url, partition: "persist:crane-bot-account-old", accountId: "old" });
    assert.equal((await older).stale, true);
    assert.equal(views.views.has("older"), false);
    assert.equal(views.views.get("current").partition, "persist:crane-bot-account-new");
    rejectLoad(Object.assign(new Error(params.url), { code: "ERR_ABORTED" }));
    await Promise.resolve();
    assert.equal(messages.at(-1)?.status, "error", "a first navigation with no committed page must leave the loading state");
    assert.doesNotMatch(JSON.stringify(messages), /example\.test|private=hello/);
  } finally { views.disposeAll(); }
});

function hardenedSession() {
  return { async setProxy() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
}

async function bootApp(crane: Crane) {
  const devices = new DeviceStore(crane.home);
  const { token } = devices.create("test-device");
  const { server, port } = await startServer(crane, { port: 0, devices, recover: false, automations: false, channels: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  return { baseUrl, token, close };
}

test("P0 Hermes explicit sessionId stays pinned on chat, history, and receipt even when account.sessionId points elsewhere", async (t) => {
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const hermesReceived: Array<{ url: string; sessionKey: string | string[] | undefined; body: any }> = [];
  const sessions = new Map<string, Array<{ id: string; role: string; content: string; created_at: number }>>([
    ["sess-A", [{ id: "mA1", role: "user", content: "old in A", created_at: 100 }, { id: "mA2", role: "assistant", content: "old reply A", created_at: 101 }]],
    ["sess-B", [{ id: "mB1", role: "user", content: "old in B", created_at: 200 }, { id: "mB2", role: "assistant", content: "old reply B", created_at: 201 }]],
  ]);

  const gateway = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (u.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "hermes-1" }] }));
    }
    const msgMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(u.pathname);
    if (msgMatch && req.method === "GET") {
      const sid = decodeURIComponent(msgMatch[1]);
      if (!sessions.has(sid)) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "session not found" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ messages: sessions.get(sid) }));
    }
    const streamMatch = /^\/api\/sessions\/([^/]+)\/chat\/stream$/.exec(u.pathname);
    if (streamMatch && req.method === "POST") {
      const sid = decodeURIComponent(streamMatch[1]);
      hermesReceived.push({ url: u.pathname, sessionKey: req.headers["x-hermes-session-key"], body });
      if (!sessions.has(sid)) {
        res.writeHead(404);
        return res.end(JSON.stringify({ error: "missing target session" }));
      }
      const list = sessions.get(sid)!;
      list.push({ id: `u-${list.length}`, role: "user", content: body.message, created_at: Date.now() });
      const reply = `Reply from ${sid}: ${body.message}`;
      list.push({ id: `a-${list.length}`, role: "assistant", content: reply, created_at: Date.now() + 1 });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "assistant.completed", run_id: `run-${sid}`, content: reply })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
  const gwAddr = gateway.address() as any;

  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const app = await bootApp(crane);
  t.after(async () => {
    await app.close();
    await new Promise<void>((r) => gateway.close(() => r()));
    await crane.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const bot = crane.bots.create({ presetId: "hermes", name: "Hermes Test" });
  await crane.hermesBots.configure(bot.id, { baseUrl: `http://127.0.0.1:${gwAddr.port}` });
  // Account currently selects sess-B!
  await crane.hermesBots.action(bot.id, { action: "session", id: "sess-B" });
  assert.equal(crane.hermesBots.configuration(bot.id)?.sessionId, "sess-B");

  // Explicitly target sess-A while active account session is sess-B
  const res = await fetch(`${app.baseUrl}/api/bots/${bot.id}/chat`, {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "Pin this to A", requestId: "req-pin-a", sessionId: "sess-A" }),
  });
  assert.equal(res.status, 200);
  const events = await readSSE(res);
  const accepted = events.find((e) => e.type === "accepted");
  const done = events.find((e) => e.type === "done");
  assert.equal(accepted?.sessionId, "sess-A");
  assert.match(done?.text ?? "", /Reply from sess-A/);

  // Gateway & history must show message strictly on sess-A, never sess-B
  assert.equal(hermesReceived.length, 1);
  assert.equal(hermesReceived[0].url, "/api/sessions/sess-A/chat/stream");
  assert.equal(sessions.get("sess-B")?.length, 2, "sess-B must remain untouched");

  const histA = await (await fetch(`${app.baseUrl}/api/bots/${bot.id}/messages?sessionId=sess-A`, {
    headers: { authorization: `Bearer ${app.token}` },
  })).json() as any;
  assert.equal(histA.sessionId, "sess-A");
  assert.ok(histA.messages.some((m: any) => m.text.includes("Reply from sess-A")));

  // Missing target session returns failed_not_accepted instead of writing to active sess-B
  const missRes = await fetch(`${app.baseUrl}/api/bots/${bot.id}/chat`, {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "Missing session check", requestId: "req-missing-s", sessionId: "sess-NOPE" }),
  });
  const missEvents = await readSSE(missRes);
  const errEvt = missEvents.find((e) => e.type === "error");
  assert.equal(errEvt?.deliveryStatus, "failed_not_accepted");
  assert.equal(sessions.get("sess-B")?.length, 2);
});

test("P1 Reconcile refuses to claim older identical '继续' reply and claims only post-baseline reply", async (t) => {
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const historyRows: Array<{ id: string; role: string; content: string; created_at: number }> = [
    { id: "old-u1", role: "user", content: "继续", created_at: 10 },
    { id: "old-a1", role: "assistant", content: "旧答案第一版", created_at: 11 },
  ];

  const gw = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (u.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [] }));
    }
    if (u.pathname === "/api/sessions/s1/messages") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ messages: historyRows }));
    }
    if (u.pathname === "/api/sessions/s1/chat/stream") {
      // Simulate server accepting request, emitting no [DONE], and abruptly ending stream before new assistant row is written!
      historyRows.push({ id: "new-u2", role: "user", content: "继续", created_at: 20 });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "assistant.delta", delta: "半截" })}\n\n`);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", () => r()));
  const gwPort = (gw.address() as any).port;

  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const app = await bootApp(crane);
  t.after(async () => {
    await app.close();
    await new Promise<void>((r) => gw.close(() => r()));
    await crane.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const bot = crane.bots.create({ presetId: "hermes", name: "Hermes Rec" });
  await crane.hermesBots.configure(bot.id, { baseUrl: `http://127.0.0.1:${gwPort}` });
  await crane.hermesBots.action(bot.id, { action: "session", id: "s1" });

  const chatRes = await fetch(`${app.baseUrl}/api/bots/${bot.id}/chat`, {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "继续", requestId: "req-cont-2", sessionId: "s1" }),
  });
  await readSSE(chatRes);

  // Reconcile while only old-a1 exists: MUST stay uncertain, MUST NOT claim "旧答案第一版"!
  const rec1 = await (await fetch(`${app.baseUrl}/api/bots/${bot.id}/deliveries/req-cont-2/reconcile`, {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: "{}",
  })).json() as any;
  assert.equal(rec1.record.status, "uncertain");
  assert.notEqual(rec1.record.text, "旧答案第一版");

  // Once the real new answer arrives after baseline, reconcile claims "新答案第二版"
  historyRows.push({ id: "new-a2", role: "assistant", content: "新答案第二版", created_at: 21 });
  const rec2 = await (await fetch(`${app.baseUrl}/api/bots/${bot.id}/deliveries/req-cont-2/reconcile`, {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: "{}",
  })).json() as any;
  assert.equal(rec2.record.status, "done");
  assert.equal(rec2.record.text, "新答案第二版");
});

test("P1 Native HTTP Bot receiving HTTP 200 corrupt response never fails over to second provider pool", async (t) => {
  let primaryCalls = 0;
  const corruptEndpoint = createServer((_req, res) => {
    primaryCalls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{not valid json!!!");
  });
  await new Promise<void>((r) => corruptEndpoint.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => corruptEndpoint.close(() => r())));
  const corruptPort = (corruptEndpoint.address() as any).port;

  let backupCalls = 0;
  const proxyInterceptor = createServer((_req, res) => {
    backupCalls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "duplicate" } }] }));
  });
  await new Promise<void>((r) => proxyInterceptor.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => proxyInterceptor.close(() => r())));
  const interceptPort = (proxyInterceptor.address() as any).port;

  const dirs = tempHome([{
    id: "coder",
    name: "Coder",
    persona: "Coder",
    runtime: "chat",
    accounts: [{ id: "backup", provider: "openai", baseUrl: `http://127.0.0.1:${interceptPort}`, apiKey: "k", model: "gpt-test" }],
  }]);
  t.after(() => rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  t.after(() => crane.close());
  crane.changePool((v) => {
    v.add({ name: "Pool", protocol: "openai", baseUrl: `http://127.0.0.1:${interceptPort}`, key: "sk-test-backup-key", defaultModel: "m1", models: ["m1"] });
  });
  const bot = crane.bots.create({ name: "NativeCorrupt", transport: "native", url: `http://127.0.0.1:${corruptPort}` });
  const app = await bootApp(crane);
  t.after(() => app.close());

  const res = await fetch(`${app.baseUrl}/api/bots/${bot.id}/chat`, {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "Single send check", requestId: "req-no-dup" }),
  });
  const events = await readSSE(res);
  const errEvt = events.find((e) => e.type === "error");
  assert.equal(primaryCalls, 1, "primary native endpoint should receive the request once");
  assert.equal(backupCalls, 0, "backup pool MUST NOT receive a second request after primary returned 200");
  assert.equal(errEvt?.deliveryStatus, "uncertain");
});

test("P1 BotDelivery repairs crash-truncated tail before appending so new post-restart records survive next restart", () => {
  const home = mkdtempSync(join(tmpdir(), "crane-bd-repair-"));
  try {
    const bd1 = new BotDelivery(home);
    const s1 = bd1.start("bot1", "r1", { text: "one" }, { prompt: "one" });
    assert.ok(s1.created);
    if (s1.created) s1.update("done", "ok1");

    // Append truncated tail WITHOUT trailing newline
    appendFileSync(join(home, "bot-delivery.jsonl"), '{"botId":"bot1","requestId":"broken-tail', "utf8");

    // Reboot 1: repair tail boundary, then write brand-new record r2
    const bd2 = new BotDelivery(home);
    assert.equal(bd2.get("bot1", "r1")?.status, "done");
    const rawAfterRepair = readFileSync(join(home, "bot-delivery.jsonl"), "utf8");
    assert.ok(rawAfterRepair.endsWith("\n"), "repaired JSONL must end with newline before accepting writes");
    assert.ok(!rawAfterRepair.includes("broken-tail"), "corrupt fragment must be stripped on repair");

    const s2 = bd2.start("bot1", "r2", { text: "two" }, { prompt: "two" });
    assert.ok(s2.created);
    if (s2.created) s2.update("done", "survived");

    // Reboot 2: r2 MUST still be present!
    const bd3 = new BotDelivery(home);
    assert.equal(bd3.get("bot1", "r2")?.text, "survived");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("P1 Electron WebContentsViewManager guards rapid A->B->A switches and overlay open->close capturePage races", async () => {
  const attached: any[] = [];
  const fakeWin = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    contentView: {
      get children() { return attached; },
      addChildView(v: any) { if (!attached.includes(v)) attached.push(v); },
      removeChildView(v: any) { const i = attached.indexOf(v); if (i >= 0) attached.splice(i, 1); },
    },
  };

  let releaseProxyA!: () => void;
  let releaseProxyB!: () => void;
  const proxyA = new Promise<void>((r) => { releaseProxyA = r; });
  const proxyB = new Promise<void>((r) => { releaseProxyB = r; });
  let releaseCapture!: () => void;
  let captureWait = new Promise<void>((r) => { releaseCapture = r; });

  class MockView {
    static nextId = 1;
    opts: any;
    webContents: any;
    constructor(opts: any) {
      this.opts = opts;
      const id = MockView.nextId++;
      this.webContents = {
        id,
        getUserAgent: () => "Crane/1.0 Electron/45",
        setUserAgent: () => {},
        loadURL: async () => {},
        capturePage: async () => {
          await captureWait;
          return { toDataURL: () => "data:image/png;base64,abc" };
        },
        close: () => {},
      };
    }
    setBounds() {}
  }

  const fakeSession = {
    fromPartition: (name: string) => ({
      ...hardenedSession(),
      setProxy: async () => {
        if (name.includes("bot-a")) await proxyA;
        if (name.includes("bot-b")) await proxyB;
      },
      webRequest: { onBeforeSendHeaders: () => {} },
    }),
  };

  const mgr = new WebContentsViewManager(() => fakeWin, { session: fakeSession, WebContentsView: MockView });
  try {
    // 1. Mount A (slow proxyA), immediately switch to B (faster proxyB)
    const pMountA = mgr.mount({ botId: "bot-a", url: "https://a.example", proxy: { proxyServerUri: "http://127.0.0.1:1" } });
    const pMountB = mgr.mount({ botId: "bot-b", url: "https://b.example", proxy: { proxyServerUri: "http://127.0.0.1:2" } });
    releaseProxyB();
    const resB = await pMountB;
    assert.equal(resB.ok, true);
    assert.equal(mgr.activeBotId, "bot-b");
    assert.equal(attached.length, 1);

    // Late proxyA resolves -> MUST NOT overwrite active bot-b!
    releaseProxyA();
    const resA = await pMountA;
    assert.equal(resA.stale, true);
    assert.equal(mgr.activeBotId, "bot-b");
    assert.equal(attached[0], mgr.views.get("bot-b").view);

    // 2. Open overlay (starts capturePage) and close overlay before capturePage settles
    const pOpen = mgr.setOverlayCount(1);
    const pClose = mgr.setOverlayCount(0);
    await pClose;
    releaseCapture();
    const openRes = await pOpen;
    assert.equal(openRes.stale, true);
    assert.equal(attached.length, 1, "active view must remain mounted after overlay closed before capturePage settled");

    captureWait = new Promise<void>((r) => { releaseCapture = r; });
    const pFirstOverlay = mgr.setOverlayCount(1);
    const pNestedOverlay = mgr.setOverlayCount(2);
    assert.equal(attached.length, 0, "opening a modal detaches the native view during capture");
    releaseCapture();
    assert.equal((await pFirstOverlay).snapshotDataUrl, "data:image/png;base64,abc");
    assert.equal((await pNestedOverlay).snapshotDataUrl, "data:image/png;base64,abc");
    await mgr.setOverlayCount(1);
    assert.equal(attached.length, 0);
    await mgr.setOverlayCount(0);
    assert.equal(attached.length, 1);

    let releaseAcquire!: () => void;
    const acquireWait = new Promise<void>((resolve) => { releaseAcquire = resolve; });
    const pAcquire = mgr.mount({ botId: "bot-a", url: "https://a.example" }, async () => {
      await acquireWait;
      return { proxy: { proxyServerUri: "http://127.0.0.1:1" } };
    });
    mgr.hideAll();
    releaseAcquire();
    assert.equal((await pAcquire).stale, true, "leaving Bot mode must also supersede in-flight proxy acquisition");
    assert.equal(mgr.activeBotId, null);
    assert.equal(attached.length, 0);

    await mgr.mount({ botId: "bot-b", url: "https://b.example" });
    const originalView = attached[0];
    await mgr.mount({ botId: "bot-b", url: "https://b.example", partition: "persist:crane-bot-account-new-bot-b", accountId: "new-bot-b" });
    assert.equal(attached.length, 1);
    assert.notEqual(attached[0], originalView);
    assert.equal(attached[0].opts.webPreferences.partition, "persist:crane-bot-account-new-bot-b");
  } finally {
    mgr.disposeAll();
  }
});

test("P1 Desktop account login and its popup authenticate only to the assigned proxy and release credentials on close", () => {
  const mgr = new WebContentsViewManager(() => null);
  const login = Object.assign(new EventEmitter(), { id: 101 });
  const popup = Object.assign(new EventEmitter(), { id: 102 });
  const answered: Array<[string, string]> = [];
  const event = { preventDefault() {} };
  const callback = (user: string, password: string) => answered.push([user, password]);
  let releases = 0;
  try {
    mgr.setWebContentsProxy(login, { listenPort: 19512, bridgeUser: "test-user", bridgeSecret: "fake-password" }, () => ++releases);
    mgr.inheritWebContentsProxy(login, popup);
    assert.equal(mgr.handleAppLogin(event, popup, { isProxy: true, port: 19513 }, callback), false);
    assert.equal(mgr.handleAppLogin(event, login, { isProxy: true, port: 19512 }, callback), true);
    assert.equal(mgr.handleAppLogin(event, popup, { isProxy: true, port: 19512 }, callback), true);
    assert.deepEqual(answered, [["test-user", "fake-password"], ["test-user", "fake-password"]]);
    login.emit("destroyed");
    assert.equal(releases, 0);
    popup.emit("destroyed");
    popup.emit("destroyed");
    assert.equal(mgr.proxyCredsByWcId.size, 0);
    assert.equal(releases, 1);
  } finally { mgr.disposeAll(); }

  const main = readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
  const loginHandler = main.slice(main.indexOf('ipcMain.handle("crane-desktop:bot-account-login"'), main.indexOf("// Desktop-native PTY"));
  assert.match(loginHandler, /setWebContentsProxy\(loginWin\.webContents, acquired, release\)/);
  assert.match(loginHandler, /inheritWebContentsProxy\(contents, childWin\.webContents\)/);
  assert.match(loginHandler, /guardLoginContents\(loginWin\.webContents, loginWin\)/);
  assert.match(loginHandler, /configurePartitionProxy\(ses, partition, acquired, current, proxyConfigured \? undefined : target\.network\)/);
  // The renderer only names the account: partition / URL / network come from Core's login-session.
  assert.match(loginHandler, /fetchAccountLoginSession\(accountId\)/);
  assert.doesNotMatch(loginHandler, /request\??\.partition|\{ accountId, url, partition/);
});

test("desktop Bot views pair warm, stale, failed, replaced and destroyed proxy acquisitions", async () => {
  let nextId = 100;
  const released: string[] = [];
  const loads: number[] = [];
  let failProxy = false;
  let isLoading = false;
  let deferUnload = false;
  class FakeContents extends EventEmitter {
    id = nextId++;
    crashed = false;
    openWindow?: (request: { url: string }) => unknown;
    setUserAgent() {}
    getUserAgent() { return "Crane"; }
    isLoading() { return isLoading; }
    isCrashed() { return this.crashed; }
    setWindowOpenHandler(handler: FakeContents["openWindow"]) { this.openWindow = handler; }
    getURL() { return "https://a.example/"; }
    async loadURL() {
      loads.push(mgr.proxyCredsByWcId.get(this.id)?.port ?? 0);
    }
    close(options?: { waitForBeforeUnload: boolean }) {
      if (!options?.waitForBeforeUnload || !deferUnload) this.emit("destroyed");
    }
  }
  class FakeView {
    webContents = new FakeContents();
    setBounds() {}
  }
  const children: FakeView[] = [];
  const fakeWin = {
    isDestroyed: () => false,
    contentView: {
      children,
      addChildView: (view: FakeView) => children.push(view),
      removeChildView: (view: FakeView) => {
        const idx = children.indexOf(view);
        if (idx !== -1) children.splice(idx, 1);
      },
    },
  };
  let currentWin: typeof fakeWin | undefined = fakeWin;
  const setConfigs: unknown[] = [];
  const mgr = new WebContentsViewManager(() => currentWin, {
    WebContentsView: FakeView,
    session: {
      fromPartition: () => ({
        ...hardenedSession(),
        async setProxy(config: unknown) {
          if (failProxy) throw new Error("test proxy error");
          setConfigs.push(config);
        },
      }),
    },
  });
  const opts = { botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-a", accountId: "a" };
  const lease = (stamp: string, port = 19512) => ({
    proxy: { id: `bridge-${port}`, listenPort: port, proxyServerUri: `http://127.0.0.1:${port}`, bridgeUser: "fixture", bridgeSecret: "fake" },
    release: () => released.push(stamp),
  });
  try {
    await mgr.mount(opts, async () => lease("original"));
    const attached = children[0];
    assert.deepEqual(loads, [19512], "navigation receives proxy credentials immediately");

    mgr.hideAll();
    await mgr.mount(opts, async () => lease("warm"));
    assert.equal(children[0], attached);
    assert.equal(setConfigs.length, 1, "warm reattach does not reconfigure the same partition");
    assert.deepEqual(released.slice(), ["warm"]);

    let allowStale!: () => void;
    const waiting = new Promise<void>((resolve) => { allowStale = resolve; });
    const stale = mgr.mount(opts, async () => { await waiting; return lease("stale"); });
    mgr.hideAll();
    allowStale();
    assert.equal((await stale).stale, true);
    assert.deepEqual(released.slice(), ["warm", "stale"]);

    failProxy = true;
    const failedMount = await mgr.mount(opts, async () => lease("failed", 19513));
    assert.equal(failedMount.blocked, true, "setProxy rejection blocks the load (fail-closed)");
    failProxy = false;
    assert.deepEqual(released.slice(), ["warm", "stale", "failed"]);
    assert.equal(mgr.activeBotId, null, "a failed mount must not exempt its hidden view from recycling");

    const popup = new FakeContents();
    attached.webContents.emit("did-create-window", { webContents: popup });
    assert.equal((await mgr.mount(opts, async () => lease("blocked", 19513))).blocked, true);
    assert.deepEqual(released.slice(), ["warm", "stale", "failed", "blocked"]);
    popup.close();

    await mgr.mount(opts, async () => lease("rotated", 19513));
    assert.deepEqual(released.slice(), ["warm", "stale", "failed", "blocked", "original"]);
    mgr.hideAll();
    mgr.views.get("a").lastUsedAt = Date.now() - 100_000;
    isLoading = true;
    mgr.sweepWarmViews();
    assert.equal(mgr.views.get("a").view, attached, "loading views are exempt from timed hibernation");
    isLoading = false;
    deferUnload = true;
    mgr.sweepWarmViews();
    assert.equal(mgr.views.get("a").view, attached, "the view and its proxy lease remain owned while close is pending");
    assert.equal(released.length, 5);
    const remount = mgr.mount(opts, async () => lease("veto-remount", 19513));
    await Promise.resolve();
    attached.webContents.emit("will-prevent-unload");
    assert.equal((await remount).ok, true);
    assert.equal(children[0], attached, "a beforeunload veto preserves the warm view");
    assert.equal(released.at(-1), "veto-remount");

    mgr.hideAll();
    mgr.views.get("a").lastUsedAt = Date.now() - 100_000;
    mgr.sweepWarmViews();
    const reopened = mgr.mount(opts, async () => lease("reopened", 19513));
    await Promise.resolve();
    attached.webContents.emit("destroyed");
    assert.equal((await reopened).ok, true, "old view destruction must not invalidate the pending remount");
    assert.notEqual(children[0], attached);
    assert.equal(released.at(-1), "rotated");
    attached.webContents.emit("destroyed");
    assert.equal(released.length, 7, "destroyed is idempotent after hibernation");

    const crashed = children[0];
    crashed.webContents.crashed = true;
    assert.equal((await mgr.mount(opts, async () => lease("recovered", 19513))).ok, true);
    assert.notEqual(children[0], crashed, "a crashed warm view is restarted with the same partition");
    assert.equal(released.at(-1), "reopened");

    const warm = mgr.views.get("a");
    currentWin = undefined;
    children.length = 0;
    mgr.windowClosed();
    assert.equal(mgr.activeBotId, null, "closing the owner makes its active page eligible for hibernation");
    assert.equal(warm.mounted, false);
    currentWin = { ...fakeWin };
    await mgr.mount(opts);
    assert.equal(children[0], warm.view);
    const googlePopup = children[0].webContents.openWindow?.({ url: "https://accounts.google.com/" }) as { action: string };
    assert.equal(googlePopup.action, "deny", "Google OAuth never opens a Crane child window");
    const loginPopup = children[0].webContents.openWindow?.({ url: "https://login.microsoftonline.com/" }) as {
      action: string; overrideBrowserWindowOptions: { webPreferences: { partition: string; sandbox: boolean } };
    };
    assert.equal(loginPopup.action, "allow", "Non-Google OAuth providers open a sign-in child window in the Bot's own partition");
    assert.equal(loginPopup.overrideBrowserWindowOptions.webPreferences.partition, "persist:crane-bot-account-a");
    assert.equal(loginPopup.overrideBrowserWindowOptions.webPreferences.sandbox, true);
    const mainMjs = readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
    const loginIdx = mainMjs.indexOf('"crane-desktop:bot-account-login"');
    const bwIdx = mainMjs.indexOf("new BrowserWindow(", loginIdx);
    const googleIdx = mainMjs.indexOf("handoffGoogle(url, proxyConfigured)", loginIdx);
    assert.ok(googleIdx > loginIdx && googleIdx < bwIdx, "bot-account-login redirects Google OAuth before creating BrowserWindow");
    assert.match(mainMjs.slice(bwIdx, bwIdx + 4000), /isGoogleOAuthUrl\(targetUrl\)/, "guardLoginContents intercepts Google OAuth navigation/redirect");
    const sameSite = children[0].webContents.openWindow?.({ url: "https://a.example/share" }) as {
      action: string; overrideBrowserWindowOptions: { parent: typeof fakeWin; webPreferences: { partition: string } };
    };
    assert.equal(sameSite.action, "allow");
    assert.equal(sameSite.overrideBrowserWindowOptions.parent, currentWin);
    assert.equal(sameSite.overrideBrowserWindowOptions.webPreferences.partition, "persist:crane-bot-account-a");

    deferUnload = false;
    mgr.hideAll();
    mgr.views.get("a").lastUsedAt = Date.now() - 100_000;
    mgr.sweepWarmViews();
    assert.equal(mgr.views.has("a"), false);
    assert.equal(released.at(-1), "recovered");
  } finally { mgr.disposeAll(); }
});

test("P1 Electron quit actions hand shutdown to the before-quit event", () => {
  const main = readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
  const trayQuit = main.split("\n").find((line) => line.includes('label: `退出 ${displayName}`')) ?? "";
  const ipcQuit = main.match(/ipcMain\.handle\("crane-desktop:quit-app", \(\) => \{([\s\S]+?)\n\}\);/)?.[1] ?? "";
  for (const entry of [trayQuit, ipcQuit]) {
    assert.match(entry, /app\.quit\(\)/);
    assert.doesNotMatch(entry, /quitting\s*=\s*true/);
  }
  assert.match(main, /app\.on\("before-quit",[^]+?quitting = true;[^]+?stopCore\(\)\.finally\(/);
});

test("P1 Worktree checkpoints survive git gc --prune=now and restoreCheckpoint creates undoCheckpoint", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "crane-wt-gc-"));
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@crane.local"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  writeFileSync(join(repo, "app.txt"), "v1\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });

  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "Coder", runtime: "chat", workspace: repo, accounts: [{ id: "a", use: "*" }] }]);
  const crane = new Crane({ home, rolesDir: dirs.rolesDir, userHome: home });
  t.after(async () => {
    await crane.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  writeFileSync(join(repo, "app.txt"), "v2-checkpoint\n");
  const cp = await crane.worktrees.captureTurnCheckpoint("coder/s1", repo, { label: "v2" });
  assert.ok(cp);

  // Advance file and add a new untracked file before aggressive Git GC
  writeFileSync(join(repo, "app.txt"), "v3-latest\n");
  writeFileSync(join(repo, "newer.txt"), "created later\n");
  execFileSync("git", ["gc", "--prune=now"], { cwd: repo });

  // Diff & Restore MUST still succeed after git gc --prune=now!
  const diff = await crane.worktrees.checkpointDiff("coder/s1", cp!.id, repo);
  assert.match(diff.patch, /v2-checkpoint/);

  const restored = await crane.worktrees.restoreCheckpoint("coder/s1", cp!.id, repo, diff.currentTreeSha);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8").replace(/\r\n/g, "\n"), "v2-checkpoint\n");
  assert.equal(existsSync(join(repo, "newer.txt")), false);
  assert.ok(restored.undoCheckpoint, "restoreCheckpoint must capture a pre-restore safety undoCheckpoint");

  // Undo restores v3-latest & newer.txt!
  await crane.worktrees.restoreCheckpoint("coder/s1", restored.undoCheckpoint!.id, repo);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8").replace(/\r\n/g, "\n"), "v3-latest\n");
  assert.equal(readFileSync(join(repo, "newer.txt"), "utf8").replace(/\r\n/g, "\n"), "created later\n");
});

test("Stage 3: Persisted Code queue survives restart as paused, deleted roleCardId tolerated on inheritance, Room @Grok Bot + mentionIds", async (t) => {
  const dirs = tempHome([
    { id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
  ]);
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  t.after(() => releaseFirst());
  const model = await fakeModel([{ waitFor: firstGate }, { text: "ok after card removed" }]);
  writeFileSync(join(dirs.rolesDir, "coder.json"), JSON.stringify({
    id: "coder",
    name: "Coder",
    persona: "Coder",
    runtime: "chat",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, apiKey: "k", model: "m1" }],
  }));

  const c1 = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const c2Ref: { cur?: Crane } = {};
  t.after(async () => {
    releaseFirst();
    await c1.close();
    if (c2Ref.cur) await c2Ref.cur.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const sess = c1.createSession("coder");
  const card = c1.roleCards.save({ name: "TempCard", prompt: "Act special", tools: [] });
  // Start busy turn with TempCard, enqueue follow-up, then close Crane cleanly (preserving persisted intent)
  const firstTurn = c1.startTurn("coder", sess.id, { text: "first" }, { roleCardId: card.id });
  firstTurn.promise.catch(() => {});
  const q = c1.enqueueMessage("coder", sess.id, "follow-up saved", { steer: false });
  assert.ok("queued" in q && q.queued);
  assert.ok(existsSync(join(dirs.home, "thread-intents.json")));
  await c1.close();
  releaseFirst();

  // Delete TempCard while Crane is offline, then restart Crane
  c1.roleCards.remove(card.id);
  const c2 = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  c2Ref.cur = c2;
  const restoredQueue = c2.getQueue("coder", sess.id);
  assert.equal(restoredQueue.length, 1);
  assert.equal(restoredQueue[0].text, "follow-up saved");
  assert.equal(restoredQueue[0].status, "paused");

  // Retrying queued item with inherited deleted roleCardId must NOT throw 404!
  const retryRes = c2.retryQueued("coder", sess.id, restoredQueue[0].id);
  assert.equal(retryRes.started, true);
  await c2.settle("coder", sess.id);

  // Explicit missing roleCardId MUST still throw 404
  assert.throws(() => c2.startTurn("coder", sess.id, { text: "bad card" }, { roleCardId: "nonexistent-card" }), (err: any) => err?.status === 404);

  // Room @Grok Bot with spaces & mentionIds
  const grokBot = c2.bots.create({ id: "grok-space", presetId: "grok", name: "Grok Bot", transport: "native" });
  const room = c2.rooms.create(["coder", grokBot.id], "Space Room");
  assert.deepEqual(c2.rooms.mentions(room, "Hey @Grok Bot check this"), [grokBot.id]);
  assert.deepEqual(c2.rooms.mentions(room, "plain", [grokBot.id]), [grokBot.id]);
});

test("Stage 5 & 6: Room 1000-entry pagination + BotRegistry exact legacy URL migration without overwriting custom URLs", async (t) => {
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const home = dirs.home;
  writeFileSync(join(home, "bots.json"), JSON.stringify({
    version: 1,
    bots: [
      { id: "h-legacy", kind: "platform", presetId: "hark", name: "Hark", url: "https://hark.ai", transport: "webview", partition: "p1", createdAt: 1, updatedAt: 1 },
      { id: "h-custom", kind: "platform", presetId: "hark", name: "MyHark", url: "https://custom.hark.local:8443", transport: "webview", partition: "p2", createdAt: 1, updatedAt: 1 },
      { id: "c-legacy", kind: "platform", presetId: "cue", name: "Cue", url: "https://cue.chat", transport: "webview", partition: "p3", createdAt: 1, updatedAt: 1 },
      { id: "he-legacy", kind: "platform", presetId: "hermes", name: "Hermes", url: "http://127.0.0.1:8787", transport: "native", partition: "p4", createdAt: 1, updatedAt: 1 },
    ],
  }));
  const reg = new BotRegistry(home, { userHome: home });
  assert.equal(reg.get("h-legacy")?.url, "https://app.hark.com");
  assert.equal(reg.get("h-custom")?.url, "https://custom.hark.local:8443", "manual custom URL must never be overwritten");
  assert.equal(reg.get("c-legacy")?.url, "https://cue.im");
  assert.equal(reg.get("he-legacy")?.url, "http://127.0.0.1:8642");

  const crane = new Crane({ home, rolesDir: dirs.rolesDir, userHome: home });
  t.after(async () => {
    await crane.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const room = crane.rooms.create(["coder", "he-legacy"], "Long Room");
  const lines = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ id: i + 1, ts: 1000 + i, from: "user", text: `Line ${i + 1}` })).join("\n") + "\n";
  writeFileSync(join(home, "rooms", `${room.id}.jsonl`), lines, "utf8");
  const page1 = crane.rooms.entriesPage(room.id, { limit: 60 });
  assert.equal(page1.total, 1000);
  assert.equal(page1.entries.length, 60);
  assert.equal(page1.entries[0].id, 941);
  assert.equal(page1.entries[59].id, 1000);
  assert.equal(page1.hasMore, true);

  const page2 = crane.rooms.entriesPage(room.id, { limit: 60, before: page1.oldestId! });
  assert.equal(page2.entries.length, 60);
  assert.equal(page2.entries[0].id, 881);
  assert.equal(page2.entries[59].id, 940);
  assert.equal(page2.hasMore, true);
});

test("WebContentsViewManager idempotent will-download cleanup and hibernation/proxy/window/dispose races", async (t) => {
  let nextId = 500;
  let emitDestroyedOnForceClose = true;
  let deferUnload = true;
  let failSetProxy = false;
  const released: string[] = [];

  class FakeContents extends EventEmitter {
    id = nextId++;
    crashed = false;
    destroyed = false;
    setUserAgent() {}
    getUserAgent() { return "Crane"; }
    isLoading() { return false; }
    isCrashed() { return this.crashed; }
    isDestroyed() { return this.destroyed; }
    setWindowOpenHandler() {}
    async loadURL() {}
    close(options?: { waitForBeforeUnload?: boolean }) {
      if (options?.waitForBeforeUnload && deferUnload) return;
      if (!emitDestroyedOnForceClose) return;
      this.destroyed = true;
      this.emit("destroyed");
    }
  }
  class FakeView {
    webContents = new FakeContents();
    setBounds() {}
  }

  class FakeSession extends EventEmitter {
    offCalls = 0;
    off(event: string | symbol, listener: (...args: any[]) => void) {
      if (event === "will-download") this.offCalls++;
      return super.off(event, listener);
    }
    async setProxy() {
      if (failSetProxy) throw new Error("setProxy failed");
    }
    setPermissionRequestHandler() {}
    setPermissionCheckHandler() {}
  }

  const sessions = new Map<string, FakeSession>();
  const getSes = (name: string) => {
    let ses = sessions.get(name);
    if (!ses) {
      ses = new FakeSession();
      sessions.set(name, ses);
    }
    return ses;
  };

  const children: FakeView[] = [];
  let winDestroyed = false;
  const fakeWin = {
    isDestroyed: () => winDestroyed,
    contentView: {
      children,
      addChildView: (view: FakeView) => { if (!children.includes(view)) children.push(view); },
      removeChildView: (view: FakeView) => {
        const idx = children.indexOf(view);
        if (idx !== -1) children.splice(idx, 1);
      },
    },
  };
  let currentWin: typeof fakeWin | undefined = fakeWin;

  const lease = (stamp: string, port = 19600) => ({
    proxy: { id: `bridge-${port}`, listenPort: port, proxyServerUri: `http://127.0.0.1:${port}`, bridgeUser: "u", bridgeSecret: "p" },
    release: () => released.push(stamp),
  });

  // 1. Idempotent will-download removal on forced teardown (even when destroyed never fires or fires twice)
  {
    const mgr = new WebContentsViewManager(() => currentWin, {
      WebContentsView: FakeView,
      session: { fromPartition: getSes },
    });
    try {
      await mgr.mount({ botId: "dl-bot", url: "https://dl.example", partition: "persist:crane-bot-account-dl", accountId: "dl" }, async () => lease("dl-1"));
      const ses = getSes("persist:crane-bot-account-dl");
      const wc = mgr.views.get("dl-bot").view.webContents;
      assert.equal(ses.listenerCount("will-download"), 1);

      // Active download blocks non-forced hibernation until done
      const dlItem = new EventEmitter();
      ses.emit("will-download", {}, dlItem, wc);
      assert.equal(mgr.hibernate("dl-bot", false), false);
      dlItem.emit("done");

      // Force hibernate when wc.close() does NOT emit destroyed
      emitDestroyedOnForceClose = false;
      assert.equal(mgr.hibernate("dl-bot", true), true);
      assert.equal(ses.listenerCount("will-download"), 0, "removeView must clean up will-download listener even without destroyed event");
      assert.equal(ses.offCalls, 1);
      assert.deepEqual(released.splice(0), ["dl-1"]);

      // Late duplicate destroyed emissions must not call ses.off again or double-release
      wc.emit("destroyed");
      wc.emit("destroyed");
      assert.equal(ses.offCalls, 1, "will-download listener removal must be idempotent");
      assert.equal(released.length, 0);
    } finally {
      emitDestroyedOnForceClose = true;
      mgr.disposeAll();
    }
  }

  // 2. (a) Hibernation 2s timeout + proxy lease release + stale switch during hibernation + crash during hibernation
  {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const mgr = new WebContentsViewManager(() => currentWin, {
      WebContentsView: FakeView,
      session: { fromPartition: getSes },
    });
    try {
      await mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-a", accountId: "race-a" }, async () => lease("a-orig"));
      const viewA = mgr.views.get("a");
      mgr.hideAll();
      viewA.lastUsedAt = Date.now() - 100_000;
      mgr.sweepWarmViews();
      assert.ok(viewA.hibernation, "hibernation should be pending");

      // Fast switch back hits 2s timeout -> blocked, new proxy lease released, original lease retained until destroyed
      const mountTimedOut = mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-a", accountId: "race-a" }, async () => lease("a-timeout", 19601));
      await Promise.resolve();
      await Promise.resolve();
      t.mock.timers.tick(2_000);
      const timeoutRes = await mountTimedOut;
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.blocked, true);
      assert.equal(mgr.activeBotId, null);
      assert.deepEqual(released.splice(0), ["a-timeout"], "timed-out remount must release its newly acquired proxy lease");
      assert.ok(mgr.views.has("a"), "original view remains while hibernation is still pending");

      // Switch back superseded by another bot B while waiting on A's hibernation -> stale + release
      const mountAStale = mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-a", accountId: "race-a" }, async () => lease("a-stale", 19602));
      await Promise.resolve();
      const mountB = mgr.mount({ botId: "b", url: "https://b.example", partition: "persist:crane-bot-account-race-b", accountId: "race-b" }, async () => lease("b-ok", 19603));
      assert.equal((await mountB).ok, true);
      t.mock.timers.tick(2_000);
      const staleRes = await mountAStale;
      assert.equal(staleRes.stale, true);
      assert.equal(mgr.activeBotId, "b", "stale A remount must not clobber active bot B");
      assert.deepEqual(released.splice(0), ["a-stale"]);

      // Renderer crash during pending hibernation force-reclaims view and releases original proxy lease
      viewA.view.webContents.crashed = true;
      viewA.view.webContents.emit("render-process-gone");
      assert.equal(mgr.views.has("a"), false);
      assert.deepEqual(released.splice(0), ["a-orig"]);
    } finally {
      t.mock.timers.reset();
      mgr.disposeAll();
      released.length = 0;
    }
  }

  // 3. (b) & (e) Hibernation + blocked proxy acquisition / acquireProxy throw / setProxy failure
  {
    const mgr = new WebContentsViewManager(() => currentWin, {
      WebContentsView: FakeView,
      session: { fromPartition: getSes },
    });
    try {
      await mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-b", accountId: "race-b" }, async () => lease("a-1"));
      const viewA = mgr.views.get("a");
      mgr.hideAll();
      viewA.lastUsedAt = Date.now() - 100_000;
      mgr.sweepWarmViews();

      // Blocked proxy acquisition that still carries a release handle
      const blockedRes = await mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-b", accountId: "race-b" }, async () => ({
        ok: false,
        blocked: true,
        reason: "代理不可用",
        release: () => released.push("a-blocked"),
      }));
      assert.equal(blockedRes.blocked, true);
      assert.equal(mgr.activeBotId, null);
      assert.deepEqual(released.splice(0), ["a-blocked"]);

      // Throwing acquireProxy during hibernation
      await assert.rejects(
        mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-b", accountId: "race-b" }, async () => { throw new Error("acquire failed"); }),
        /acquire failed/,
      );
      assert.equal(mgr.activeBotId, null);

      // setProxy failure after hibernation settles via will-prevent-unload
      failSetProxy = true;
      const pFailSetProxy = mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-b", accountId: "race-b" }, async () => lease("a-setproxy-fail", 19604));
      await Promise.resolve();
      viewA.view.webContents.emit("will-prevent-unload");
      assert.equal((await pFailSetProxy).blocked, true, "setProxy rejection blocks the load (fail-closed)");
      failSetProxy = false;
      assert.equal(mgr.activeBotId, null);
      assert.deepEqual(released.splice(0), ["a-setproxy-fail"]);

      // Destroy finishes original lease
      viewA.view.webContents.destroyed = true;
      viewA.view.webContents.emit("destroyed");
      assert.deepEqual(released.splice(0), ["a-1"]);
    } finally {
      failSetProxy = false;
      mgr.disposeAll();
      released.length = 0;
    }
  }

  // 4. (c) Hibernation + windowClosed()
  {
    const mgr = new WebContentsViewManager(() => currentWin, {
      WebContentsView: FakeView,
      session: { fromPartition: getSes },
    });
    try {
      await mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-c", accountId: "race-c" }, async () => lease("a-win-1"));
      const viewA = mgr.views.get("a");
      mgr.hideAll();
      viewA.lastUsedAt = Date.now() - 100_000;
      mgr.sweepWarmViews();

      // Start remount while hibernating, then close window before hibernation resolves
      const pRemount = mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-c", accountId: "race-c" }, async () => lease("a-win-2", 19605));
      await Promise.resolve();
      winDestroyed = true;
      currentWin = undefined;
      mgr.windowClosed();
      viewA.view.webContents.destroyed = true;
      viewA.view.webContents.emit("destroyed");
      const remountRes = await pRemount;
      assert.equal(remountRes.stale, true);
      assert.equal(mgr.activeBotId, null);
      assert.deepEqual(released.splice(0), ["a-win-1", "a-win-2"]);

      // Reopen window and mount fresh
      winDestroyed = false;
      currentWin = fakeWin;
      const reopenRes = await mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-c", accountId: "race-c" }, async () => lease("a-win-3", 19606));
      assert.equal(reopenRes.ok, true);
    } finally {
      winDestroyed = false;
      currentWin = fakeWin;
      mgr.disposeAll();
      released.length = 0;
    }
  }

  // 5. (d) Hibernation + disposeAll() (with in-flight mount, popup, will-download, and post-dispose mount guard)
  {
    const mgr = new WebContentsViewManager(() => currentWin, {
      WebContentsView: FakeView,
      session: { fromPartition: getSes },
    });
    await mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-d", accountId: "race-d" }, async () => lease("a-disp"));
    const viewA = mgr.views.get("a");
    mgr.hideAll();
    viewA.lastUsedAt = Date.now() - 100_000;
    mgr.sweepWarmViews();

    await mgr.mount({ botId: "b", url: "https://b.example", partition: "persist:crane-bot-account-race-d2", accountId: "race-d2" }, async () => lease("b-disp", 19607));
    const popupB = new FakeContents();
    mgr.views.get("b").view.webContents.emit("did-create-window", { webContents: popupB });

    // Start in-flight mount(a) waiting on a's hibernation, then immediately disposeAll()
    const pInFlight = mgr.mount({ botId: "a", url: "https://a.example", partition: "persist:crane-bot-account-race-d", accountId: "race-d" }, async () => lease("a-inflight", 19608));
    await Promise.resolve();
    mgr.disposeAll();

    const inFlightRes = await pInFlight;
    assert.equal(inFlightRes.stale, true, "disposeAll must resolve pending hibernation and mark in-flight mount stale");
    assert.equal(mgr.views.size, 0);
    assert.equal(getSes("persist:crane-bot-account-race-d").listenerCount("will-download"), 0);
    assert.equal(getSes("persist:crane-bot-account-race-d2").listenerCount("will-download"), 0);
    assert.deepEqual(released.sort(), ["a-disp", "a-inflight", "b-disp"].sort());

    let postDisposeAcquireCalls = 0;
    const postRes = await mgr.mount({ botId: "c", url: "https://c.example" }, async () => {
      postDisposeAcquireCalls++;
      return lease("c-never");
    });
    assert.equal(postRes.ok, false);
    assert.equal(postDisposeAcquireCalls, 0, "post-disposeAll mount must not acquire proxies or create views");
  }
});

test("Google OAuth trailing-dot FQDN guard and Electron main.mjs login/startup hardening", () => {
  const dotUrl = "https://accounts.google.com./o/oauth2/v2/auth";
  assert.equal(isGoogleOAuthUrl(dotUrl), true);
  assert.deepEqual(decidePopup(dotUrl, "https://cue.im/"), { action: "external", url: dotUrl });

  const mainMjs = readFileSync(new URL("../desktop/electron/main.mjs", import.meta.url), "utf8");
  const loginSection = mainMjs.slice(mainMjs.indexOf('ipcMain.handle("crane-desktop:bot-account-login"'), mainMjs.indexOf("// Desktop-native PTY"));
  assert.match(loginSection, /const directGoogleLogin = handoffGoogle\(url, proxyConfigured\);\s*if \(directGoogleLogin\) return googleLoginResult\(await directGoogleLogin\);/);
  assert.match(loginSection, /contents\.on\("will-navigate",\s*\(event,\s*targetUrlArg,\s*_inPlace,\s*isMainFrame\)\s*=>\s*\{\s*const main = event\?\.isMainFrame \?\? isMainFrame \?\? true;/);
  assert.match(loginSection, /contents\.on\("will-redirect",\s*\(event,\s*targetUrlArg,\s*_inPlace,\s*isMainFrame\)\s*=>\s*\{\s*const main = event\?\.isMainFrame \?\? isMainFrame \?\? true;/);

  const startupCatch = mainMjs.slice(mainMjs.indexOf("Crane could not start its local Core."));
  assert.match(startupCatch, /redactLogText\(String\(e\?\.message \?\? e\)\)/);
});
