import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fakeModel, tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { ChannelManager, channelSession, parsePairing, type ChannelHost } from "../src/channels/manager.ts";
import type { ChannelAdapter, ChannelHandlers, ApprovalPrompt } from "../src/channels/types.ts";
import type { AnyEvent } from "../src/session.ts";

const TOKEN = "fake-token-for-tests-only-0000";
const wait = async (cond: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };

/** An in-memory chat platform: what the bot posted, edited and finalized. */
function memoryAdapter() {
  const msgs = new Map<string, { chatId: string; text: string; final?: boolean; buttons?: boolean }>();
  let n = 0, h!: ChannelHandlers;
  const a: ChannelAdapter & { h: () => ChannelHandlers; msgs: typeof msgs; token?: string } = {
    kind: "telegram", limits: { maxLen: 4096, minEditMs: 20 }, msgs, h: () => h,
    async connect(x) { h = x; x.onState("connected"); },
    async sendDraft(chatId, text) { const id = String(++n); msgs.set(id, { chatId, text }); return id; },
    async editDraft(_c, id, text) { msgs.get(id)!.text = text; },
    async finalize(_c, id, text) { Object.assign(msgs.get(id)!, { text, final: true }); },
    async askApproval(chatId, p: ApprovalPrompt) { const id = String(++n); msgs.set(id, { chatId, text: `批准？${p.title}`, buttons: true }); return id; },
    async settleApproval(_c, id, _p, outcome) { Object.assign(msgs.get(id)!, { text: outcome, buttons: false }); },
    async close() {},
  };
  return a;
}

test("parsePairing accepts a bare code, /start CODE and /pair CODE only", () => {
  assert.equal(parsePairing("123456"), "123456");
  assert.equal(parsePairing("/start 004211"), "004211");
  assert.equal(parsePairing("/pair 999999"), "999999");
  assert.equal(parsePairing("12345"), null);
  assert.equal(parsePairing("my code is 123456"), null);
  assert.equal(channelSession("ab12", "-100123"), "ch-ab12--100123");
});

test("pairing, then a message streams the role's reply back and finalizes it; token lives only in the secret store", async (t) => {
  const model = await fakeModel([{ text: "你好，我在。这是来自频道的回复。", chunk: 3 }]);
  t.after(() => model.close());
  const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "sk-test-x" }] }]);
  const crane = new Crane({ home, rolesDir });
  const ad = memoryAdapter();
  const host: ChannelHost = {
    roleExists: (id) => crane.agents.has(id), session: (r, s) => crane.session(r, s), isRunning: (r, s) => crane.isRunning(r, s),
    enqueue: (r, s, text) => crane.enqueueMessage(r, s, text, { steer: false }), decide: (id, a) => crane.decide(id, a),
  };
  const mgr = new ChannelManager(home, host, (_k, token) => { ad.token = token; return ad; });
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "telegram", role: "coder", token: TOKEN, name: "我的 TG" });
  await wait(() => !!ad.token);
  assert.equal(ad.token, TOKEN);
  assert.ok(!readFileSync(join(home, "state", "channels.json"), "utf8").includes(TOKEN), "state file holds no token");
  for (const f of readdirSync(join(home, "secrets"))) assert.ok(!readFileSync(join(home, "secrets", f), "utf8").includes(TOKEN), "secret store is encrypted");
  assert.equal(JSON.stringify(mgr.view(c)).includes(TOKEN), false);
  assert.equal(mgr.view(c).hasToken, true);

  // A stranger gets one pairing hint and nothing reaches the role.
  ad.h().onMessage({ chatId: "42", userId: "9", userName: "lin", text: "hi", dm: true });
  await wait(() => ad.msgs.size === 1);
  assert.match([...ad.msgs.values()][0].text, /配对/);
  ad.h().onMessage({ chatId: "42", userId: "9", text: "hi again", dm: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ad.msgs.size, 1, "the hint is not repeated");

  const { code } = mgr.pair(c.id);
  ad.h().onMessage({ chatId: "42", userId: "9", userName: "lin", text: `/start ${code}`, dm: true });
  await wait(() => mgr.get(c.id)!.allow.length === 1);
  assert.equal(mgr.view(c).pairing, null, "the code is single use");

  ad.h().onMessage({ chatId: "42", userId: "9", text: "在吗", dm: true });
  const sid = channelSession(c.id, "42");
  await wait(() => [...ad.msgs.values()].some((m) => m.final && m.text.includes("来自频道")));
  const reply = [...ad.msgs.values()].find((m) => m.final)!;
  assert.equal(reply.text, "你好，我在。这是来自频道的回复。");
  assert.ok(crane.sessions("coder").some((s) => s.id === sid), "the chat became a conversation of the bound role");
});

