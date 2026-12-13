// RB2 / BL-01、BU-09、BL-02、BL-03（/workspace/crane/audit/live/BUG-AUDIT-LIVE.md、/workspace/crane/audit/ui/BUG-AUDIT-UI.md 第二部分）
// 原生 Bot（bot-api 直连）回合的终态与模型上下文：
// - BL-01：停止 / 上游失败的回合不得留在模型上下文里，下一回合的上游 messages 不含被取消或失败的 prompt；
// - BU-09：失败给出可重试的终态（failed_not_accepted），重试按 requestId 幂等；停止保留已流出的部分并标「已取消」；
//          原生 Bot 的重新核对按本地转写判定，不再恒为 uncertain；
// - BL-02：「清空对话」同时清模型上下文（会话日志写截断标记），清空后上游只收到 system + 本条；
// - BL-03：bot-api 回合进用量账本（角色名 bot-<id>），input/output 等于上游 usage。
// 全部用本机假上游（helpers.fakeModel），合成数据，不含任何真实 Key。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { fakeModel, tempHome, readSSE, type Turn } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { SessionLog } from "../src/session.ts";

function release() {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { p, open };
}

function makeBot(crane: Crane, url: string) {
  const bot = crane.bots.create({
    kind: "api",
    name: "RB2 Bot",
    transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: url },
    hasBotApiKey: true,
  } as any);
  crane.botRuntimeCredentials.setApiKey(bot.id, "rb2-fixture-key");
  return bot;
}

function userTexts(body: any): string[] {
  return (body?.messages ?? []).filter((m: any) => m.role === "user").map((m: any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content));
}

async function engine(t: TestContext, script: Turn[]) {
  const model = await fakeModel(script);
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  t.after(async () => { await crane.close(); await model.close(); rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return { model, crane, home: state.home, bot: makeBot(crane, model.url) };
}

async function serve(t: TestContext, script: Turn[]) {
  const model = await fakeModel(script);
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", channels: false, automations: false, recover: false } as any);
  t.after(async () => {
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections?.();
    await closed;
    await crane.close();
    await model.close();
    rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const { token } = devices.create("rb2");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" };
  const base = `http://127.0.0.1:${port}`;
  const bot = makeBot(crane, model.url);
  const api = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(8000) });
  return { model, crane, bot, api, base, headers };
}

test("BL-01 engine: a stopped Bot turn is not replayed — the next upstream request does not carry the cancelled prompt", async (t) => {
  const gate = release();
  const script: Turn[] = [{ text: "1 2 3 4 5 6 7 8 9 10 11 12", chunk: 2, hangAfter: 3 }, { text: "新问题的回答" }];
  const { model, crane, bot } = await engine(t, script);
  const ac = new AbortController();
  let partial = "";
  const first = crane.runStandaloneBotTurn(bot.id, "从1数到300（被停止）", (d) => {
    if (d.type === "text") { partial += d.text; if (!ac.signal.aborted) { ac.abort(); gate.open(); } }
  }, ac.signal).then(() => "resolved", (e) => e);
  await gate.p;
  const outcome = await first;
  assert.notEqual(outcome, "resolved", "a cancelled turn must not resolve as a normal reply");
  assert.ok(partial.length > 0);
  const reply = await crane.runStandaloneBotTurn(bot.id, "新问题");
  assert.equal(reply, "新问题的回答");
  const last = model.requests.at(-1)!.body;
  const users = userTexts(last);
  assert.ok(!users.some((u) => u.includes("从1数到300")), `cancelled prompt replayed upstream: ${JSON.stringify(users)}`);
  assert.equal(users.at(-1), "新问题");
  assert.equal(users.length, 1, "only the new prompt is a user message");
});

test("BL-01 engine: an upstream 500 leaves no orphan user line — the retry / next message is sent once", async (t) => {
  const script: Turn[] = [{ status: 500 }];
  const { model, crane, bot } = await engine(t, script);
  await assert.rejects(crane.runStandaloneBotTurn(bot.id, "会失败的问题"));
  script[0] = { text: "好的" };
  assert.equal(await crane.runStandaloneBotTurn(bot.id, "下一条"), "好的");
  const users = userTexts(model.requests.at(-1)!.body);
  assert.deepEqual(users, ["下一条"], `failed prompt leaked into context: ${JSON.stringify(users)}`);
  assert.equal(crane.bots.getMessages(bot.id).filter((m) => m.text === "会失败的问题").length, 0, "a failed turn is not in the visible transcript either");
});

test("BU-09 engine: a stopped turn keeps the streamed part in the transcript, marked cancelled, with the user line", async (t) => {
  const gate = release();
  const script: Turn[] = [{ text: "abcdefghijklmnop", chunk: 2, hangAfter: 4 }];
  const { crane, bot } = await engine(t, script);
  const ac = new AbortController();
  const run = crane.runStandaloneBotTurn(bot.id, "停止我", (d) => { if (d.type === "text" && !ac.signal.aborted) { ac.abort(); gate.open(); } }, ac.signal).catch((e) => e);
  await gate.p;
  const err: any = await run;
  assert.equal(err?.name, "AbortError");
  assert.equal(err?.cancelled, true);
  assert.ok(typeof err?.partial === "string" && err.partial.length > 0, "the error carries the partial reply");
  const msgs: any[] = crane.bots.getMessages(bot.id);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].type, "user");
  assert.equal(msgs[0].text, "停止我");
  assert.equal(msgs[1].type, "assistant");
  assert.equal(msgs[1].status, "cancelled");
  assert.equal(msgs[1].text, err.partial);
});

