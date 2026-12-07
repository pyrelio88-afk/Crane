// BX-R04 回归：群聊删除后，只要有人读一次它的记录（打开着的面板重连 GET /api/rooms/:id/events，它不先校验群是否存在），
// Rooms.log() 就把「文件不存在」缓存成空数组 []；restore 不清缓存，于是还原后的群聊显示为空，
// 下一条消息的 id 从 1 重新开始，与磁盘上已有的 1..n 重号（重启后同一 id 出现两次，since/before 分页错乱）。
// 回归测试（iter-1203 会话层修复前在 2502c76 上失败）。合成数据，不调用任何模型。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "测试", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

async function setup(t: TestContext) {
  const dirs = tempHome([role("writer"), role("editor")]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("bx-r04");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const request = (path: string, method = "GET") => fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { ...dirs, crane, request };
}

test("BX-R04 a room restored from the 回收区 keeps its transcript and its entry ids", async (t) => {
  const { crane, request, home, rolesDir } = await setup(t);
  const room = crane.rooms.create(["writer", "editor"], "要还原的群");
  (crane.rooms as any).append(room.id, { from: "user", text: "第一句" });
  (crane.rooms as any).append(room.id, { from: "user", text: "第二句" });
  crane.rooms.remove(room.id);

  // the room pane still open in the UI polls its events after the delete
  const poll = await request(`/rooms/${room.id}/events?stream=0`);
  const problems: string[] = [];
  if (poll.status !== 404) problems.push(`events of a deleted room → ${poll.status} (expected 404)`);

  assert.equal((await request(`/rooms/${room.id}/restore`, "POST")).status, 200);
  const shown = crane.rooms.entries(room.id).map((e) => e.text);
  if (shown.length !== 2) problems.push(`after restore the transcript shows ${JSON.stringify(shown)}`);

  (crane.rooms as any).append(room.id, { from: "user", text: "还原后第三句" });
  await crane.close();
  const again = new Crane({ home, rolesDir });
  try {
    const ids = again.rooms.entries(room.id).map((e) => e.id);
    if (new Set(ids).size !== ids.length) problems.push(`duplicate entry ids on disk: ${JSON.stringify(ids)}`);
  } finally { await again.close(); }
  assert.deepEqual(problems, []);
});
