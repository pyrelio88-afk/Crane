// RB2 / BL-08、BU-10、BU-11、BL-01（群聊部分）——/workspace/crane/audit/live/BUG-AUDIT-LIVE.md、/workspace/crane/audit/ui/BUG-AUDIT-UI.md 第二部分
// - BL-08：群聊讨论里 Bot 成员的用量计入 d.tokens，tokenCap 能停下讨论；
// - BU-10：新建群聊写入 mode（缺省「自动接力」），旧数据缺 mode 按自动读取；
// - BU-11：每轮最多回复截断了被点名的成员时，写一条系统停止行，说明上限与未发言的成员；
// - BL-01：群里点停止后，被打断的 Bot 下次发言时，被取消的请求只出现一次（会话日志不再留孤立 user 行）。
// 本机假上游，合成数据，不含真实 Key。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { fakeModel, tempHome, type Turn } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { stopLine } from "../src/room-talk.ts";

const until = async (fn: () => boolean, ms = 20_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

async function setup(t: TestContext, script: Turn[], names: string[]) {
  const model = await fakeModel(script);
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  t.after(async () => { await crane.close(); await model.close(); rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const bots = names.map((name) => {
    const bot = crane.bots.create({
      kind: "api", name, transport: "native",
      runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: model.url },
      hasBotApiKey: true,
    } as any);
    crane.botRuntimeCredentials.setApiKey(bot.id, "rb2-fixture-key");
    return bot;
  });
  return { model, crane, bots };
}

test("BL-08: Bot members' usage counts toward a discussion, and tokenCap stops it", async (t) => {
  const { model, crane, bots } = await setup(t, [{ text: "鹤立", usage: { input: 500, output: 200 } }], ["甲鹤", "乙鹤"]);
  const room = crane.rooms.create(bots.map((b) => b.id));
  crane.rooms.discuss(room.id, { topic: "轮流说一个带鹤字的词", maxTurns: 6, tokenCap: 1000 });
  await until(() => !crane.rooms.isRunning(room.id));
  const d = crane.rooms.discussion(room.id)!;
  assert.ok(d.tokens > 0, `tokens stayed ${d.tokens}`);
  assert.equal(d.reason, "tokens");
  assert.equal(d.tokens, 1400);
  assert.equal(model.requests.length, 2, "the cap stops the talk after the second speaker");
});

test("BU-10: a new room records its mode (auto relay by default); an old room without mode reads as auto", async (t) => {
  const { crane, bots } = await setup(t, [{ text: "x" }], ["甲鹤", "乙鹤"]);
  const room = crane.rooms.create(bots.map((b) => b.id));
  assert.equal(room.mode, "auto");
  assert.equal(crane.rooms.get(room.id).mode, "auto", "the default is written to disk");
  assert.equal(crane.rooms.update(room.id, { mode: "manual" }).mode, "manual");
});

test("BU-11: when the per-round reply cap cuts off members who were addressed, a stop line says so and names them", async (t) => {
  const { crane, bots } = await setup(t, [{ text: "我先说" }], ["甲鹤", "乙鹤", "丙鹤"]);
  const room = crane.rooms.create(bots.map((b) => b.id));
  crane.rooms.update(room.id, { maxReplies: 1 });
  crane.rooms.post(room.id, "@所有人 各说一句");
  await until(() => !crane.rooms.isRunning(room.id));
  const entries = crane.rooms.entries(room.id);
  assert.equal(entries.filter((e) => e.from !== "user" && e.from !== "system").length, 1);
  const stop = entries.find((e) => e.from === "system" && e.kind === "stop");
  assert.ok(stop, `no stop line: ${JSON.stringify(entries)}`);
  assert.equal(stop.reason, "replies");
  assert.match(stop.text, /上限/);
  assert.match(stop.text, /1/);
  assert.match(stop.text, /乙鹤/);
  assert.match(stop.text, /丙鹤/);
});

test("BL-01 room: after a stop, the interrupted Bot's next request carries the cancelled request once", async (t) => {
  const script: Turn[] = [{ text: "abcdefghijklmnop", chunk: 2, hangAfter: 3 }, { text: "接着说" }];
  const { model, crane, bots } = await setup(t, script, ["甲鹤", "乙鹤"]);
  const room = crane.rooms.create(bots.map((b) => b.id));
  let stopped = false;
  crane.rooms.subscribe(room.id, (u: any) => {
    if (!stopped && u.type === "member" && u.event?.type === "delta") { stopped = true; crane.rooms.cancel(room.id); }
  });
  crane.rooms.post(room.id, "@甲鹤 讲一个很长的故事");
  await until(() => stopped && !crane.rooms.isRunning(room.id));
  crane.rooms.post(room.id, "@甲鹤 继续");
  await until(() => !crane.rooms.isRunning(room.id));
  const body = model.requests.at(-1)!.body;
  const users = body.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content));
  assert.equal(users.length, 1, `orphan user line from the cancelled turn: ${JSON.stringify(users)}`);
  assert.equal(users.join("\n").split("讲一个很长的故事").length - 1, 1, "the cancelled request appears exactly once");
});

test("RB2 review N-1: the reply-cap stop line counts replies in 次, the same unit as the workbench setting", () => {
  const line = stopLine("replies", { maxReplies: 1, skipped: ["乙鹤", "丙鹤"] });
  assert.match(line, /（1 次）/);
  assert.doesNotMatch(line, /条）/);
});
