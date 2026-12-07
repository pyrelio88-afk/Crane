import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { BotDelivery } from "../src/bot-delivery.ts";
import { Rooms } from "../src/rooms.ts";
import { fakeModel, readSSE, tempHome } from "./helpers.ts";

const FIX = (name: string) => fileURLToPath(new URL(`./fixtures/agents/${name}`, import.meta.url));

test("Round 1: Room and Bot Vault authorization strictly isolates mounts including legacy room JSON", (t) => {
  const root = mkdtempSync(join(tmpdir(), "crane-r1-vault-"));
  const mountADir = join(root, "mountA");
  const mountBDir = join(root, "mountB");
  mkdirSync(mountADir, { recursive: true });
  mkdirSync(mountBDir, { recursive: true });
  writeFileSync(join(mountADir, "alpha.txt"), "ALPHA_ONLY_TOKEN");
  writeFileSync(join(mountBDir, "beta.txt"), "BETA_ONLY_TOKEN");

  const dirs = tempHome([
    { id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
    { id: "scholar", name: "Scholar", persona: "Scholar", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
  ]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  t.after(async () => {
    await crane.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });

  const mountA = crane.workspaceVault.addMount(mountADir, "MountA");
  const mountB = crane.workspaceVault.addMount(mountBDir, "MountB");

  // Direct WorkspaceVault unit contract: undefined -> all mounts; explicit [] -> zero mounts
  assert.match(crane.workspaceVault.expandVaultMentions("@file:alpha.txt", undefined).expandedText, /ALPHA_ONLY_TOKEN/);
  assert.doesNotMatch(crane.workspaceVault.expandVaultMentions("@file:alpha.txt", []).expandedText, /ALPHA_ONLY_TOKEN/);

  // 1. Newly created unauthorized room defaults to [] and never leaks any mount
  const unauthRoom = crane.rooms.create(["coder", "scholar"], "Unauthorized Room");
  writeFileSync(join(dirs.home, "rooms", `${unauthRoom.id}.jsonl`), JSON.stringify({ id: 1, ts: Date.now(), from: "user", text: "Read @file:alpha.txt and @file:beta.txt", to: ["coder"] }) + "\n");
  const unauthPrompt = new Rooms(crane).promptFor(crane.rooms.get(unauthRoom.id), "coder");
  assert.doesNotMatch(unauthPrompt, /ALPHA_ONLY_TOKEN/);
  assert.doesNotMatch(unauthPrompt, /BETA_ONLY_TOKEN/);

  // 2. Legacy room JSON on disk missing vaultMountIds must NEVER expand mounts after reload
  const legacyDir = join(dirs.home, "rooms");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(
    join(legacyDir, "legacy-room.json"),
    JSON.stringify({
      version: 1,
      id: "legacy-room",
      title: "Legacy Room",
      members: ["coder", "scholar"],
      sessions: {},
      created: Date.now(),
      updated: Date.now(),
    }),
  );
  writeFileSync(join(legacyDir, "legacy-room.jsonl"), JSON.stringify({ id: 1, ts: Date.now(), from: "user", text: "Check @file:alpha.txt", to: ["coder"] }) + "\n");
  const reloadedRooms = new Rooms(crane);
  const legacyPrompt = reloadedRooms.promptFor(reloadedRooms.get("legacy-room"), "coder");
  assert.doesNotMatch(legacyPrompt, /ALPHA_ONLY_TOKEN/);

  // 3. Room authorized ONLY for mountA reads alpha.txt but NEVER beta.txt
  const scopedRoom = crane.rooms.create(["coder", "scholar"], "Scoped Room");
  crane.rooms.setVaultMounts(scopedRoom.id, [mountA.id]);
  writeFileSync(join(dirs.home, "rooms", `${scopedRoom.id}.jsonl`), JSON.stringify({ id: 1, ts: Date.now(), from: "user", text: "Inspect @file:alpha.txt and @file:beta.txt", to: ["coder"] }) + "\n");
  const scopedPrompt = new Rooms(crane).promptFor(crane.rooms.get(scopedRoom.id), "coder");
  assert.match(scopedPrompt, /ALPHA_ONLY_TOKEN/);
  assert.doesNotMatch(scopedPrompt, /BETA_ONLY_TOKEN/);
  assert.ok(mountB.id);
});

test("Round 1 & 3: BotDelivery incremental JSONL persists cleanly, migrates legacy JSON, recovers truncated tail, and blocks duplicate uncertain sends", () => {
  const home = mkdtempSync(join(tmpdir(), "crane-delivery-jsonl-"));
  try {
    // 1. Legacy bot-delivery.json migration
    const legacyRecord = {
      botId: "bot-legacy",
      requestId: "req-legacy",
      fingerprint: "abc123",
      status: "done",
      text: "legacy result",
      createdAt: 1000,
      updatedAt: 2000,
    };
    writeFileSync(join(home, "bot-delivery.json"), JSON.stringify({ version: 1, entries: [legacyRecord] }));
    const migrated = new BotDelivery(home);
    assert.equal(migrated.get("bot-legacy", "req-legacy")?.text, "legacy result");
    assert.equal(existsSync(join(home, "bot-delivery.jsonl")), true);

    // 2. Append-only JSONL writes & crash-truncated trailing line recovery
    const first = migrated.start("bot-a", "req-1", { text: "hello" }, { prompt: "hello", sessionId: "s1" });
    assert.equal(first.created, true);
    if (!first.created) throw new Error("unreachable");
    first.update("accepted");
    first.update("uncertain", undefined, "connection dropped");

    // Duplicate send with uncertain status MUST NOT create a second delivery
    const blocked = migrated.start("bot-a", "req-1", { text: "hello" }, { prompt: "hello", sessionId: "s1" });
    assert.equal(blocked.created, false);
    if (blocked.created) throw new Error("unreachable");
    assert.equal(blocked.current.status, "uncertain");

    // failed_not_accepted CAN retry with exact same requestId and same payload
    const failing = migrated.start("bot-a", "req-2", { text: "retry me" }, { prompt: "retry me" });
    assert.equal(failing.created, true);
    if (!failing.created) throw new Error("unreachable");
    failing.update("failed_not_accepted", undefined, "ECONNREFUSED");

    const retried = migrated.start("bot-a", "req-2", { text: "retry me" }, { prompt: "retry me" });
    assert.equal(retried.created, true);
    assert.equal(retried.retried, true);
    if (retried.created) retried.update("done", "recovered reply");

    // Inject crash-truncated partial tail line into JSONL
    appendFileSync(join(home, "bot-delivery.jsonl"), '{"botId":"bot-a","requestId":"crashed', "utf8");
    const recovered = new BotDelivery(home);
    assert.equal(recovered.get("bot-legacy", "req-legacy")?.text, "legacy result");
    assert.equal(recovered.get("bot-a", "req-1")?.status, "uncertain");
    assert.equal(recovered.get("bot-a", "req-2")?.status, "done");
    assert.equal(recovered.get("bot-a", "req-2")?.text, "recovered reply");
    const jsonlLines = readFileSync(join(home, "bot-delivery.jsonl"), "utf8").trim().split(/\r?\n/);
    assert.ok(jsonlLines.length >= 6);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Round 1 & 2: Code queued follow-up survives startTurn failure and retries, deferIfRunning applies after turn, and external CLI logs account metadata", async (t) => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  t.after(() => releaseFirst());
  const primary = await fakeModel([
    { text: "turn one complete", waitFor: firstGate },
    { text: "deferred model turn complete" },
  ]);
  const second = await fakeModel([{ text: "queued reply via alt instance" }]);
  process.env.CRANE_TEST_R1_KEY = "test-r1-secret";

  const dirs = tempHome([{
    id: "coder",
    name: "码匠",
    persona: "Code assistant",
    runtime: "chat",
    model: "model-alpha",
    snapshots: { enabled: false },
    envPassthrough: ["FAKE_MODE", "FAKE_LOG"],
    accounts: [
      { id: "acc-1", provider: "openai", baseUrl: primary.url, apiKeyEnv: "CRANE_TEST_R1_KEY", model: "model-alpha", accountLabel: "Primary Account" },
      { id: "acc-2", provider: "openai", baseUrl: second.url, apiKeyEnv: "CRANE_TEST_R1_KEY", model: "model-beta", accountLabel: "Second Account" },
    ],
  }]);

  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false });
  t.after(async () => {
    releaseFirst();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await crane.close();
    await primary.close();
    await second.close();
    await new Promise((r) => setTimeout(r, 350));
    try { rmSync(dirs.home, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }); } catch {}
  });
  const { token } = devices.create("Code workflow test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const baseUrl = `http://127.0.0.1:${port}`;

  // Provision a CLI instance backed by fake-claude.mjs so startTurn validates enabled status & logs metadata
  const fakeInst = crane.providerInstances.create({
    id: "cli-alt",
    agent: "claude-code",
    displayName: "Claude Alt",
    binaryPath: process.execPath,
    args: [FIX("fake-claude.mjs")],
    backend: "stream-json",
    provision: false,
  });

  // 1. Start slow Turn 1
  const sid = "s-queue";
  const turn1Res = await fetch(`${baseUrl}/api/roles/coder/sessions/${sid}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "first turn" }),
  });
  t.after(() => { void turn1Res.body?.cancel().catch(() => {}); });
  assert.equal(turn1Res.status, 200);

  // Queue a follow-up targeting cli-alt while Turn 1 is running
  const qRes = await fetch(`${baseUrl}/api/roles/coder/sessions/${sid}/queue`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "queued follow-up", steer: false, providerInstanceId: fakeInst.id }),
  });
  assert.equal(qRes.status, 200);
  const queuedData = await qRes.json() as { queued: boolean; queueId: string };
  assert.equal(queuedData.queued, true);

  // Request a deferred execution switch ("下一轮使用") while Turn 1 is still running
  const swRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(`coder/${sid}`)}/switch-runtime`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      deferIfRunning: true,
      execution: { kind: "pool", providerId: "openai", accountId: "acc-2", model: "model-beta" },
    }),
  });
  const swText = await swRes.text();
  assert.equal(swRes.status, 200, `switch-runtime failed: ${swText}`);
  const swData = JSON.parse(swText) as { deferred?: boolean; active: { pendingModel?: string; pendingExecution?: unknown } };
  assert.equal(swData.deferred, true);
  assert.equal(swData.active.pendingModel, "model-beta");
  assert.ok(swData.active.pendingExecution);

  // Disable cli-alt so queued follow-up fails to start after Turn 1 completes
  crane.providerInstances.update(fakeInst.id, { enabled: false });
  releaseFirst();
  await turn1Res.text();

  // Poll briefly for Turn 1 finally() block to apply deferred switch & attempt queued start
  let queueItems: Array<{ id: string; status?: string; error?: string }> = [];
  for (let i = 0; i < 40; i++) {
    const qGet = await (await fetch(`${baseUrl}/api/roles/coder/sessions/${sid}/queue`, { headers })).json() as { items: typeof queueItems };
    queueItems = qGet.items;
    if (queueItems.some((item) => item.status === "failed")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const failedItem = queueItems.find((item) => item.id === queuedData.queueId);
  assert.equal(failedItem?.status, "failed", "Failed queued follow-up MUST remain in queue");
  assert.match(failedItem?.error ?? "", /disabled/);

  // Deferred execution switch must now have applied automatically
  const rtAfter = crane.getThreadRuntime("coder", sid);
  assert.equal(rtAfter.model, "model-beta");
  assert.equal(rtAfter.pendingExecution, undefined);

  // Re-enable cli-alt and retry the failed queued item via POST .../queue/:qid/retry
  const logDir = mkdtempSync(join(tmpdir(), "crane-ext-log-"));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const prevLog = process.env.FAKE_LOG;
  const prevMode = process.env.FAKE_MODE;
  process.env.FAKE_LOG = join(logDir, "ext.json");
  process.env.FAKE_MODE = "ok";
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_LOG;
    else process.env.FAKE_LOG = prevLog;
    if (prevMode === undefined) delete process.env.FAKE_MODE;
    else process.env.FAKE_MODE = prevMode;
  });
  crane.providerInstances.update(fakeInst.id, { enabled: true });

  const retryRes = await fetch(`${baseUrl}/api/roles/coder/sessions/${sid}/queue/${queuedData.queueId}/retry`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json() as { started: boolean };
  assert.equal(retryBody.started, true);

  // Wait for retried external CLI turn to complete (deny/auto-approve bash via cancel or let fake finish in no-tool mode)
  for (let i = 0; i < 80; i++) {
    if (!crane.isRunning("coder", sid)) break;
    const approvals = crane.pendingApprovals().filter((a) => a.roleId === "coder" && a.sessionId === sid);
    for (const a of approvals) crane.decide(a.requestId, { allow: true });
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(crane.isRunning("coder", sid), false);
  const remaining = await (await fetch(`${baseUrl}/api/roles/coder/sessions/${sid}/queue`, { headers })).json() as { count: number };
  assert.equal(remaining.count, 0);

  // Verify external CLI turn persisted accountLabel / providerLabel on the assistant event
  const assistantEvents = crane.session("coder", sid).all().filter((e: any) => e.type === "assistant") as any[];
  const cliReply = assistantEvents.find((e) => e.accountLabel === "Claude Alt");
  assert.ok(cliReply, "External CLI assistant turn should persist providerInstance displayName as accountLabel");
  assert.equal(cliReply.providerLabel, "claude-code");
});

test("Round 1: Room cancel stops relay immediately, prevents next speaker from running, preserves partial output", async (t) => {
  const member1Model = await fakeModel([{ text: "Partial relay output from member one", chunk: 8, hangAfter: 3 }]);
  const member2Model = await fakeModel([{ text: "Member two should never speak" }]);
  process.env.CRANE_TEST_ROOM_STOP_KEY = "test-room-stop-secret";

  const dirs = tempHome([
    {
      id: "alpha",
      name: "Alpha",
      persona: "Alpha",
      runtime: "chat",
      accounts: [{ id: "a", provider: "openai", baseUrl: member1Model.url, apiKeyEnv: "CRANE_TEST_ROOM_STOP_KEY", model: "m1" }],
    },
    {
      id: "beta",
      name: "Beta",
      persona: "Beta",
      runtime: "chat",
      accounts: [{ id: "b", provider: "openai", baseUrl: member2Model.url, apiKeyEnv: "CRANE_TEST_ROOM_STOP_KEY", model: "m2" }],
    },
  ]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false });
  t.after(async () => {
    await crane.close();
    server.closeAllConnections();
    server.close();
    await member1Model.close();
    await member2Model.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  const { token } = devices.create("Room stop test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const baseUrl = `http://127.0.0.1:${port}`;

  const room = crane.rooms.create(["alpha", "beta"], "Stop Relay Room");
  const sseRes = await fetch(`${baseUrl}/api/rooms/${room.id}/events`, { headers });
  assert.equal(sseRes.status, 200);

  let cancelledCalled = false;
  let cancelBody: { stopping?: boolean } = {};
  const postPromise = fetch(`${baseUrl}/api/rooms/${room.id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "@所有人 please respond sequentially" }),
  });

  const seen = await readSSE(
    sseRes,
    async (evt) => {
      if (evt.type === "member" && evt.event?.type === "delta" && !cancelledCalled) {
        cancelledCalled = true;
        const cancelRes = await fetch(`${baseUrl}/api/rooms/${room.id}/cancel`, { method: "POST", headers });
        assert.equal(cancelRes.status, 200);
        cancelBody = await cancelRes.json() as { stopping?: boolean };
      }
    },
    (evt) => cancelledCalled && evt.type === "round" && evt.running === false,
  );
  await postPromise;

  assert.equal(cancelBody.stopping, true);
  assert.ok(seen.some((e) => e.type === "round" && e.running === false && e.stopping === false));
  assert.equal(member2Model.requests.length, 0, "Member two must never start after room cancel");

  const entries = crane.rooms.entries(room.id);
  const cancelledEntry = entries.find((e) => e.from === "alpha");
  assert.ok(cancelledEntry, "Partial message from alpha must be preserved");
  assert.equal(cancelledEntry.status, "cancelled");
  assert.match(cancelledEntry.text, /Partial/);
  assert.equal(crane.rooms.isStopping(room.id), false);
});

test("Round 2: Unified search returns Code DMs, Rooms, and standalone Bots with eventId and symmetric IDs", async (t) => {
  const dirs = tempHome([
    { id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
    { id: "scholar", name: "Scholar", persona: "Scholar", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
  ]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false });
  t.after(async () => {
    await crane.close();
    server.closeAllConnections();
    server.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  const { token } = devices.create("Search test");
  const headers = { authorization: `Bearer ${token}` };

  const tokenWord = "QANTUM_BEACON_991";
  const dmLog = crane.session("coder", "dm-search");
  dmLog.append({ type: "assistant", text: `DM contains ${tokenWord}` });

  const room = crane.rooms.create(["coder", "scholar"], "Room Search Target");
  crane.rooms.importBotArk({
    id: "search-room-ext",
    localId: room.id,
    title: room.title,
    members: room.members,
    messages: [{ id: "ext-1", from: "coder", text: `Room contains ${tokenWord}`, ts: Date.now() }],
  });

  const bot = crane.bots.create({ presetId: "grok", name: "Searchable Grok", transport: "native" });
  crane.bots.appendMessages(bot.id, [{ id: "bot-ev-7", type: "assistant", text: `Bot contains ${tokenWord}`, ts: Date.now() }]);

  const res = await fetch(`${baseUrlFor(port)}/api/search?q=${encodeURIComponent(tokenWord)}`, { headers });
  assert.equal(res.status, 200);
  const hits = await res.json() as Array<Record<string, unknown>>;

  const dmHit = hits.find((h) => h.kind === "dm");
  const roomHit = hits.find((h) => h.kind === "room");
  const botHit = hits.find((h) => h.kind === "bot");

  assert.equal(dmHit?.role, "coder");
  assert.equal(dmHit?.roleId, "coder");
  assert.equal(dmHit?.id, "dm-search");
  assert.equal(dmHit?.sessionId, "dm-search");
  assert.ok(dmHit?.eventId !== undefined);

  assert.equal(roomHit?.roomId, room.id);
  assert.equal(roomHit?.id, room.id);
  assert.ok(roomHit?.eventId !== undefined);

  assert.equal(botHit?.botId, bot.id);
  assert.equal(botHit?.id, bot.id);
  assert.equal(botHit?.eventId, "bot-ev-7");
});

test("Round 4 BotArk Workflow A: Hermes dual-account isolation, session restore, approvals, stop, and disconnect reconcile", async (t) => {
  type HermesServerOpts = { expectedKey: string; tag: string };
  const makeFakeHermes = async ({ expectedKey, tag }: HermesServerOpts) => {
    let seq = 0;
    let chatPosts = 0;
    let stopPosts = 0;
    let approvalDecisions: Array<{ runId: string; choice: string; requestId: string }> = [];
    let dropNextChat = false;
    let hangNextChat = false;
    let releaseHung: (() => void) | null = null;
    const sessionHistory = new Map<string, Array<{ id: string; role: string; content: string; created_at: number }>>();

    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      const sendJson = (val: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(val));
      };
      if (req.headers.authorization !== `Bearer ${expectedKey}`) return sendJson({ error: "unauthorized" }, 401);
      const u = (req.url || "/").split("?")[0];
      if (u === "/v1/models") return sendJson({ data: [{ id: `${tag}-model-1` }, { id: `${tag}-model-2` }] });
      if (u === "/api/sessions" && req.method === "GET") {
        const rows = [...sessionHistory.keys()].map((id) => ({ id, title: `${tag}:${id}` }));
        return sendJson({ sessions: rows });
      }
      if (u === "/api/sessions" && req.method === "POST") {
        const sid = `${tag}-sess-${++seq}`;
        sessionHistory.set(sid, []);
        return sendJson({ session: { id: sid } });
      }
      const msgMatch = u.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (msgMatch) {
        const sid = decodeURIComponent(msgMatch[1]);
        if (!sessionHistory.has(sid)) sessionHistory.set(sid, []);
        return sendJson({ messages: sessionHistory.get(sid) });
      }
      const chatMatch = u.match(/^\/api\/sessions\/([^/]+)\/chat\/stream$/);
      if (chatMatch && req.method === "POST") {
        chatPosts++;
        const sid = decodeURIComponent(chatMatch[1]);
        const list = sessionHistory.get(sid) ?? [];
        const userMsg = String(body.message ?? "");
        const runId = `${tag}-run-${chatPosts}`;
        list.push({ id: `u-${chatPosts}`, role: "user", content: userMsg, created_at: Date.now() });
        const replyText = `[${tag}:${sid}] reply to ${userMsg}`;
        sessionHistory.set(sid, list);

        res.writeHead(200, { "content-type": "text/event-stream" });
        if (dropNextChat) {
          dropNextChat = false;
          // Server accepted & completed upstream persistence, but client connection drops right before done
          list.push({ id: `a-${chatPosts}`, role: "assistant", content: replyText, created_at: Date.now() });
          res.write(`event: assistant.delta\ndata: ${JSON.stringify({ run_id: runId, delta: "half " })}\n\n`);
          await new Promise((r) => setTimeout(r, 20));
          res.socket?.destroy();
          return;
        }
        if (hangNextChat) {
          hangNextChat = false;
          res.write(`event: assistant.delta\ndata: ${JSON.stringify({ run_id: runId, delta: "streaming " })}\n\n`);
          res.write(`event: approval.request\ndata: ${JSON.stringify({ run_id: runId, request_id: "h-app-1", command: "ls -la", description: "list dir" })}\n\n`);
          await new Promise<void>((resolve) => {
            releaseHung = () => {
              list.push({ id: `a-${chatPosts}`, role: "assistant", content: replyText, created_at: Date.now() });
              if (!res.destroyed && !res.writableEnded) {
                res.write(`event: assistant.completed\ndata: ${JSON.stringify({ run_id: runId, content: replyText })}\n\n`);
              }
              res.end();
              resolve();
            };
          });
          return;
        }
        list.push({ id: `a-${chatPosts}`, role: "assistant", content: replyText, created_at: Date.now() });
        res.end(
          `event: assistant.delta\ndata: ${JSON.stringify({ run_id: runId, delta: replyText })}\n\n` +
          `event: assistant.completed\ndata: ${JSON.stringify({ run_id: runId, content: replyText })}\n\n`,
        );
        return;
      }
      const approvalMatch = u.match(/^\/v1\/runs\/([^/]+)\/approval$/);
      if (approvalMatch && req.method === "POST") {
        approvalDecisions.push({ runId: decodeURIComponent(approvalMatch[1]), choice: body.choice, requestId: body.request_id });
        releaseHung?.();
        return sendJson({ ok: true });
      }
      const stopMatch = u.match(/^\/v1\/runs\/([^/]+)\/stop$/);
      if (stopMatch && req.method === "POST") {
        stopPosts++;
        res.end(JSON.stringify({ ok: true }));
        releaseHung?.();
        return;
      }
      if (u === "/v1/skills") return sendJson({ skills: [] });
      if (u === "/v1/toolsets") return sendJson({ toolsets: [] });
      if (u === "/api/jobs") return sendJson({ jobs: [] });
      return sendJson({}, 404);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    return {
      url: `http://127.0.0.1:${port}`,
      stats: () => ({ chatPosts, stopPosts, approvalDecisions, sessionIds: [...sessionHistory.keys()] }),
      seedSession: (sid: string) => { sessionHistory.set(sid, []); },
      setDropNextChat: () => { dropNextChat = true; },
      setHangNextChat: () => { hangNextChat = true; },
      close: () => { server.closeAllConnections(); server.close(); },
    };
  };

  const h1 = await makeFakeHermes({ expectedKey: "key-alpha", tag: "alpha" });
  const h2 = await makeFakeHermes({ expectedKey: "key-beta", tag: "beta" });
  h1.seedSession("alpha-sess-manual");

  const dirs = tempHome([]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false });
  t.after(async () => {
    await crane.close();
    server.closeAllConnections();
    server.close();
    h1.close();
    h2.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  const { token } = devices.create("Hermes dual test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}`;

  const bot1 = crane.bots.create({ presetId: "hermes", name: "Hermes Alpha" });
  const bot2 = crane.bots.create({ presetId: "hermes", name: "Hermes Beta" });

  assert.equal((await fetch(`${base}/api/bots/${bot1.id}/hermes`, { method: "POST", headers, body: JSON.stringify({ baseUrl: h1.url, apiKey: "key-alpha", model: "alpha-model-1" }) })).status, 200);
  assert.equal((await fetch(`${base}/api/bots/${bot2.id}/hermes`, { method: "POST", headers, body: JSON.stringify({ baseUrl: h2.url, apiKey: "key-beta", model: "beta-model-1" }) })).status, 200);

  // Send on bot1 -> auto-creates alpha-sess-1; send on bot2 -> auto-creates beta-sess-1
  const r1 = await (await fetch(`${base}/api/bots/${bot1.id}/chat`, { method: "POST", headers, body: JSON.stringify({ text: "hi alpha", requestId: "h-req-1" }) })).text();
  const r2 = await (await fetch(`${base}/api/bots/${bot2.id}/chat`, { method: "POST", headers, body: JSON.stringify({ text: "hi beta", requestId: "h-req-2" }) })).text();
  assert.match(r1, /alpha:alpha-sess-1/);
  assert.match(r2, /beta:beta-sess-1/);

  // Switch bot1 native session to alpha-sess-manual, verify bot2 stays on beta-sess-1 & selection survives reload
  const sw = await fetch(`${base}/api/bots/${bot1.id}/hermes/action`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "session", id: "alpha-sess-manual" }),
  });
  assert.equal(sw.status, 200);
  assert.equal(crane.hermesBots.configuration(bot1.id)?.sessionId, "alpha-sess-manual");
  assert.equal(crane.hermesBots.configuration(bot2.id)?.sessionId, "beta-sess-1");

  // Reload Crane from disk: active session selection restores cleanly
  await crane.close();
  const craneReloaded = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const srv2 = await startServer(craneReloaded, { port: 0, channels: false });
  t.after(async () => { await craneReloaded.close(); srv2.server.closeAllConnections(); srv2.server.close(); });
  const base2 = `http://127.0.0.1:${srv2.port}`;
  const tok2 = srv2.devices.create("Reload").token;
  const hReload = { authorization: `Bearer ${tok2}`, "content-type": "application/json" };
  assert.equal(craneReloaded.hermesBots.configuration(bot1.id)?.sessionId, "alpha-sess-manual");

  // Approval + Stop round-trip on bot1
  h1.setHangNextChat();
  const hangReq = fetch(`${base2}/api/bots/${bot1.id}/chat`, {
    method: "POST",
    headers: hReload,
    body: JSON.stringify({ text: "needs approval", requestId: "h-app-req" }),
  });
  for (let i = 0; i < 40; i++) {
    if (h1.stats().chatPosts >= 2) {
      const inspectState = await (await fetch(`${base2}/api/bots/${bot1.id}/hermes`, { headers: hReload })).json() as { approvals: Array<{ id: string }> };
      if (inspectState.approvals.length > 0) {
        const appId = inspectState.approvals[0].id;
        const appRes = await fetch(`${base2}/api/bots/${bot1.id}/hermes/action`, {
          method: "POST",
          headers: hReload,
          body: JSON.stringify({ action: "approve", id: appId, allow: true }),
        });
        assert.equal(appRes.status, 200);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  await hangReq;
  assert.equal(h1.stats().approvalDecisions.length, 1);
  assert.equal(h1.stats().approvalDecisions[0].choice, "once");

  // Stop test on second hung chat
  h1.setHangNextChat();
  const stopChat = fetch(`${base2}/api/bots/${bot1.id}/chat`, {
    method: "POST",
    headers: hReload,
    body: JSON.stringify({ text: "stop me", requestId: "h-stop-req" }),
  });
  for (let i = 0; i < 40; i++) {
    if (craneReloaded.hermesBots.isRunning(bot1.id)) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  const stopRes = await fetch(`${base2}/api/bots/${bot1.id}/hermes/action`, {
    method: "POST",
    headers: hReload,
    body: JSON.stringify({ action: "stop" }),
  });
  assert.equal(stopRes.status, 200);
  await stopChat;
  assert.equal(h1.stats().stopPosts, 1);

  // Mid-stream drop -> uncertain -> reconcile resolves to done with ZERO second POST
  h1.setDropNextChat();
  const dropBefore = h1.stats().chatPosts;
  const dropText = await (await fetch(`${base2}/api/bots/${bot1.id}/chat`, {
    method: "POST",
    headers: hReload,
    body: JSON.stringify({ text: "drop mid-flight", requestId: "h-drop-req" }),
  })).text();
  assert.match(dropText, /"deliveryStatus":"uncertain"/);
  assert.equal(craneReloaded.botDelivery.get(bot1.id, "h-drop-req")?.status, "uncertain");
  assert.equal(h1.stats().chatPosts, dropBefore + 1);

  const recRes = await fetch(`${base2}/api/bots/${bot1.id}/deliveries/h-drop-req/reconcile`, {
    method: "POST",
    headers: hReload,
    body: "{}",
  });
  assert.equal(recRes.status, 200);
  const recJson = await recRes.json() as { record: { status: string; text?: string } };
  assert.equal(recJson.record.status, "done");
  assert.match(recJson.record.text ?? "", /alpha:alpha-sess-manual.*drop mid-flight/);
  assert.equal(h1.stats().chatPosts, dropBefore + 1, "Reconcile must NEVER issue a second chat POST");
});

test("Round 4 BotArk Workflow B: Grok single-account multi-bot + Room isolates histories, role cards, and Vault permissions", async (t) => {
  const grokSrv = await fakeModel([
    { text: "grokA standalone reply" },
    { text: "grokB standalone reply" },
    { text: "grokA room reply" },
    { text: "grokB room reply" },
  ]);

  const root = mkdtempSync(join(tmpdir(), "crane-grok-r4-"));
  const dirA = join(root, "mountA");
  const dirB = join(root, "mountB");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  writeFileSync(join(dirA, "secretA.txt"), "VAULT_A_CONTENT");
  writeFileSync(join(dirB, "secretB.txt"), "VAULT_B_CONTENT");

  const dirs = tempHome([]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  t.after(async () => {
    await crane.close();
    await grokSrv.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });

  const mA = crane.workspaceVault.addMount(dirA, "MountA");
  const mB = crane.workspaceVault.addMount(dirB, "MountB");
  const cardA = crane.roleCards.save({ name: "Card A", prompt: "ROLE_CARD_ALPHA_SYSTEM" });
  const cardB = crane.roleCards.save({ name: "Card B", prompt: "ROLE_CARD_BETA_SYSTEM" });

  // Two Grok bots sharing ONE OpenAI-compatible Grok endpoint (no roleId -> pure native bot)
  const grokEndpoint = grokSrv.url;
  const grokA = crane.bots.create({ presetId: "grok", name: "Grok Alpha", transport: "native", url: grokEndpoint });
  const grokB = crane.bots.create({ presetId: "grok", name: "Grok Beta", transport: "native", url: grokEndpoint });
  crane.bots.update(grokA.id, { vaultMountIds: [mA.id] });
  crane.bots.update(grokB.id, { vaultMountIds: [mB.id] });

  await crane.runStandaloneBotTurn(grokA.id, "Check @file:secretA.txt and @file:secretB.txt", undefined, undefined, { roleCardId: cardA.id });
  await crane.runStandaloneBotTurn(grokB.id, "Check @file:secretA.txt and @file:secretB.txt", undefined, undefined, { roleCardId: cardB.id });

  // Inspect shared Grok upstream requests: separate role cards & mutually exclusive Vault expansions
  assert.equal(grokSrv.requests[0].body.messages[0].content, "ROLE_CARD_ALPHA_SYSTEM");
  assert.match(grokSrv.requests[0].body.messages[1].content, /VAULT_A_CONTENT/);
  assert.doesNotMatch(grokSrv.requests[0].body.messages[1].content, /VAULT_B_CONTENT/);

  assert.equal(grokSrv.requests[1].body.messages[0].content, "ROLE_CARD_BETA_SYSTEM");
  assert.doesNotMatch(grokSrv.requests[1].body.messages[1].content, /VAULT_A_CONTENT/);
  assert.match(grokSrv.requests[1].body.messages[1].content, /VAULT_B_CONTENT/);

  // Create an unauthorized Room containing grokA + grokB: must NOT see either Bot's DM history OR private Vault mounts!
  const room = crane.rooms.create([grokA.id, grokB.id], "Grok Boundary Room");
  crane.rooms.post(room.id, `@${grokA.name} please verify @file:secretA.txt`);
  for (let i = 0; i < 40; i++) {
    if (!crane.rooms.isRunning(room.id) && grokSrv.requests.length >= 3) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(grokSrv.requests.length, 3);
  const roomReqMsgs = JSON.stringify(grokSrv.requests[2].body.messages);
  assert.doesNotMatch(roomReqMsgs, /VAULT_A_CONTENT/, "Unauthorized Room must NOT leak grokA DM vault mount");
  assert.doesNotMatch(roomReqMsgs, /grokA standalone reply/, "Room scope must NOT leak grokA standalone DM history");
  assert.equal(crane.bots.getMessages(grokA.id).length, 2, "DM history of grokA stays untouched by Room turns");
  assert.equal(crane.bots.getMessages(grokB.id).length, 2, "DM history of grokB stays untouched by Room turns");
});

function baseUrlFor(port: number) {
  return `http://127.0.0.1:${port}`;
}
