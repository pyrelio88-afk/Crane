// BX-R01 回归：rooms/ 下一个损坏的 meta（截断 / 非 JSON）让 Rooms.list() 整体抛错，
// 进而 GET /api/rooms、GET /api/threads、GET /api/status、GET /api/approvals 全部 500，archiveRole 也被它拦住。
// 期望（修复后）：坏文件被跳过/单独报告，其余群聊照常列出。回归测试（iter-1203 会话层修复前在 2502c76 上失败）。
// 合成数据，本机，不调用任何模型。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "测试", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

async function setup(t: TestContext) {
  const dirs = tempHome([role("writer"), role("editor")]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("bx-r01");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const request = (path: string) => fetch(`http://127.0.0.1:${port}/api${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { ...dirs, crane, request };
}

test("BX-R01 one corrupt room meta must not take down the room list / thread list", async (t) => {
  const { crane, home, request } = await setup(t);
  const good = crane.rooms.create(["writer", "editor"], "好的群聊");
  // a torn / hand-edited / sync-client-mangled meta
  writeFileSync(join(home, "rooms", "r1-broken.json"), '{"id":"r1-broken","title":"半');

  const broken: string[] = [];
  for (const path of ["/rooms", "/threads", "/status", "/approvals"]) {
    const res = await request(path);
    if (res.status !== 200) broken.push(`GET /api${path} → ${res.status}`);
  }
  try { crane.rooms.list(); } catch (e) { broken.push(`Rooms.list() threw ${(e as Error).name}`); }
  try { await crane.archiveRole("writer"); } catch (e) { if (!/仍在群聊/.test((e as Error).message)) broken.push(`archiveRole threw ${(e as Error).message}`); }
  assert.deepEqual(broken, [], "one bad meta file breaks: " + broken.join("; "));
});
