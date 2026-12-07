// LV-R10：本机自动会话（/api/local-session）以前只保留最近 3 个：第 4 个浏览器标签/客户端一来，最早那个立刻 401。
// 修复后上限放宽（LOCAL_SESSION_MAX），超出时淘汰最久没用过的，而不是最早创建的。本机 127.0.0.1，不联网。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const LOCAL_SESSION_MAX = 8; // 放宽后的上限（src/server.ts LOCAL_SESSION_MAX）
import { tempHome } from "./helpers.ts";

test("LV-R10 本机自动会话：第 4 个客户端不让前面的失效；超过上限时淘汰最久未用的", async (t) => {
  const dirs = tempHome([]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const { server, port } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { server.closeAllConnections?.(); server.close(); await crane.close(); });
  const base = `http://127.0.0.1:${port}`;
  const session = async () => (await (await fetch(`${base}/api/local-session`, { method: "POST", headers: { origin: base } })).json() as any).token as string;
  const ok = async (token: string) => (await fetch(`${base}/api/roles`, { headers: { authorization: `Bearer ${token}` } })).status;
  const tokens: string[] = [];
  for (let i = 0; i < 4; i++) tokens.push(await session());
  for (const [i, tk] of tokens.entries()) assert.equal(await ok(tk), 200, `第 ${i + 1} 个本机会话在第 4 个客户端之后失效`);
  while (tokens.length < LOCAL_SESSION_MAX) tokens.push(await session());
  for (const tk of tokens) assert.equal(await ok(tk), 200);
  // 第 1 个最近还在用；第 2 个最久没用。再来一个客户端：淘汰第 2 个，第 1 个保留。
  await new Promise((r) => setTimeout(r, 5));
  for (const tk of [tokens[0], ...tokens.slice(2)]) assert.equal(await ok(tk), 200);
  const extra = await session();
  assert.equal(await ok(extra), 200);
  assert.equal(await ok(tokens[0]), 200, "最近用过的第 1 个会话不应被淘汰");
  assert.equal(await ok(tokens[1]), 401, "最久未用的会话被淘汰");
});
