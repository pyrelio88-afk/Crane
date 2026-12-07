// BX-S06 回归：rooms/ 里一个坏的 meta（截断的 JSON，或同步盘冲突副本「xxx (1).json」这类非法 id 文件名）让 Rooms.list() 抛错，
// /api/threads、/api/rooms、/api/status、/api/approvals 全部 500：侧栏、审批、托盘状态一起瘫。会话有 corrupt 标记，群聊没有。不调用上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

for (const [label, file, content] of [
  ["truncated meta", "r-broken.json", "{\"id\":\"r-broken\",\"members\":["],
  ["sync-conflict copy", "r-ok (1).json", "{}"],
] as const) {
  test(`BX-S rooms: one bad file in rooms/ (${label}) must not take down the thread list, approvals and status`, async (t: TestContext) => {
    const dirs = tempHome([role("a"), role("b")]);
    const crane = new Crane(dirs);
    crane.rooms.create(["a", "b"], "好的群");
    writeFileSync(join(dirs.home, "rooms", file), content);
    const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
    t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
    const { token } = devices.create("bx");
    const got: Record<string, number> = {};
    for (const p of ["/threads", "/rooms", "/status", "/approvals"]) got[p] = (await fetch(`http://127.0.0.1:${port}/api${p}`, { headers: { authorization: `Bearer ${token}` } })).status;
    assert.deepEqual(got, { "/threads": 200, "/rooms": 200, "/status": 200, "/approvals": 200 });
  });
}
