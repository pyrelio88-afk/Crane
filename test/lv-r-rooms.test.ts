// LV-R01 / R03 / R05 / R11：群聊实测问题的离线回归（原复现是对真实 Crane + 故障代理的脚本，这里改写为 node:test，
// 上游一律是本机 fakeModel，不联网）。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { parseFinalDeliverable } from "../src/rooms.ts";
import { fakeModel, tempHome, type Turn } from "./helpers.ts";

const until = async (fn: () => boolean, ms = 10_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

async function setup(t: TestContext, script: Turn[], names: string[], roles: any[] = []) {
  const model = await fakeModel(script);
  const state = tempHome(roles.map((r) => ({ ...r, accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "lv-r-fixture-key" }] })));
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  t.after(async () => { await crane.close(); await model.close(); rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const bots = names.map((name) => {
    const bot = crane.bots.create({
      kind: "api", name, transport: "native",
      runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: model.url },
      hasBotApiKey: true,
    } as any);
    crane.botRuntimeCredentials.setApiKey(bot.id, "lv-r-fixture-key");
    return bot;
  });
  return { model, crane, bots };
}

const lastUser = (req: any) => {
  const msgs = req.body.messages ?? [];
  const m = [...msgs].reverse().find((x: any) => x.role === "user");
  return typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");
};
const toolNames = (req: any) => (req.body.tools ?? []).map((x: any) => x.function?.name ?? x.name);

test("LV-R05 接力：甲的回复以 @丙 开头，而丙本轮还没发言——丙只被调用一次，不在下一轮拿空提示再调一次", async (t) => {
  const { model, crane, bots } = await setup(t, [
    { text: "@丙 你来补充一句。" },  // 甲
    { text: "我是丙，补充完毕。" },  // 丙 第 1 轮
    { text: "(pass)" },             // 丙 第 2 轮（不应发生）
  ], ["甲", "丙"]);
  const room = crane.rooms.create(bots.map((b) => b.id), "接力空提示");
  const passes: string[] = [];
  crane.rooms.subscribe(room.id, (u) => { if (u.type === "pass") passes.push(u.role); });
  crane.rooms.post(room.id, "@甲 @丙 各说一句话");
  await until(() => !crane.rooms.isRunning(room.id));
  assert.equal(model.requests.length, 2, `上游被调用 ${model.requests.length} 次；第 3 次的提示：${model.requests[2] ? JSON.stringify(lastUser(model.requests[2]).slice(-80)) : ""}`);
  assert.deepEqual(passes, []);
  const said = crane.rooms.entries(room.id).filter((e) => e.from !== "user").map((e) => e.text);
  assert.deepEqual(said, ["@丙 你来补充一句。", "我是丙，补充完毕。"]);
});

test("LV-R01 群聊头告诉成员自己的名字：「成员：你（丙）、甲」", async (t) => {
  const { model, crane, bots } = await setup(t, [{ text: "好" }], ["甲", "丙"]);
  const room = crane.rooms.create(bots.map((b) => b.id), "身份");
  crane.rooms.post(room.id, "@丙 你叫什么？");
  await until(() => !crane.rooms.isRunning(room.id));
  assert.equal(model.requests.length, 1);
  const prompt = lastUser(model.requests[0]);
  assert.match(prompt, /成员：你（丙）、甲。/, prompt.slice(0, 120));
});

test("LV-R03 群聊回合不提供 remember（写入在群聊里一律被拦截）：Bot 成员与角色成员都一样；私聊照旧提供", async (t) => {
  const { model, crane, bots } = await setup(t, [{ text: "好" }], ["丙"], [
    { id: "ra", name: "甲", persona: "p", runtime: "chat", tools: ["remember", "recall_memory"], snapshots: { enabled: false } },
  ]);
  const room = crane.rooms.create(["ra", bots[0].id], "记忆");
  crane.rooms.post(room.id, "@甲 @丙 说一句");
  await until(() => !crane.rooms.isRunning(room.id));
  assert.equal(model.requests.length, 2);
  for (const req of model.requests) {
    const names = toolNames(req);
    assert.ok(!names.includes("remember"), `群聊回合仍提供 remember：${JSON.stringify(names)}`);
  }
  assert.ok(toolNames(model.requests[0]).includes("recall_memory"), "读记忆仍可用");
  // 私聊（同一个 Bot，不在群里）仍有 remember。
  await crane.runStandaloneBotTurn(bots[0].id, "hi", () => {});
  assert.ok(toolNames(model.requests.at(-1)).includes("remember"), "私聊回合应保留 remember");
});

test("LV-R11 定稿标题不带「标题：」前缀，正文不重复标题", () => {
  const p = parseFinalDeliverable("[FINAL] 标题：上线方案\n采用灰度发布，先 5% 再全量。");
  assert.deepEqual(p, { title: "上线方案", content: "采用灰度发布，先 5% 再全量。" });
  const q = parseFinalDeliverable("讨论结束。\n[FINAL]\n**标题**：上线方案\n上线方案\n正文：采用灰度发布。");
  assert.deepEqual(q, { title: "上线方案", content: "采用灰度发布。" });
  // 只有一行时，正文就是这一行（不是空的）。
  assert.deepEqual(parseFinalDeliverable("[FINAL] 采用方案 B"), { title: "采用方案 B", content: "采用方案 B" });
});