test("BL-01 engine: a turn left open by a crash is closed before the next turn and kept out of the context", async (t) => {
  const { model, crane, bot } = await engine(t, [{ text: "ok" }]);
  const path = (crane as any).botMemory(bot.id).sessionPath(`bot-${bot.id}`);
  new SessionLog(path, `bot-${bot.id}`).append({ type: "user", text: "崩溃前的问题" });
  assert.equal(await crane.runStandaloneBotTurn(bot.id, "重启后的问题"), "ok");
  assert.deepEqual(userTexts(model.requests.at(-1)!.body), ["重启后的问题"]);
});

test("BU-09 HTTP: upstream 500 ends failed_not_accepted; retrying the same requestId succeeds once and is idempotent", async (t) => {
  const script: Turn[] = [{ status: 500 }];
  const { model, bot, api } = await serve(t, script);
  const send = () => api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "要重试的消息", requestId: "rb2-req-1" }) });
  const r1 = await send();
  assert.equal(r1.status, 200);
  const ev1 = await readSSE(r1);
  const err = ev1.find((e) => e.type === "error");
  assert.ok(err, JSON.stringify(ev1));
  assert.equal(err.deliveryStatus, "failed_not_accepted");
  const rec1 = await (await api(`/api/bots/${bot.id}/deliveries/rb2-req-1/reconcile`, { method: "POST", body: "{}" })).json();
  assert.equal(rec1.record.status, "failed_not_accepted");
  script[0] = { text: "重试成功" };
  const ev2 = await readSSE(await send());
  assert.equal(ev2.find((e) => e.type === "done")?.text, "重试成功");
  const ev3 = await readSSE(await send());
  assert.equal(ev3.find((e) => e.type === "done")?.text, "重试成功", "a third submit replays the stored result");
  const okRequests = model.requests.filter((r) => userTexts(r.body).includes("要重试的消息"));
  assert.ok(okRequests.length >= 2);
  assert.deepEqual(userTexts(model.requests.at(-1)!.body), ["要重试的消息"], "the failed attempt is not in the retried context");
  const { messages } = await (await api(`/api/bots/${bot.id}/messages`)).json();
  assert.deepEqual(messages.map((m: any) => [m.type, m.text]), [["user", "要重试的消息"], ["assistant", "重试成功"]]);
  assert.equal(messages[0].id, "rb2-req-1", "the user line is keyed by the requestId so a retry can never write it twice");
});

