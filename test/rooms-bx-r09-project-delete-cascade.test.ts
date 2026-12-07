// BX-R09 回归：项目删除不处理归在它下面的带成员会话（rooms），而启动迁移每次都会跑：
//  (a) 用户删掉「群聊（已迁移）」项目 → 重启后它被重新创建、房间又被塞回去（默认项目删不掉）；
//      删掉任一普通项目 → 重启后其下房间被静默搬进「群聊（已迁移）」，并在 meta 写入 migratedFrom；
//  (b) PATCH /api/rooms/:id 接受不存在的 projectId（POST 会 404），归档到幽灵项目，一人会话因此绕过「至少两人」校验。
// 回归测试（iter-1203 会话层修复前在 2502c76 上失败）。合成数据，不调用任何模型。
// 用户决定（2026-12-04）：删除项目时项目里的会话一起删除（取代 R09 修复时的「退回最近」）——群聊/多成员会话、项目内
// 的 Code 会话与 Bot 派生会话都进回收区（不硬删），/api/threads 与搜索里不再出现，可单个或随项目整体还原；
// 成员会话不以私聊冒出（R03）；删掉的「群聊（已迁移）」重启后不重建（上面的 (a) 仍成立）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { MIGRATED_PROJECT_ID } from "../src/room-migration.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "测试", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

test("BX-R09 deleting a project is not undone by the next start; PATCH refuses an unknown project like POST", async () => {
  const dirs = tempHome([role("writer"), role("editor")]);
  mkdirSync(join(dirs.home, "rooms"), { recursive: true });
  writeFileSync(join(dirs.home, "rooms", "r1-old.json"), JSON.stringify({ id: "r1-old", title: "老群聊", members: ["writer", "editor"], sessions: {}, created: 1 }));
  let crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("bx-r09");
  const req = (p: number, tk: string) => (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${p}/api${path}`, {
    method, headers: { authorization: `Bearer ${tk}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const request = req(port, token);
  const problems: string[] = [];
  assert.ok(crane.projects.get(MIGRATED_PROJECT_ID), "migration filed the old room");
  const deleted = await request(`/projects/${MIGRATED_PROJECT_ID}`, "DELETE");
  assert.equal(deleted.status, 200);
  assert.deepEqual((await deleted.json()).deleted, { rooms: 1, sessions: 0, botSessions: 0 }, "its room went with it");
  try {
    const solo = crane.rooms.create(["writer", "editor"], "双人");
    const patch = await request(`/rooms/${solo.id}`, "PATCH", { projectId: "proj-does-not-exist", members: ["writer"] });
    if (patch.status === 200) problems.push("PATCH filed a room under a project that does not exist (and dropped it to one member)");
  } finally { await crane.close(); server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d())); }

  crane = new Crane(dirs);
  try {
    if (crane.projects.get(MIGRATED_PROJECT_ID)) problems.push("the deleted 「群聊（已迁移）」 project came back after a restart");
    if (crane.rooms.list().some((r) => r.id === "r1-old")) problems.push("the deleted project's room is live again after a restart");
    const trashed = JSON.parse(readFileSync(join(dirs.home, "rooms-trash", "r1-old.json"), "utf8"));
    if (trashed.projectId === MIGRATED_PROJECT_ID) problems.push("the room was re-filed into it again (in the 回收区)");
    if (trashed.projectId !== undefined) problems.push(`the room in the 回收区 still names a project: ${trashed.projectId}`);
    // still restorable on its own, into 「最近」
    if (crane.rooms.restore("r1-old").projectId !== undefined) problems.push("a room restored on its own claims the deleted project");
  } finally { await crane.close(); }
  assert.deepEqual(problems, []);
});

