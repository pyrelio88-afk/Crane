import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
