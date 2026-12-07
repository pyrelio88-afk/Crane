import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.DS_KEY = "sk-ds";
const role = (id: string, name: string, url: string) => ({
  id, name, persona: `你是${name}`, runtime: "chat",
  accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "DS_KEY" }],
});
const until = async (fn: () => boolean, ms = 20_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};
async function setup(t: any, script: any[], n = 2) {
  const model = await fakeModel(script);
  const all = [role("a", "甲", model.url), role("b", "乙", model.url), role("c", "丙", model.url)].slice(0, n);
  const { home, rolesDir } = tempHome(all);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const room = crane.rooms.create(all.map((r) => r.id));
  return { model, crane, room };
}

test("discussion: members take turns on the topic, each answering the last speaker, until the turn cap", async (t) => {
  const { model, crane, room } = await setup(t, [
    { text: "我主张先做移动端，用户主要在手机上。" },
    { text: "桌面端的付费转化更高，应该先做桌面。" },
    { text: "可以先做移动端的只读版本，再补桌面。" },
    { text: "这个折中可以接受，但支付流程要放桌面。" },
  ]);
  const seen: any[] = [];
  crane.rooms.subscribe(room.id, (u: any) => seen.push(u));
  const d = crane.rooms.discuss(room.id, { topic: "先做移动端还是桌面端？", maxTurns: 4 });
  assert.equal(d.state, "running");
  assert.throws(() => crane.rooms.discuss(room.id, { topic: "again" }), /still answering/);
  await until(() => !crane.rooms.isRunning(room.id));
  const log = crane.rooms.entries(room.id);
  assert.deepEqual(log.map((e) => [e.from, e.to]), [
    ["user", ["a", "b"]], ["a", ["b"]], ["b", ["a"]], ["a", ["b"]], ["b", ["a"]], ["system", undefined],
  ]);
  assert.equal(log[0].kind, "topic");
  assert.equal(typeof log[0].maxTurns, "number", "the topic entry carries the turn cap for the opening rule");
  assert.deepEqual([log.at(-1)!.kind, log.at(-1)!.reason], ["stop", "turns"]);
  assert.match(log.at(-1)!.text, /4 轮/);
  const done = crane.rooms.discussion(room.id)!;
  assert.deepEqual([done.state, done.reason, done.turn, done.tokens], ["done", "turns", 4, 8], "tokens are summed from each reply's usage");
  const p2 = model.requests[1].body.messages.at(-1).content;
  assert.match(p2, /^\[讨论「先做移动端还是桌面端？」· 第 2\/4 轮/);
  assert.match(p2, /甲（对你）：我主张先做移动端/);
  assert.ok(seen.some((u) => u.type === "member" && u.role === "b" && u.event.type === "delta"), "turns stream");
  assert.ok(seen.some((u) => u.type === "speaking" && u.role === "b" && u.to[0] === "a"));
  assert.equal(crane.rooms.get(room.id).discussion!.reason, "turns", "the last discussion is kept with the group");
});

test("discussion: stop conditions — everyone agrees, a conclusion, or a round of nothing new", async (t) => {
  {
    const { crane, room } = await setup(t, [{ text: "用方案 B，回滚成本最低。【同意】" }, { text: "认可方案 B。【同意】" }, { text: "多余" }]);
    crane.rooms.discuss(room.id, { topic: "选哪个方案", stop: "agree" });
    await until(() => !crane.rooms.isRunning(room.id));
    assert.equal(crane.rooms.discussion(room.id)!.reason, "agree");
    assert.equal(crane.rooms.entries(room.id).filter((e) => e.from !== "system" && e.from !== "user").length, 2);
  }
  {
    const { crane, room } = await setup(t, [{ text: "数据不够，先补调查。" }, { text: "【结论】先补 50 份问卷再决定。" }]);
    crane.rooms.discuss(room.id, { topic: "要不要改价", stop: "concluded" });
    await until(() => !crane.rooms.isRunning(room.id));
    const last = crane.rooms.entries(room.id).at(-1)!;
    assert.deepEqual([last.reason, last.text], ["concluded", "乙给出了结论，讨论结束。"]);
  }
  {
    const { crane, room } = await setup(t, [{ text: "(pass)" }, { text: "(pass)" }]);
    crane.rooms.discuss(room.id, { topic: "还有补充吗" });
    await until(() => !crane.rooms.isRunning(room.id));
    assert.equal(crane.rooms.discussion(room.id)!.reason, "quiet");
  }
});

test("discussion guardrails: repeated content, ping-pong and the token cap each stop it with a reason", async (t) => {
  {
    const { crane, room } = await setup(t, [{ text: "我坚持认为应该先重构数据层再加功能" }, { text: "加功能更要紧，客户在等" }, { text: "我坚持认为应该先重构数据层再加功能。" }, { text: "x" }]);
    crane.rooms.discuss(room.id, { topic: "重构还是加功能", maxTurns: 10 });
    await until(() => !crane.rooms.isRunning(room.id));
    const last = crane.rooms.entries(room.id).at(-1)!;
    assert.deepEqual([last.reason, last.text], ["loop", "甲的内容在重复，没有新进展，已停下。"]);
  }
  {
    const { crane, room } = await setup(t, [
      { text: "我认为应该先上线再优化性能问题" }, { text: "不行，必须先把性能问题解决掉" },
      { text: "我还是认为应该先上线再优化性能" }, { text: "不行，一定要先把性能问题解决" }, { text: "x" },
    ]);
    crane.rooms.discuss(room.id, { topic: "先上线吗", maxTurns: 10 });
    await until(() => !crane.rooms.isRunning(room.id));
    assert.equal(crane.rooms.discussion(room.id)!.reason, "pingpong");
  }
  {
    const { crane, room, model } = await setup(t, [{ text: "第一点", usage: { input: 800, output: 400 } }, { text: "第二点", usage: { input: 900, output: 300 } }, { text: "第三点" }]);
    crane.rooms.discuss(room.id, { topic: "成本", maxTurns: 10, tokenCap: 2000 });
    await until(() => !crane.rooms.isRunning(room.id));
    const d = crane.rooms.discussion(room.id)!;
    assert.deepEqual([d.reason, d.tokens, model.requests.length], ["tokens", 2400, 2]);
    assert.match(crane.rooms.entries(room.id).at(-1)!.text, /2000 tokens/);
  }
});

test("discussion controls: pause after the speaker, interject with an @mention, resume, stop mid-reply", async (t) => {
  const { model, crane, room } = await setup(t, [
    { text: "甲先说：我们从需求讲起。", stallMs: 250 },
    { text: "丙回应用户：好的，我先说风险。" },
    { text: "乙在说很长的话……", stallMs: 2000 },
  ], 3);
  crane.rooms.discuss(room.id, { topic: "新版本规划", maxTurns: 10 });
  await until(() => model.requests.length === 1);
  assert.equal(crane.rooms.control(room.id, "pause"), true);
  assert.equal(crane.rooms.control(room.id, "pause"), false, "already paused");
  await until(() => crane.rooms.entries(room.id).some((e) => e.from === "a"));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(model.requests.length, 1, "paused: nobody else speaks");
  assert.equal(crane.rooms.discussion(room.id)!.state, "paused");
  const r = crane.rooms.post(room.id, "@丙 你先讲讲风险");
  assert.equal(r.interjected, true, "a message during a discussion is an interjection, not a 409");
  crane.rooms.control(room.id, "resume");
  await until(() => crane.rooms.entries(room.id).some((e) => e.from === "c"));
  const c = crane.rooms.entries(room.id).find((e) => e.from === "c")!;
  assert.deepEqual(c.to, ["user"], "the mentioned member answers the user first");
  assert.match(model.requests[1].body.messages.at(-1).content, /用户：@丙 你先讲讲风险/);
  await until(() => model.requests.length === 3);
  assert.equal(crane.rooms.control(room.id, "stop"), true);
  await until(() => !crane.rooms.isRunning(room.id));
  assert.equal(crane.rooms.discussion(room.id)!.reason, "user");
  assert.equal(crane.rooms.entries(room.id).at(-1)!.text, "你停止了讨论。");
  assert.equal(crane.rooms.control(room.id, "stop"), false, "nothing to stop any more");
});

test("discussion API: validation, start, controls and the event stream's state line", async () => {
  const model = await fakeModel([{ text: "一" }, { text: "二" }]);
  const { home, rolesDir } = tempHome([role("a", "甲", model.url), role("b", "乙", model.url), role("c", "丙", model.url)]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false });
  const { code } = devices.createPairing();
  const { token } = await (await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", body: JSON.stringify({ code, name: "t" }) })).json();
  const api = (p: string, o: any = {}) => fetch(`http://127.0.0.1:${port}/api${p}`, { ...o, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
  const room = await (await api("/rooms", { method: "POST", body: JSON.stringify({ members: ["a", "b"] }) })).json();
  const start = (b: any) => api(`/rooms/${room.id}/discussion`, { method: "POST", body: JSON.stringify(b) });
  assert.equal((await start({ topic: "" })).status, 400);
  assert.equal((await start({ topic: "x", members: ["a", "c"] })).status, 400, "members must be in the group");
  assert.equal((await start({ topic: "x", maxTurns: 1 })).status, 400);
  assert.equal((await start({ topic: "x", maxTurns: 41 })).status, 400);
  assert.equal((await start({ topic: "x", stop: "never" })).status, 400);
  assert.equal((await start({ topic: "x", tokenCap: 10 })).status, 400);
  assert.equal((await api(`/rooms/${room.id}/discussion/pause`, { method: "POST" })).status, 409, "nothing to pause");
  assert.equal(await (await api(`/rooms/${room.id}/discussion`)).json(), null);
  const d = await (await start({ topic: "命名", maxTurns: 2 })).json();
  assert.equal(d.maxTurns, 2);
  await new Promise((r) => setTimeout(r, 20));
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}/events?since=0`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  const reader = res.body!.getReader(); let buf = "";
  while (!/"type":"discussion"/.test(buf)) buf += new TextDecoder().decode((await reader.read()).value);
  ac.abort();
  await until(() => !crane.rooms.isRunning(room.id));
  const got = await (await api(`/rooms/${room.id}`)).json();
  assert.equal(got.discussion.reason, "turns");
  server.close(); await crane.close(); await model.close();
});
