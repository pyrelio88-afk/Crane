import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.RM_KEY = "sk-rm";
const role = (id: string, name: string, url: string) => ({
  id, name, persona: `你是${name}`, runtime: "chat",
  accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "RM_KEY" }],
});
const until = async (fn: () => boolean, ms = 30_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

test("rooms: @mentions route, members answer in turn and each sees what was said since it last spoke", async (t) => {
  const model = await fakeModel([{ text: "我来写代码" }, { text: "我来查文献" }, { text: "好的，接着改" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url), role("chat", "小鹤", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  assert.throws(() => crane.rooms.create(["coder"]), /at least two/);
  const room = crane.rooms.create(["coder", "writer", "nobody"]);
  assert.deepEqual(room.members, ["coder", "writer"], "unknown roles are dropped");
  assert.equal(room.title, "码匠、文书");

  assert.deepEqual(crane.rooms.targets(room, "大家好"), ["coder"], "no mention → first member");
  assert.deepEqual(crane.rooms.targets(room, "@文书 查一下，@coder 也看看"), ["writer", "coder"], "names and ids, in mention order");
  assert.deepEqual(crane.rooms.targets(room, "@所有人 开工"), ["coder", "writer"]);

  const seen: any[] = [];
  crane.rooms.subscribe(room.id, (u) => seen.push(u));
  const r = crane.rooms.post(room.id, "@所有人 开工");
  assert.deepEqual(r.targets, ["coder", "writer"]);
  assert.throws(() => crane.rooms.post(room.id, "再来"), /still answering/);
  await until(() => !crane.rooms.isRunning(room.id));

  const log = crane.rooms.entries(room.id);
  assert.deepEqual(log.map((e) => [e.from, e.text]), [["user", "@所有人 开工"], ["coder", "我来写代码"], ["writer", "我来查文献"]]);
  // the writer was told what the coder said in the same round
  const writerPrompt = model.requests[1].body.messages.at(-1).content;
  assert.match(writerPrompt, /群聊「码匠、文书」/);
  assert.match(writerPrompt, /码匠：我来写代码/);
  assert.ok(seen.some((u) => u.type === "member" && u.role === "coder" && u.event.type === "delta"), "member tokens are forwarded live");

  // no mention → the last speaker (writer) answers; it only gets lines since it last spoke
  crane.rooms.post(room.id, "继续");
  await until(() => !crane.rooms.isRunning(room.id));
  assert.equal(crane.rooms.entries(room.id).at(-1)!.from, "writer");
  const p3 = model.requests[2].body.messages.at(-1).content;
  assert.match(p3, /用户：继续/);
  assert.doesNotMatch(p3, /开工/, "older lines already answered are not repeated");
  await model.close();
});

test("rooms identify unavailable members and never run a Bot on its linked Code credentials", async (t) => {
  const model = await fakeModel([{ text: "仍在线的成员回复" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const noCompute = crane.bots.create({ name: "未配置", transport: "native", roleId: "coder" });
  const removed = crane.bots.create({ name: "已移除", transport: "native" });
  const room = crane.rooms.create([removed.id, noCompute.id, "coder"]);
  crane.bots.remove(removed.id);
  assert.deepEqual(crane.rooms.post(room.id, "@所有人 继续").targets, [removed.id, noCompute.id, "coder"]);
  await until(() => !crane.rooms.isRunning(room.id));
  const entries = crane.rooms.entries(room.id).slice(1);
  assert.deepEqual(entries.map(({ from, status }) => [from, status]), [[removed.id, "error"], [noCompute.id, "error"], ["coder", "done"]]);
  assert.match(entries[0].text, /该成员已不可用/);
  // botflows: the line names the Bot and what it misses, and carries the issue the room UI turns into 去配置
  assert.match(entries[1].text, /「未配置」还没有配置模型或连接端点/);
  assert.deepEqual(entries[1].issue, { botId: noCompute.id, missing: "model" });
  assert.equal(model.requests.length, 1);
  assert.doesNotMatch(model.requests[0].body.messages.at(-1).content, /该成员已不可用|还没有配置模型或连接端点/);
});

test("threads API lists direct chats and rooms together, with pinned / settled flags", async () => {
  const model = await fakeModel([{ text: "嗨" }, { text: "一" }, { text: "二" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  await crane.send("coder", "s1", "你好");
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false });
  const { code } = devices.createPairing();
  const { token } = await (await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", body: JSON.stringify({ code, name: "t" }) })).json();
  const api = (p: string, o: any = {}) => fetch(`http://127.0.0.1:${port}/api${p}`, { ...o, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });

  const room = await (await api("/rooms", { method: "POST", body: JSON.stringify({ members: ["coder", "writer"] }) })).json();
  await (await api(`/rooms/${room.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@所有人 报到" }) })).json();
  await until(() => !crane.rooms.isRunning(room.id));
  const ev = await (await api(`/rooms/${room.id}/events?since=0&stream=0`)).json();
  assert.deepEqual(ev.entries.map((e: any) => e.from), ["user", "coder", "writer"]);

  let threads = await (await api("/threads")).json();
  assert.deepEqual(threads.map((t: any) => t.kind).sort(), ["dm", "room"], "the members' room sessions are not listed as direct chats");
  const dm = threads.find((t: any) => t.kind === "dm");
  assert.equal(dm.key, "coder/s1");
  assert.equal((await api("/threads/flags", { method: "POST", body: JSON.stringify({ key: "../x" }) })).status, 400);
  await api("/threads/flags", { method: "POST", body: JSON.stringify({ key: dm.key, settled: true }) });
  await api("/threads/flags", { method: "POST", body: JSON.stringify({ key: `room/${room.id}`, pinned: true }) });
  threads = await (await api("/threads")).json();
  assert.equal(threads.find((t: any) => t.kind === "dm").settled, true);
  assert.equal(threads.find((t: any) => t.kind === "room").pinned, true);
  await api("/threads/flags", { method: "POST", body: JSON.stringify({ key: dm.key, section: "  工作   项目 " }) });
  assert.equal((await api("/threads/flags", { method: "POST", body: JSON.stringify({ key: dm.key, section: 5 }) })).status, 400);
  threads = await (await api("/threads")).json();
  assert.equal(threads.find((t: any) => t.kind === "dm").section, "工作 项目", "sections are tidied and kept with the flags");
  assert.equal(threads.find((t: any) => t.kind === "dm").settled, true, "a section change leaves the other flags alone");
  await api("/threads/flags", { method: "POST", body: JSON.stringify({ key: dm.key, section: "" }) });
  assert.equal((await (await api("/threads")).json()).find((t: any) => t.kind === "dm").section, undefined);
  assert.equal((await api("/rooms/../etc")).status, 404);
  server.close();
  await model.close();
});

test("rooms: a round cancelled and immediately replaced never runs on into, or ends, the new round", async (t) => {
  const model = await fakeModel([{ text: "慢慢写", stallMs: 400 }, { text: "文书接上" }, { text: "多余" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const room = crane.rooms.create(["coder", "writer"]);
  const rounds: { running: boolean; queue: string[] }[] = [];
  crane.rooms.subscribe(room.id, (u: any) => { if (u.type === "round") rounds.push({ running: u.running, queue: u.queue }); });
  crane.rooms.post(room.id, "@所有人 开工");
  await until(() => model.requests.length >= 1);
  assert.equal(crane.rooms.cancel(room.id), true);
  crane.rooms.post(room.id, "@文书 你来"); // the old round is still unwinding
  await until(() => !crane.rooms.isRunning(room.id));
  await new Promise((r) => setTimeout(r, 100));
  const from = crane.rooms.entries(room.id).filter((e) => e.from !== "user").map((e) => e.from);
  assert.deepEqual(from.filter((f) => f === "writer"), ["writer"], "the writer answered once — the cancelled round did not run on");
  assert.deepEqual(rounds.at(-1), { running: false, queue: [] });
  const ends = rounds.filter((r) => !r.running).length;
  assert.equal(ends, 1, "only the live round announces the end — the old one never stops the new one early");
});

test("rooms: a member's @mention brings a teammate into the next round; (pass) stays silent; the room turn is bounded", async (t) => {
  const { isPass, ROOM_MAX_ROUNDS, ROOM_MAX_REPLIES } = await import("../src/rooms.ts");
  assert.equal(ROOM_MAX_ROUNDS, 3); assert.equal(ROOM_MAX_REPLIES, 10);
  for (const p of ["(pass)", "（pass）", " PASS ", "(跳过)", "跳过。"]) assert.ok(isPass(p), p);
  for (const p of ["pass the salt", "我跳过这一步然后…", ""]) assert.ok(!isPass(p), p);

  const model = await fakeModel([{ text: "@文书 请查一下文献" }, { text: "查到了，@小鹤 你来总结，@码匠 不用再看" }, { text: "(pass)" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url), role("chat", "小鹤", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const room = crane.rooms.create(["coder", "writer", "chat"]);
  const seen: any[] = [];
  crane.rooms.subscribe(room.id, (u) => seen.push(u));
  crane.rooms.post(room.id, "@码匠 开始");
  await until(() => !crane.rooms.isRunning(room.id));
  const log = crane.rooms.entries(room.id);
  assert.deepEqual(log.map((e) => e.from), ["user", "coder", "writer"], "the coder brought in the writer; a later mention of the coder (not the reply's opening) does not ask it back; 小鹤's pass leaves no line");
  assert.equal(model.requests.length, 3, "three replies: coder, writer, then 小鹤 (who passed)");
  assert.ok(seen.some((u) => u.type === "pass" && u.role === "chat"));
  assert.ok(seen.some((u) => u.type === "round" && u.round === 2));
  assert.match(model.requests[0].body.messages.at(-1).content, /\(pass\)/, "members are told how to pass and hand over");
});

test("rooms: two roles naming each other cannot ping-pong past the round cap", async (t) => {
  const model = await fakeModel(Array.from({ length: 12 }, (_, i) => ({ text: i % 2 ? "@码匠 你再看" : "@文书 你再看" })));
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const room = crane.rooms.create(["coder", "writer"]);
  crane.rooms.post(room.id, "@码匠 开始");
  await until(() => !crane.rooms.isRunning(room.id));
  const log = crane.rooms.entries(room.id);
  assert.deepEqual(log.map((e) => e.from), ["user", "coder", "writer", "coder", "system"], "roles answer each other, and the repeat is caught");
  assert.deepEqual(log.map((e) => e.to), [["coder"], ["writer"], ["coder"], ["writer"], undefined], "every line says who it is addressed to");
  assert.equal(log.at(-1)!.kind, "stop"); assert.equal(log.at(-1)!.reason, "loop");
  assert.match(log.at(-1)!.text, /码匠的内容在重复/);
  assert.equal(model.requests.length, 3, "nobody is asked after the loop stop");
});

test("rooms: a reply that opens on a teammate asks it back; the asked member is told who addressed it", async (t) => {
  const model = await fakeModel([
    { text: "@文书 这段引用的出处是哪一年的版本？" },
    { text: "@码匠 是 2019 年第二版，第 41 页。" },
    { text: "收到，我按第二版改好了引用格式。" },
  ]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const room = crane.rooms.create(["coder", "writer"]);
  const speaking: any[] = [];
  crane.rooms.subscribe(room.id, (u: any) => { if (u.type === "speaking") speaking.push([u.role, u.to]); });
  crane.rooms.post(room.id, "@码匠 把参考文献整理一下");
  await until(() => !crane.rooms.isRunning(room.id));
  const log = crane.rooms.entries(room.id);
  assert.deepEqual(log.map((e) => [e.from, e.to]), [["user", ["coder"]], ["coder", ["writer"]], ["writer", ["coder"]], ["coder", ["writer"]]]);
  assert.deepEqual(speaking, [["coder", ["user"]], ["writer", ["coder"]], ["coder", ["writer"]]], "who speaks to whom is announced before the tokens");
  assert.match(model.requests[2].body.messages.at(-1).content, /文书（对你）：@码匠 是 2019 年第二版/, "the prompt marks lines addressed to this member");
  assert.ok(!log.some((e) => e.kind === "stop"), "a conversation that ends on its own leaves no stop line");
});

test("rooms: a handover still pending at the round cap leaves a stop line that says why", async (t) => {
  const model = await fakeModel([
    { text: "@文书 第一步：先列出需要核对的三处数据来源" },
    { text: "@码匠 第二步：表格里第二列的单位换算有误，请改" },
    { text: "@文书 第三步：改完了，单位统一成千元，请再核一遍" },
  ]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const room = crane.rooms.create(["coder", "writer"]);
  crane.rooms.post(room.id, "@码匠 开始核对");
  await until(() => !crane.rooms.isRunning(room.id));
  const last = crane.rooms.entries(room.id).at(-1)!;
  assert.deepEqual([last.from, last.kind, last.reason], ["system", "stop", "replies"]);
  assert.equal(model.requests.length, 3);
});

test("marks (盖章): one seal per message from a fixed set, per thread, persisted, bad ids / marks refused", async () => {
  const model = await fakeModel([{ text: "嗨" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url)]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false });
  const { code } = devices.createPairing();
  const { token } = await (await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", body: JSON.stringify({ code, name: "t" }) })).json();
  const api = (p: string, o: any = {}) => fetch(`http://127.0.0.1:${port}/api${p}`, { ...o, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
  const post = (b: any) => api("/threads/marks", { method: "POST", body: JSON.stringify(b) });
  assert.deepEqual((await (await post({ key: "coder/s1", id: "1:abc", mark: "好" })).json()).marks, { "1:abc": "好" });
  assert.equal((await post({ key: "coder/s1", id: "1:abc", mark: "👍" })).status, 400, "only the seal set");
  assert.equal((await post({ key: "coder/s1", id: "../x", mark: "好" })).status, 400);
  assert.equal((await post({ key: "../x", id: "1:abc", mark: "好" })).status, 400);
  await post({ key: "coder/s1", id: "2:def", mark: "疑" });
  assert.deepEqual((await (await api("/threads/marks?key=coder/s1")).json()).marks, { "1:abc": "好", "2:def": "疑" });
  await post({ key: "coder/s1", id: "1:abc", mark: null });
  const again = new Crane({ home, rolesDir });
  assert.deepEqual(again.marks.get("coder/s1"), { "2:def": "疑" }, "survives a restart");
  assert.deepEqual((await (await api("/threads/marks?key=room/zz")).json()).marks, {});
  server.close();
  await model.close();
});

test("threads API: a running room names the member who has the word; an idle room names nobody", async (t) => {
  const model = await fakeModel([{ text: "慢慢写", stallMs: 600 }, { text: "文书接上" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false });
  t.after(async () => { server.close(); await crane.close(); await model.close(); });
  const { code } = devices.createPairing();
  const { token } = await (await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", body: JSON.stringify({ code, name: "t" }) })).json();
  const api = (p: string) => fetch(`http://127.0.0.1:${port}/api${p}`, { headers: { authorization: `Bearer ${token}` } });
  const room = crane.rooms.create(["coder", "writer"]);
  crane.rooms.post(room.id, "@所有人 开工");
  await until(() => model.requests.length >= 1);
  const live = (await (await api("/threads")).json()).find((x: any) => x.kind === "room");
  assert.equal(live.running, true); assert.equal(live.speaker, "coder");
  await until(() => !crane.rooms.isRunning(room.id));
  const idle = (await (await api("/threads")).json()).find((x: any) => x.kind === "room");
  assert.equal(idle.speaker, undefined); assert.equal(idle.activity, undefined);
});