/** A scriptable host for queue and approval behaviour. */
function fakeHost() {
  const subs = new Set<(e: AnyEvent) => void>();
  const decided: any[] = [], sent: string[] = [];
  let running = false;
  const host: ChannelHost = {
    roleExists: () => true,
    session: () => ({ lastId: 0, subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); } }),
    isRunning: () => running,
    enqueue: (_r, _s, text) => { sent.push(text); return running ? { queued: true, position: 1 } : { started: true }; },
    decide: (id, a) => { decided.push({ id, ...a }); return true; },
  };
  return { host, decided, sent, emit: (e: any) => { for (const f of subs) f(e); }, setRunning: (v: boolean) => { running = v; } };
}

test("messages queue while a reply runs; approvals become buttons and settle with the outcome", async (t) => {
  const { home } = tempHome([]);
  const ad = memoryAdapter(); const fh = fakeHost();
  const mgr = new ChannelManager(home, fh.host, () => ad);
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "telegram", role: "coder", token: TOKEN });
  await wait(() => !!(ad as any).h);
  mgr.get(c.id)!.allow.push({ userId: "9", at: 0 });
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "第一件事", dm: true });
  fh.emit({ type: "user", text: "第一件事" });
  fh.setRunning(true);
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "第二件事", dm: true });
  assert.deepEqual(fh.sent, ["第一件事", "第二件事"]);
  assert.ok([...ad.msgs.values()].some((m) => /排队中/.test(m.text)));

  fh.emit({ type: "tool_call", call: { id: "c1", name: "bash", args: {} }, risk: "exec" });
  await wait(() => [...ad.msgs.values()].some((m) => m.text.includes("正在用 bash")));
  fh.emit({ type: "approval", requestId: "req-1", call: { id: "c1", name: "bash", args: { command: "ls" } }, risk: "exec", resources: [], suggested: [], reason: "" });
  await wait(() => [...ad.msgs.values()].some((m) => m.buttons));
  // Someone not on the allowlist cannot press it.
  ad.h().onAction({ chatId: "42", userId: "666", requestId: "req-1", choice: "once" });
  assert.equal(fh.decided.length, 0);
  ad.h().onAction({ chatId: "42", userId: "9", requestId: "req-1", choice: "always" });
  assert.deepEqual(fh.decided, [{ id: "req-1", allow: true, scope: "always" }]);
  fh.emit({ type: "approval_decision", requestId: "req-1", allow: true, scope: "always" });
  await wait(() => [...ad.msgs.values()].some((m) => m.text === "已设为总是允许" && !m.buttons));
  fh.emit({ type: "delta", text: "做完了" });
  fh.emit({ type: "assistant", text: "做完了" });
  fh.emit({ type: "done", text: "做完了", status: "done" });
  await wait(() => [...ad.msgs.values()].some((m) => m.final && m.text === "做完了"));
});

test("API: add a channel, token never returned, pairing code, remove", async (t) => {
  const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat", accounts: [] }]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  t.after(() => new Promise((r) => server.close(r)));
  const tok = devices.create("test").token;
  const call = (path: string, init: any = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" } });
  const bad = await call("/channels", { method: "POST", body: JSON.stringify({ kind: "telegram", role: "nobody", token: TOKEN }) });
  assert.equal(bad.status, 400);
  const r = await call("/channels", { method: "POST", body: JSON.stringify({ kind: "telegram", role: "coder", token: TOKEN, enabled: false, mode: "final" }) });
  const c = await r.json();
  assert.equal(r.status, 200);
  assert.equal(c.hasToken, true); assert.equal(c.mode, "final"); assert.equal(c.health.state, "off");
  const list = await (await call("/channels")).text();
  assert.ok(!list.includes(TOKEN));
  const p = await (await call(`/channels/${c.id}/pair`, { method: "POST" })).json();
  assert.match(p.code, /^\d{6}$/);
  assert.equal((await call(`/channels/${c.id}`, { method: "DELETE" })).status, 200);
  assert.deepEqual(await (await call("/channels")).json(), []);
});

test("after a restart the channel re-attaches to chats it knows, so a reply started elsewhere still reaches the chat", async (t) => {
  const { home } = tempHome([]);
  const fh = fakeHost();
  const ad1 = memoryAdapter();
  const first = new ChannelManager(home, fh.host, () => ad1);
  const c = first.create({ kind: "telegram", role: "coder", token: TOKEN });
  await wait(() => !!(ad1 as any).h);
  first.get(c.id)!.allow.push({ userId: "9", at: 0 });
  await first.inbound(c.id, { chatId: "-100777", userId: "9", text: "你好", dm: false });
  await first.stopAll();
  assert.deepEqual(JSON.parse(readFileSync(join(home, "state", "channels.json"), "utf8"))[0].chats, ["-100777"]);
  const fh2 = fakeHost(); const ad2 = memoryAdapter();
  const second = new ChannelManager(home, fh2.host, () => ad2);
  t.after(() => second.stopAll());
  await second.startAll();
  fh2.emit({ type: "user", text: "从网页发的" });
  fh2.emit({ type: "assistant", text: "收到" });
  fh2.emit({ type: "done", text: "收到", status: "done" });
  await wait(() => [...ad2.msgs.values()].some((m) => m.chatId === "-100777" && m.final && m.text === "收到"));
});