test("BU-09 HTTP: stop ends with done/cancelled, keeps the partial reply, and reconcile answers done", async (t) => {
  const script: Turn[] = [{ text: "abcdefghijklmnopqrstuvwxyz", chunk: 2, hangAfter: 5 }];
  const { bot, api } = await serve(t, script);
  const res = await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "停止测试", requestId: "rb2-req-stop" }) });
  let cancelled = false;
  const events = await readSSE(res, async (e) => {
    if (e.type === "delta" && !cancelled) {
      cancelled = true;
      const c = await api(`/api/bots/${bot.id}/cancel`, { method: "POST", body: "{}" });
      assert.equal(c.status, 200);
      await c.json();
    }
  });
  const done = events.find((e) => e.type === "done");
  assert.ok(done, JSON.stringify(events));
  assert.equal(done.status, "cancelled");
  assert.ok(done.text.length > 0);
  const rec = await (await api(`/api/bots/${bot.id}/deliveries/rb2-req-stop/reconcile`, { method: "POST", body: "{}" })).json();
  assert.equal(rec.record.status, "done");
  assert.equal(rec.record.cancelled, true);
  const { messages } = await (await api(`/api/bots/${bot.id}/messages`)).json();
  assert.equal(messages.length, 2);
  assert.equal(messages[1].status, "cancelled");
  assert.equal(messages[1].text, done.text);
});

test("BU-09 HTTP: a native Bot delivery stuck in accepted (no running turn) reconciles to a definite state, never uncertain", async (t) => {
  const { crane, bot, api } = await serve(t, [{ text: "x" }]);
  const d = crane.botDelivery.start(bot.id, "rb2-orphan", { text: "孤儿" }, { prompt: "孤儿" });
  assert.ok(d.created);
  d.update("accepted");
  const rec = await (await api(`/api/bots/${bot.id}/deliveries/rb2-orphan/reconcile`, { method: "POST", body: "{}" })).json();
  assert.equal(rec.record.status, "failed_not_accepted");
});

test("BL-02 HTTP: clearing the conversation also clears the model context", async (t) => {
  const { model, bot, api } = await serve(t, [{ text: "第一条回答" }, { text: "第二条回答" }]);
  const r1 = await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "清空前的秘密原文", requestId: "rb2-c1" }) });
  await readSSE(r1);
  const del = await api(`/api/bots/${bot.id}/messages`, { method: "DELETE" });
  assert.equal(del.status, 200);
  await del.json();
  const r2 = await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "你记得什么", requestId: "rb2-c2" }) });
  const ev = await readSSE(r2);
  assert.equal(ev.find((e) => e.type === "done")?.text, "第二条回答");
  const body = model.requests.at(-1)!.body;
  const all = JSON.stringify(body.messages);
  assert.ok(!all.includes("清空前的秘密原文"), "cleared user text reached upstream");
  assert.ok(!all.includes("第一条回答"), "cleared assistant text reached upstream");
  assert.deepEqual(body.messages.map((m: any) => m.role), ["system", "user"]);
});

test("BL-02 HTTP: a scoped session clear only resets that session's model context", async (t) => {
  const { model, bot, api } = await serve(t, [{ text: "A1" }, { text: "B1" }, { text: "A2" }]);
  await readSSE(await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "主会话原文", requestId: "rb2-s1" }) }));
  await readSSE(await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "子会话原文", requestId: "rb2-s2", sessionId: "sub1" }) }));
  const del = await api(`/api/bots/${bot.id}/messages?sessionId=sub1`, { method: "DELETE" });
  assert.equal(del.status, 200);
  await del.json();
  await readSSE(await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "主会话追问", requestId: "rb2-s3" }) }));
  assert.deepEqual(userTexts(model.requests.at(-1)!.body), ["主会话原文", "主会话追问"], "the main session keeps its own context");
  // RB2 review S-4: the cleared sub-session really starts over — only its new message goes upstream.
  await readSSE(await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "子会话清空后", requestId: "rb2-s4", sessionId: "sub1" }) }));
  assert.deepEqual(userTexts(model.requests.at(-1)!.body), ["子会话清空后"], "the cleared sub-session carries no earlier context");
});

