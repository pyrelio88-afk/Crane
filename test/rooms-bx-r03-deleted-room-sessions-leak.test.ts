// BX-R03 回归：删除群聊（移入回收区）后，成员在这个群里的会话不再被 /api/threads 认作「群聊会话」，
// 于是以单聊（kind:"dm"）形式重新冒出来，内容是群聊转述 prompt；全局搜索也把它当单聊命中。
// 根因：server.ts /api/threads 与 engine.ts search 只用 rooms.list()（活群）过滤成员会话，回收区里的不算。
// 回归测试（iter-1203 会话层修复前在 2502c76 上失败）。假模型（本机 fakeModel），不调用真实上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.BXR03_KEY = "sk-bxr03";
const role = (id: string, name: string, url: string) => ({
  id, name, persona: `你是${name}`, runtime: "chat",
  accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "BXR03_KEY" }],
});
const until = async (fn: () => boolean, ms = 20_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

async function setup(t: TestContext) {
  const model = await fakeModel([{ text: "收到，机密路线图在此" }]);
  const dirs = tempHome([role("writer", "文书", model.url), role("editor", "编辑", model.url)]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("bx-r03");
  t.after(async () => { await crane.close(); await model.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const request = (path: string) => fetch(`http://127.0.0.1:${port}/api${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { crane, request };
}

test("BX-R03 a deleted room's member sessions must not reappear as direct chats", async (t) => {
  const { crane, request } = await setup(t);
  const room = crane.rooms.create(["writer", "editor"], "机密群");
  crane.rooms.post(room.id, "@文书 说一下路线图");
  await until(() => !crane.rooms.isRunning(room.id));
  const sid = crane.rooms.get(room.id).sessions.writer;
  assert.ok(sid, "writer spoke in the room");

  const before = await (await request("/threads")).json() as any[];
  assert.ok(!before.some((x) => x.kind === "dm" && x.id === sid), "while the room lives, its session is shown as the room");

  crane.rooms.remove(room.id);
  const after = await (await request("/threads")).json() as any[];
  const leaked = after.filter((x) => x.kind === "dm" && x.id === sid);
  const hits = (crane as any).search("机密路线图", 20).filter((h: any) => h.kind === "dm" && h.sessionId === sid);
  assert.deepEqual({ threads: leaked.map((x) => x.title), search: hits.length }, { threads: [], search: 0 },
    "the deleted room's session leaked back as a DM thread / search hit");
});
