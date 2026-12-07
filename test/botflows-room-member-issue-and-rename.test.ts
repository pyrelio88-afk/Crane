// Bot 功能回归（Linux 轮 botflows）：
// - 群聊成员缺模型 / 缺专用 Key / 登录失效 / 已归档时，群里留下的错误行点名是哪个 Bot、缺什么，并带 issue
//   （botId + missing）给界面做「去配置 / 恢复 Bot」入口；以前只有一句通用的「此 Bot 还没有可用于群聊的账号或运行配置」。
// - Bot 重命名（HTTP PATCH）：空白名 400、与另一个 Bot 重名（忽略大小写与首尾空白）409、超长 400，记录不变；
//   合法名去掉首尾空白落盘，重载后仍在；BotArk 导入同步名称不走此校验。
// 隔离临时 home、合成 Bot、本机假上游，不含真实 Key。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { fakeModel, tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { BotRegistry } from "../src/bots.ts";
import { startServer } from "../src/server.ts";
import { memberFailure } from "../src/room-talk.ts";

const until = async (fn: () => boolean, ms = 20_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

function setup(t: TestContext) {
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  t.after(async () => { await crane.close(); rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return { crane, home: state.home };
}

test("memberFailure: names the Bot and what it misses; other errors keep their own redacted text", () => {
  const plain = { id: "b1", name: "写作助手" };
  const config = Object.assign(new Error("此 Bot 尚未配置模型或连接端点。"), { code: "bot_configuration_required" });
  assert.deepEqual(memberFailure(plain, config), { text: "「写作助手」还没有配置模型或连接端点，这次没有回复。", issue: { botId: "b1", missing: "model" } });
  const api = { ...plain, runtimeBinding: { credentialSource: "bot-api" } };
  assert.deepEqual(memberFailure(api, config).issue, { botId: "b1", missing: "api-key" });
  assert.match(memberFailure(api, config).text, /「写作助手」还没有绑定专用 API Key/);
  assert.deepEqual(memberFailure(plain, Object.assign(new Error("401 unauthorized"), { status: 401 })).issue, { botId: "b1", missing: "credential" });
  assert.deepEqual(memberFailure({ ...plain, archivedAt: 1 }).issue, { botId: "b1", missing: "archived" });
  const other = memberFailure(plain, new Error("upstream 500"));
  assert.equal(other.text, "upstream 500");
  assert.equal(other.issue, undefined);
});

test("room: a member Bot without a model or key leaves a visible, actionable line naming it (not a generic error)", async (t) => {
  const { crane } = setup(t);
  const model = await fakeModel([{ text: "我在。" }]);
  t.after(() => model.close());
  const ready = crane.bots.create({
    kind: "api", name: "能回复的 Bot", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: model.url },
    hasBotApiKey: true,
  } as any);
  crane.botRuntimeCredentials.setApiKey(ready.id, "botflows-fixture-key");
  const noModel = crane.bots.create({ name: "没模型的 Bot", transport: "native" });
  const noKey = crane.bots.create({ name: "没 Key 的 Bot", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m" } } as any);
  const room = crane.rooms.create([ready.id, noModel.id, noKey.id]);
  crane.rooms.post(room.id, "@所有人 说一句");
  await until(() => !crane.rooms.isRunning(room.id));

  const entries = crane.rooms.entries(room.id);
  const byFrom = (id: string) => entries.find((e) => e.from === id);
  assert.equal(byFrom(ready.id)?.status, "done");
  assert.equal(byFrom(ready.id)?.issue, undefined);
  const m = byFrom(noModel.id)!;
  assert.equal(m.status, "error");
  assert.equal(m.text, "「没模型的 Bot」还没有配置模型或连接端点，这次没有回复。");
  assert.deepEqual(m.issue, { botId: noModel.id, missing: "model" });
  const k = byFrom(noKey.id)!;
  assert.equal(k.status, "error");
  assert.deepEqual(k.issue, { botId: noKey.id, missing: "api-key" });
  // the error lines are not fed to other members as if they were said
  assert.doesNotMatch(crane.rooms.promptFor(crane.rooms.get(room.id), ready.id), /还没有配置模型/);
  // persisted: a reload of the store still has the issue
  const reread = crane.rooms.entriesPage(room.id).entries.find((e) => e.from === noModel.id)!;
  assert.deepEqual(reread.issue, { botId: noModel.id, missing: "model" });
});

test("room: an archived member says so and carries the restore issue (discussion path too)", async (t) => {
  const { crane } = setup(t);
  const a = crane.bots.create({ name: "甲", transport: "native" });
  const b = crane.bots.create({ name: "乙", transport: "native" });
  const room = crane.rooms.create([a.id, b.id]);
  crane.bots.update(b.id, { archived: true });
  crane.rooms.discuss(room.id, { topic: "测试", maxTurns: 2, members: [b.id, a.id] });
  await until(() => !crane.rooms.isRunning(room.id));
  const line = crane.rooms.entries(room.id).find((e) => e.from === b.id)!;
  assert.equal(line.text, "「乙」已归档，恢复后可以继续参与群聊。");
  assert.deepEqual(line.issue, { botId: b.id, missing: "archived" });
});

test("HTTP rename: rejects blank, duplicate (case/space-insensitive) and too-long names; a valid name persists", async (t) => {
  const { crane, home } = setup(t);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("botflows-rename");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d())); });
  const a = crane.bots.create({ name: "写作助手", transport: "native" });
  const b = crane.bots.create({ name: "Research Bot", transport: "native" });
  const archived = crane.bots.create({ name: "旧助手", transport: "native" });
  crane.bots.update(archived.id, { archived: true });
  const patch = (id: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/bots/${id}`, {
    method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  for (const blank of ["", "   ", "\u3000"]) {
    const r = await patch(a.id, { name: blank });
    assert.equal(r.status, 400, `blank ${JSON.stringify(blank)}`);
    assert.equal((await r.json()).error, "Bot 名称不能为空");
  }
  const dup = await patch(a.id, { name: "  research bot " });
  assert.equal(dup.status, 409);
  assert.match((await dup.json()).error, /已有名为「Research Bot」的 Bot/);
  assert.equal((await patch(a.id, { name: "旧助手" })).status, 409, "an archived Bot's name is taken too");
  assert.equal((await patch(a.id, { name: "长".repeat(121) })).status, 400);
  assert.equal(crane.bots.get(a.id)?.name, "写作助手", "refused renames leave the record as it was");
  assert.equal((await patch(a.id, { name: "写作助手", pinned: true })).status, 200, "keeping its own name is not a duplicate");

  const ok = await patch(a.id, { name: "  研究助理  " });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).name, "研究助理");
  // persisted on disk: a fresh store reads the new name
  assert.equal(new BotRegistry(home).get(a.id)?.name, "研究助理");
  // patches without a name are untouched by the name rule
  assert.equal((await patch(b.id, { description: "x" })).status, 200);
});

test("BotRegistry.update (imports) keeps its lenient name sync: no duplicate check, blank ignored", (t) => {
  const { crane } = setup(t);
  const a = crane.bots.create({ name: "ChatGPT", transport: "native" });
  const b = crane.bots.create({ name: "Other", transport: "native" });
  assert.equal(crane.bots.update(b.id, { name: "ChatGPT" }).name, "ChatGPT");
  assert.equal(crane.bots.update(a.id, { name: "  " }).name, "ChatGPT");
});