test("BL-03 engine: a bot-api turn is written to the usage ledger as bot-<id> with the upstream usage", async (t) => {
  const { crane, bot } = await engine(t, [{ text: "计费", usage: { input: 37, output: 11 } }]);
  assert.equal(await crane.runStandaloneBotTurn(bot.id, "记账"), "计费");
  const lines = crane.ledger.lines({ role: `bot-${bot.id}` });
  assert.equal(lines.length, 1, JSON.stringify(crane.ledger.lines({})));
  assert.equal(lines[0].status, "ok");
  assert.equal(lines[0].input, 37);
  assert.equal(lines[0].output, 11);
});

test("BL-03 engine: a Bot over its budget is refused before any upstream request", async (t) => {
  const { model, crane, bot } = await engine(t, [{ text: "x", usage: { input: 600, output: 600 } }, { text: "y" }]);
  crane.bots.update(bot.id, { budget: { dailyTokens: 1000 } } as any);
  assert.equal(await crane.runStandaloneBotTurn(bot.id, "第一次"), "x");
  const before = model.requests.length;
  await assert.rejects(crane.runStandaloneBotTurn(bot.id, "第二次"), /budget/i);
  assert.equal(model.requests.length, before, "no upstream request once the budget is spent");
});

// RB2 review S-1 / S-2 (docs/reviews/RB2-review.md)
function makeAgentBot(crane: Crane, url: string) {
  const bot = crane.bots.create({
    kind: "api",
    name: "RB2 Agent Bot",
    transport: "native",
    runtimeBinding: { mode: "agent", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: url },
    hasBotApiKey: true,
  } as any);
  crane.botRuntimeCredentials.setApiKey(bot.id, "rb2-fixture-key");
  return bot;
}

test("Stopping one Bot approval publishes its removal once and keeps the sibling session pending", { timeout: 8000 }, async (t) => {
  const write = (path: string) => ({ tools: [{ name: "write_file", args: { path, content: "pending" } }] });
  const { crane, model } = await engine(t, [write("one.txt"), write("two.txt")]);
  const bot = makeAgentBot(crane, model.url);
  const updates: unknown[] = [];
  const off = crane.onEvent((type, data) => {
    if (type === "approval_updated") updates.push([data.botId, data.roleId, data.sessionId, data.pendingApprovals, crane.pendingApprovals().length]);
  });
  t.after(off);
  const start = async () => {
    const ac = new AbortController();
    const { id, scope } = crane.bots.createSession(bot.id);
    const ready = release();
    const run = crane.runStandaloneBotTurn(bot.id, "保存便签", undefined, ac.signal, {
      sessionId: id, scope,
      emit: () => { if (crane.pendingApprovals().some((p) => p.sessionId === id)) ready.open(); },
    });
    t.after(() => ac.abort());
    await Promise.race([ready.p, run]);
    assert.ok(crane.pendingApprovals().some((p) => p.sessionId === id));
    return { id, ac, run };
  };
  const a = await start();
  const b = await start();
  const sibling = crane.pendingApprovals().filter((p) => p.sessionId === b.id);
  a.ac.abort();
  await assert.rejects(a.run, { name: "AbortError", cancelled: true });
  assert.deepEqual(crane.pendingApprovals(), sibling);
  b.ac.abort();
  await assert.rejects(b.run, { name: "AbortError", cancelled: true });
  assert.deepEqual(crane.pendingApprovals(), []);
  const event = (session: string, size: number) => [bot.id, `bot-${bot.id}`, session, size, size];
  assert.deepEqual(updates, [event(a.id, 1), event(b.id, 2), event(a.id, 1), event(b.id, 0)]);
  assert.equal(model.requests.length, 2);
});

test("Stop during the Bot wait callback must not announce the removed request twice", async (t) => {
  const { crane, model } = await engine(t, [{ tools: [{ name: "write_file", args: { path: "one.txt", content: "pending" } }] }]);
  const bot = makeAgentBot(crane, model.url);
  const ac = new AbortController();
  const sizes: unknown[] = [];
  t.after(crane.onEvent((type, data) => { if (type === "approval_updated") sizes.push(data.pendingApprovals); }));
  const run = crane.runStandaloneBotTurn(bot.id, "保存便签", undefined, ac.signal, {
    emit: () => { if (crane.pendingApprovals().length) ac.abort(); },
  });
  await assert.rejects(run, { name: "AbortError", cancelled: true });
  assert.deepEqual(crane.pendingApprovals(), []);
  assert.deepEqual(sizes, [0]);
});

