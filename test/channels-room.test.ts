import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeModel, tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { ChannelManager, boundRoom, type ChannelHost } from "../src/channels/manager.ts";
import type { ChannelAdapter, ChannelHandlers, ApprovalPrompt } from "../src/channels/types.ts";

const TOKEN = "fake-token-for-tests-only-0000";
const wait = async (cond: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };
function memoryAdapter() {
  const msgs = new Map<string, { chatId: string; text: string; final?: boolean; buttons?: boolean; edits: number }>();
  let n = 0, h!: ChannelHandlers;
  const a: ChannelAdapter & { h: () => ChannelHandlers; msgs: typeof msgs } = {
    kind: "telegram", limits: { maxLen: 4096, minEditMs: 5 }, msgs, h: () => h,
    async connect(x) { h = x; x.onState("connected"); },
    async sendDraft(chatId, text) { const id = String(++n); msgs.set(id, { chatId, text, edits: 0 }); return id; },
    async editDraft(_c, id, text) { const m = msgs.get(id)!; m.text = text; m.edits++; },
    async finalize(_c, id, text) { Object.assign(msgs.get(id)!, { text, final: true }); },
    async askApproval(chatId, p: ApprovalPrompt) { const id = String(++n); msgs.set(id, { chatId, text: `批准？${p.title}`, buttons: true, edits: 0 }); return id; },
    async settleApproval(_c, id, _p, outcome) { Object.assign(msgs.get(id)!, { text: outcome, buttons: false }); },
    async close() {},
  };
  return a;
}
const role = (id: string, name: string, url: string) => ({ id, name, persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKey: "sk-test-x" }] });
function hostFor(crane: Crane): ChannelHost {
  return {
    roleExists: (id) => crane.agents.has(id), session: (r, s) => crane.session(r, s), isRunning: (r, s) => crane.isRunning(r, s),
    enqueue: (r, s, text) => crane.enqueueMessage(r, s, text, { steer: false }), decide: (id, a) => crane.decide(id, a),
    rooms: {
      exists: (id) => { try { crane.rooms.get(id); return true; } catch { return false; } },
      subscribe: (id, fn) => crane.rooms.subscribe(id, fn), post: (id, text) => crane.rooms.post(id, text),
      isRunning: (id) => crane.rooms.isRunning(id), roleName: (id) => crane.rooms.roleName(id),
    },
  };
}

test("a channel bound to a group: members answer in the chat, each reply its own streamed message headed 「甲 → 乙」", async (t) => {
  assert.equal(boundRoom("room:r1-ab"), "r1-ab"); assert.equal(boundRoom("coder"), null);
  const model = await fakeModel([{ text: "@文书 你看这样写可以吗？我把第二节重写了。", chunk: 2 }, { text: "可以，引用格式也对。" }]);
  t.after(() => model.close());
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  const room = crane.rooms.create(["coder", "writer"]);
  const ad = memoryAdapter();
  const mgr = new ChannelManager(home, hostFor(crane), () => ad);
  t.after(() => mgr.stopAll());
  assert.throws(() => mgr.create({ kind: "telegram", role: "room:nope", token: TOKEN }), /room:<group id>/);
  const c = mgr.create({ kind: "telegram", role: `room:${room.id}`, token: TOKEN });
  await wait(() => !!(ad as any).h);
  mgr.get(c.id)!.allow.push({ userId: "9", at: 0 });
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "@码匠 改一下第二节", dm: false });
  await wait(() => !crane.rooms.isRunning(room.id) && [...ad.msgs.values()].filter((m) => m.final).length === 2);
  const finals = [...ad.msgs.values()].filter((m) => m.final).map((m) => m.text);
  assert.deepEqual(finals, ["【码匠 → 文书】\n@文书 你看这样写可以吗？我把第二节重写了。", "【文书 → 码匠】\n可以，引用格式也对。"]);
  assert.ok([...ad.msgs.values()].some((m) => m.edits > 0), "replies stream by editing in place");
  assert.equal(crane.rooms.entries(room.id)[0].text, "@码匠 改一下第二节", "the chat's words went into the group");
});

test("group channel: a discussion streams turn by turn with its topic and stop line; chat messages interject; messages wait while a turn runs", async (t) => {
  const model = await fakeModel([
    { text: "我主张先做桌面端，大屏写作效率高。" },
    { text: "移动端新用户更多，应该先做移动端。", stallMs: 300 },
    { text: "@码匠 用户说要看数据：七成新用户来自手机。" },
    { text: "(pass)" },
    { text: "普通的一轮", stallMs: 300 },
    { text: "排队的那条也答了" },
  ]);
  t.after(() => model.close());
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  const room = crane.rooms.create(["coder", "writer"]);
  const ad = memoryAdapter();
  const mgr = new ChannelManager(home, hostFor(crane), () => ad);
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "telegram", role: `room:${room.id}`, token: TOKEN });
  await wait(() => !!(ad as any).h);
  mgr.get(c.id)!.allow.push({ userId: "9", at: 0 });
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "在吗", dm: true }); // attaches the chat (coder answers "我主张…")
  await wait(() => !crane.rooms.isRunning(room.id));
  crane.rooms.discuss(room.id, { topic: "先做哪一端", maxTurns: 3 });
  await wait(() => model.requests.length === 2);
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "要看数据", dm: true }); // an interjection, not a queue
  await wait(() => !crane.rooms.isRunning(room.id));
  const texts = () => [...ad.msgs.values()].map((m) => m.text);
  await wait(() => texts().some((x) => /^· /.test(x)));
  assert.ok(texts().includes("【讨论】先做哪一端"));
  assert.ok(texts().includes("【码匠】没有补充。"), "a pass is one quiet line");
  assert.ok(texts().some((x) => x.startsWith("【文书 → 码匠】\n@码匠 用户说要看数据")), "the interjection reached the next speaker, who hands it on");
  assert.ok(texts().includes("· 到了轮数上限（3 轮），讨论停下。"));
  assert.ok(crane.rooms.entries(room.id).some((e) => e.from === "user" && e.text === "要看数据" && e.discussion), "the chat message joined the discussion");

  // an ordinary group turn: a second chat message waits, then goes in when the turn ends
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "@码匠 再来一轮", dm: true });
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "补充一句", dm: true });
  assert.ok(texts().some((x) => /排队中（前面还有 0 条）/.test(x)));
  await wait(() => crane.rooms.entries(room.id).some((e) => e.text === "补充一句"));
  await wait(() => !crane.rooms.isRunning(room.id) && texts().some((x) => x.includes("排队的那条也答了")));
});