test("deleting a project takes its rooms, Code sessions and Bot conversations to the 回收区; gone from /api/threads and search; restorable", async () => {
  const dirs = tempHome([role("writer"), role("editor")]);
  const repo = mkdtempSync(join(tmpdir(), "crane-r09-repo-"));
  let crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("bx-r09-cascade");
  const request = (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const ok = async (r: Response) => { assert.ok(r.ok, `${r.url} → ${r.status} ${await r.clone().text()}`); return r.json(); };
  try {
    const project = await ok(await request("/projects", "POST", { name: "官网改版", primaryRepo: repo }));
    const pid = project.id as string;
    const keep = await ok(await request("/projects", "POST", { name: "别的项目", primaryRepo: repo }));
    // in the project: a room with two members (one member's session already exists), a one-member session, a Code session, a Bot conversation
    const member = crane.createSession("writer", undefined, false);
    const group = crane.rooms.create(["writer", "editor"], "周会纪要甲", { projectId: pid });
    const meta = JSON.parse(readFileSync(join(dirs.home, "rooms", `${group.id}.json`), "utf8"));
    writeFileSync(join(dirs.home, "rooms", `${group.id}.json`), JSON.stringify({ ...meta, sessions: { writer: member.id } }));
    const single = crane.rooms.create(["editor"], "单人纪要乙", { projectId: pid });
    const code = await ok(await request("/roles/writer/sessions", "POST", { projectId: pid }));
    await ok(await request(`/roles/writer/sessions/${code.id}`, "PATCH", { title: "项目代码会话丙" }));
    const bot = crane.bots.create({ name: "丁鹤", transport: "native" });
    const derived = crane.bots.createSession(bot.id, { title: "派生会话丁" });
    crane.bots.appendMessages(bot.id, [{ type: "user", text: "派生里的话" }], derived.scope);
    crane.bots.updateSession(bot.id, derived.id, { projectId: pid });
    // outside the project: untouched
    const outside = crane.rooms.create(["writer", "editor"], "别处群聊戊", { projectId: keep.id });
    const loose = crane.createSession("editor", undefined, false);

    const contents = await ok(await request(`/projects/${pid}/contents`));
    assert.equal(contents.count, 4, "the confirm counts every session in the project");
    assert.deepEqual(contents.rooms.map((r: { id: string }) => r.id).sort(), [group.id, single.id].sort());
    assert.deepEqual(contents.sessions.map((s: { id: string }) => s.id), [code.id]);
    assert.deepEqual(contents.botSessions.map((s: { id: string }) => s.id), [derived.id]);

    const del = await ok(await request(`/projects/${pid}`, "DELETE"));
    assert.deepEqual(del.deleted, { rooms: 2, sessions: 1, botSessions: 1 });
    assert.equal(crane.projects.get(pid), undefined);
    // rooms: in the 回收区, not hard-deleted
    for (const id of [group.id, single.id]) {
      assert.ok(existsSync(join(dirs.home, "rooms-trash", `${id}.json`)), `${id} meta in rooms-trash`);
      assert.ok(!existsSync(join(dirs.home, "rooms", `${id}.json`)), `${id} gone from rooms`);
    }
    // the Code session: in the role's sessions-trash
    const writerSessions = join(dirs.home, "roles", "writer", "sessions");
    assert.ok(!existsSync(join(writerSessions, `${code.id}.jsonl`)));
    assert.ok(readdirSync(join(dirs.home, "roles", "writer", "sessions-trash")).some((n) => n.startsWith(`${code.id}.`)));
    // the Bot conversation: out of the list, kept with its messages in bots-trash
    assert.deepEqual(crane.bots.listSessions(bot.id), []);
    const botTrash = readdirSync(join(dirs.home, "bots-trash", "sessions"));
    assert.equal(botTrash.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dirs.home, "bots-trash", "sessions", botTrash[0]), "utf8")).messages.map((m: { text: string }) => m.text), ["派生里的话"]);
    // /api/threads and search: none of them; the room member's session does not turn into a direct chat (R03)
    const threads = await ok(await request("/threads")) as Array<{ key: string; title?: string }>;
    const keys = threads.map((t) => t.key);
    for (const gone of [`room/${group.id}`, `room/${single.id}`, `writer/${code.id}`, `writer/${member.id}`]) assert.ok(!keys.includes(gone), `${gone} not in /api/threads`);
    assert.ok(keys.includes(`room/${outside.id}`) && keys.includes(`editor/${loose.id}`), "sessions outside the project stay");
    for (const q of ["周会纪要甲", "单人纪要乙", "项目代码会话丙"]) assert.deepEqual(await ok(await request(`/search?q=${encodeURIComponent(q)}`)), [], `search ${q}`);
    assert.equal((await request(`/projects/${pid}/contents`)).status, 404);

    // the next start files nothing back
    await crane.close(); server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d()));
    crane = new Crane(dirs);
    assert.ok(!crane.rooms.list().some((r) => r.id === group.id || r.id === single.id), "no room comes back on restart");
    assert.equal(crane.projects.get(MIGRATED_PROJECT_ID), undefined, "no migration project made for them");
  } finally { await crane.close(); }

  // restore from the 回收区: the project and all of its sessions, filed under it again
  const crane2 = new Crane(dirs);
  const s2 = await startServer(crane2, { port: 0 });
  const t2 = s2.devices.create("bx-r09-restore").token;
  const r2 = (path: string, method = "GET") => fetch(`http://127.0.0.1:${s2.port}/api${path}`, { method, headers: { authorization: `Bearer ${t2}` } });
  try {
    const manifests = readdirSync(join(dirs.home, "state", "projects-trash"));
    assert.equal(manifests.length, 1);
    const deletedId = manifests[0].slice(0, -5); // the deleted project's id, from its 回收区 manifest
    const back = await r2(`/projects/${deletedId}/restore`, "POST");
    assert.equal(back.status, 200, await back.clone().text());
    const body = await back.json();
    assert.deepEqual(body.restored, { rooms: 2, sessions: 1, botSessions: 1 });
    assert.equal(body.missing, undefined);
    assert.equal(crane2.projects.get(deletedId)?.name, "官网改版");
    const rooms = crane2.rooms.list().filter((r) => r.projectId === deletedId).map((r) => r.title).sort();
    assert.deepEqual(rooms, ["单人纪要乙", "周会纪要甲"]);
    const threads = await (await r2("/threads")).json() as Array<{ key: string; title?: string }>;
    const restoredCode = threads.find((t) => t.title === "项目代码会话丙");
    assert.ok(restoredCode, "the Code session is listed again with its title");
    assert.equal(crane2.worktrees.getBinding(restoredCode!.key)?.projectId, deletedId, "and still filed under the project");
    const botId = crane2.bots.list().find((b) => b.name === "丁鹤")!.id;
    const [conv] = crane2.bots.listSessions(botId);
    assert.equal(conv?.title, "派生会话丁");
    assert.equal(conv?.projectId, deletedId);
    assert.deepEqual(crane2.bots.getMessages(botId, conv!.scope).map((m) => m.text), ["派生里的话"]);
    assert.equal((await r2(`/projects/${deletedId}/restore`, "POST")).status, 404, "the 回收区 entry is used up");
  } finally { await crane2.close(); s2.server.closeAllConnections(); await new Promise<void>((d) => s2.server.close(() => d())); }
});