test("S-1 engine: an agent-mode turn that already ran a tool and then fails is not marked retryable (no tool replay)", async (t) => {
  const { model, crane } = await engine(t, [{ tools: [{ name: "list_dir", args: { path: "." } }] }, { status: 500 }]);
  const bot = makeAgentBot(crane, model.url);
  const err: any = await crane.runStandaloneBotTurn(bot.id, "列一下目录然后失败").then(() => null, (e) => e);
  assert.ok(err, "the turn fails");
  assert.ok(model.requests.length >= 2, "the tool step ran before the failure");
  assert.notEqual(err.notAccepted, true, "a turn that already executed a tool must not be offered as a plain retry");
});

test("S-1 engine: an agent-mode turn that fails before any tool result is still retryable", async (t) => {
  const { model, crane } = await engine(t, [{ status: 500 }]);
  const bot = makeAgentBot(crane, model.url);
  const err: any = await crane.runStandaloneBotTurn(bot.id, "直接失败").then(() => null, (e) => e);
  assert.ok(err, "the turn fails");
  assert.equal(err.notAccepted, true, "nothing ran this turn, so a retry cannot repeat anything");
});

test("S-1 HTTP: agent-mode tool step then upstream 500 does not end failed_not_accepted", async (t) => {
  const { model, crane, api } = await serve(t, [{ tools: [{ name: "list_dir", args: { path: "." } }] }, { status: 500 }]);
  const bot = makeAgentBot(crane, model.url);
  const ev = await readSSE(await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "工具后失败", requestId: "rb2-s1-http" }) }));
  const err = ev.find((e) => e.type === "error");
  assert.ok(err, JSON.stringify(ev));
  assert.notEqual(err.deliveryStatus, "failed_not_accepted", "the UI must not offer a retry that would replay the tool step");
  const rec = await (await api(`/api/bots/${bot.id}/deliveries/rb2-s1-http/reconcile`, { method: "POST", body: "{}" })).json();
  assert.notEqual(rec.record.status, "failed_not_accepted", "re-checking must not turn it into a retry either");
});

// RB2 快审 S-1′：工具之后的上游失败若状态码在 definitelyNotAccepted 白名单里（429/503/400），或连接被断，也不得判 failed_not_accepted。
for (const [label, fail] of [["429", { status: 429 }], ["503", { status: 503 }], ["400", { status: 400 }], ["socket drop", { text: "x", dropAfter: 0 }]] as [string, Turn][]) {
  test(`S-1′ HTTP: agent-mode tool step then upstream ${label} does not end failed_not_accepted`, async (t) => {
    const { model, crane, api } = await serve(t, [{ tools: [{ name: "list_dir", args: { path: "." } }] }, fail]);
    const bot = makeAgentBot(crane, model.url);
    const rid = `rb2-s1b-${label.replace(/\W/g, "")}`;
    const ev = await readSSE(await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: `工具后${label}`, requestId: rid }) }));
    const err = ev.find((e) => e.type === "error");
    assert.ok(err, JSON.stringify(ev));
    assert.ok(model.requests.length >= 2, "the tool step ran before the failure");
    assert.notEqual(err.deliveryStatus, "failed_not_accepted", `after a tool step an upstream ${label} must not be offered as a plain retry`);
    const rec = await (await api(`/api/bots/${bot.id}/deliveries/${rid}/reconcile`, { method: "POST", body: "{}" })).json();
    assert.notEqual(rec.record.status, "failed_not_accepted", "re-checking must not turn it into a retry either");
  });
}

