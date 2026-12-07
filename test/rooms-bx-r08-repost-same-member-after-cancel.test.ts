// BX-R08 回归：停止一轮后马上再 @同一个成员（用户最常见的「停，重说」操作），post() 允许在旧轮 stopping 期间开新轮，
// 但旧轮里该成员的 turn 还没从 engine.turns 里退出，新轮对同一 sessionId 调 runCollaboratorTurn → startTurn 抛
// 409「this session is already running a turn」，群里写下一条 status:"error" 的红色失败消息，成员这次没回答。
// 回归测试（iter-1203 会话层修复前在 2502c76 上失败）。假模型（本机 fakeModel），不调用真实上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.BXR08_KEY = "sk-bxr08";
const role = (id: string, name: string, url: string) => ({
  id, name, persona: `你是${name}`, runtime: "chat",
  accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "BXR08_KEY" }],
});
const until = async (fn: () => boolean, ms = 20_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

test("BX-R08 stop, then immediately ask the same member again: it answers instead of failing with 'already running'", async (t) => {
  const model = await fakeModel([{ text: "慢慢写", stallMs: 400 }, { text: "重新说一遍" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const room = crane.rooms.create(["coder", "writer"]);
  crane.rooms.post(room.id, "@码匠 开工");
  await until(() => model.requests.length >= 1);
  assert.equal(crane.rooms.cancel(room.id), true);
  crane.rooms.post(room.id, "@码匠 停，换个思路重说");
  await until(() => !crane.rooms.isRunning(room.id));
  await new Promise((r) => setTimeout(r, 600));
  const coder = crane.rooms.entries(room.id).filter((e) => e.from === "coder").map((e) => [e.status, e.text.slice(0, 60)]);
  assert.ok(!coder.some(([status]) => status === "error"), `coder lines: ${JSON.stringify(coder)}`);
});