test("S-1 HTTP: reconciling an owned delivery left uncertain (no reply in the transcript) keeps it uncertain, never retryable", async (t) => {
  const { crane, bot, api } = await serve(t, [{ text: "x" }]);
  const d = crane.botDelivery.start(bot.id, "rb2-s1-uncertain", { text: "工具跑过的回合" }, { prompt: "工具跑过的回合" });
  assert.ok(d.created);
  d.update("uncertain", undefined, "upstream 500 after a tool step");
  const rec = await (await api(`/api/bots/${bot.id}/deliveries/rb2-s1-uncertain/reconcile`, { method: "POST", body: "{}" })).json();
  assert.equal(rec.record.status, "uncertain");
});

test("S-2 HTTP: a delivery written before RB2 (random transcript ids) that already succeeded reconciles to done via the baseline match", async (t) => {
  const { crane, bot, api } = await serve(t, [{ text: "x" }]);
  const d = crane.botDelivery.start(bot.id, "rb2-legacy", { text: "升级前的消息" }, { prompt: "升级前的消息", baselineCount: 0 });
  assert.ok(d.created);
  d.update("accepted");
  crane.bots.appendMessages(bot.id, [{ type: "user", text: "升级前的消息" }, { type: "assistant", text: "升级前的回复" }] as any);
  assert.notEqual(String(crane.bots.getMessages(bot.id)[0].id), "rb2-legacy", "the fixture rows use the old random ids");
  const rec = await (await api(`/api/bots/${bot.id}/deliveries/rb2-legacy/reconcile`, { method: "POST", body: "{}" })).json();
  assert.equal(rec.record.status, "done", "a turn that already succeeded must not be offered for a (billed) resend");
  assert.equal(rec.record.text, "升级前的回复");
});

// RB2 review N-4 / N-5 / N-6 (docs/reviews/RB2-review.md)
test("N-4 HTTP: when the model context cannot be cleared, the transcript is left as it was and the error says so", async (t) => {
  const { crane, bot, api } = await serve(t, [{ text: "回答" }]);
  await readSSE(await api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "要保留的原文", requestId: "rb2-n4" }) }));
  (crane as any).clearBotContext = () => { throw new Error("session log damaged"); };
  const del = await api(`/api/bots/${bot.id}/messages`, { method: "DELETE" });
  assert.equal(del.status, 500);
  const body = await del.json();
  const { messages } = await (await api(`/api/bots/${bot.id}/messages`)).json();
  assert.deepEqual(messages.map((m: any) => m.text), ["要保留的原文", "回答"], "a half-done clear must not empty the transcript");
  assert.match(String(body.error), /上下文/);
});

test("N-5 engine: an invalid budget is refused before any other field of the same update is applied", async (t) => {
  const { crane, bot } = await engine(t, [{ text: "x" }]);
  assert.throws(() => crane.bots.update(bot.id, { name: "改过的名字", description: "改过的描述", budget: { dailyTokens: -1 } } as any), /budget/);
  const after = crane.bots.get(bot.id)!;
  assert.equal(after.name, "RB2 Bot", "the 400 left the record unchanged in memory");
  assert.notEqual(after.description, "改过的描述");
});

test("N-6 engine: compacting after a context reset does not carry an empty \"summary before this part\" section", async (t) => {
  process.env.RB2_N6_KEY = "sk-synthetic-not-real";
  const model = await fakeModel([{ text: "a1" }, { text: "a2" }, { text: "a3" }, { text: "a4" }, { text: "SUM" }]);
  const state = tempHome([{ id: "r", name: "R", persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "RB2_N6_KEY" }] }]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  t.after(async () => { await crane.close(); await model.close(); rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  await crane.send("r", "s", "u1");
  await crane.send("r", "s", "u2");
  const log = crane.session("r", "s");
  log.append({ type: "compaction", summary: "", keepFrom: log.lastId + 1, coveredUpTo: log.lastId, tokensBefore: 0, tokensAfter: 0, window: 0, by: "manual", reset: true } as any);
  await crane.send("r", "s", "u3");
  await crane.send("r", "s", "u4");
  const out = await crane.compact("r", "s");
  assert.equal(out.compacted, true);
  const prompt = String(model.requests.at(-1)!.body.messages.at(-1).content);
  assert.match(prompt, /USER: u3/);
  assert.doesNotMatch(prompt, /Summary of the conversation before this part/, "a reset has no earlier summary to carry");
});
