// iter-1203「群聊并入项目」：群聊不再是独立概念，成为「带成员的项目会话」，仍由 rooms 引擎驱动（接力、@、成员算力不重写）。
// 启动时把已有群聊归到项目下（无项目 / 项目已删 → 默认项目「群聊（已迁移）」），记录、成员、算力覆盖、回收区不丢；
// 幂等；原 meta 备份在 rooms-backup-iter1203/，rollbackRoomsIntoProjects 逐字节还原。全部本机假模型 / 假上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { MIGRATED_PROJECT_ID, MIGRATED_PROJECT_NAME, migrateRoomsIntoProjects, rollbackRoomsIntoProjects } from "../src/room-migration.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.RIP_KEY = "sk-rip";
const role = (id: string, name: string, url: string) => ({
  id, name, persona: `你是${name}`, runtime: "chat",
  accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "RIP_KEY" }],
});
const until = async (fn: () => boolean, ms = 30_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};
const snapshot = (home: string, dir: string) => Object.fromEntries(existsSync(join(home, dir))
  ? readdirSync(join(home, dir)).sort().map((f) => [f, readFileSync(join(home, dir, f), "utf8")]) : []);

async function oldHome(t: TestContext) {
  const model = await fakeModel([{ text: "码匠说" }, { text: "文书说" }, { text: "回收区里说过" }]);
  t.after(() => model.close());
  const dirs = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const repo = join(dirs.home, "repo-a");
  (await import("node:fs")).mkdirSync(repo);
  const project = crane.projects.create({ id: "proj-a", name: "仓库 A", primaryRepo: repo });
  const loose = crane.rooms.create(["coder", "writer"], "老群聊");
  crane.rooms.post(loose.id, "@所有人 开工");
  await until(() => !crane.rooms.isRunning(loose.id));
  const filed = crane.rooms.update(crane.rooms.create(["coder", "writer"], "已在项目里").id, { projectId: project.id });
  const dangling = crane.rooms.update(crane.rooms.create(["coder", "writer"], "项目已删").id, { projectId: "proj-gone" });
  const trashed = crane.rooms.create(["coder", "writer"], "回收区里的");
  crane.rooms.post(trashed.id, "@coder 说一句");
  await until(() => !crane.rooms.isRunning(trashed.id));
  crane.rooms.remove(trashed.id);
  // A member compute override as the P0-4 round wrote it (written raw: this test is about keeping it, not validating it).
  const metaPath = join(dirs.home, "rooms", `${loose.id}.json`);
  writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), memberCompute: { coder: { kind: "pool", providerId: "pb", model: "m" } } }));
  await crane.close();
  return { ...dirs, model, ids: { loose: loose.id, filed: filed.id, dangling: dangling.id, trashed: trashed.id } };
}

test("startup files every old room under a project; transcripts, members, compute overrides and the 回收区 are kept", async (t) => {
  const old = await oldHome(t);
  const before = { rooms: snapshot(old.home, "rooms"), trash: snapshot(old.home, "rooms-trash") };
  const crane = new Crane({ home: old.home, rolesDir: old.rolesDir, userHome: old.home });
  t.after(() => crane.close());

  const project = crane.projects.get(MIGRATED_PROJECT_ID);
  assert.equal(project?.name, MIGRATED_PROJECT_NAME, "rooms with no (existing) project go into one default project");
  const get = (id: string) => crane.rooms.get(id);
  assert.equal(get(old.ids.loose).projectId, MIGRATED_PROJECT_ID);
  assert.equal(get(old.ids.dangling).projectId, MIGRATED_PROJECT_ID);
  assert.equal(get(old.ids.dangling).migratedFrom?.projectId, "proj-gone", "the dangling project id is recorded");
  assert.equal(get(old.ids.filed).projectId, "proj-a", "a room already in an existing project stays there");
  assert.equal(get(old.ids.filed).migratedFrom, undefined, "and is not touched");
  assert.deepEqual(get(old.ids.loose).members, ["coder", "writer"]);
  assert.deepEqual(get(old.ids.loose).memberCompute, { coder: { kind: "pool", providerId: "pb", model: "m" } });
  for (const [file, text] of Object.entries(before.rooms)) if (file.endsWith(".jsonl")) assert.equal(readFileSync(join(old.home, "rooms", file), "utf8"), text, `${file}: transcript byte-identical`);
  assert.deepEqual(crane.rooms.entries(old.ids.loose).map((e) => e.from), ["user", "coder", "writer"]);

  // The 回收区 copy was filed too, so restoring it brings back a project session with its history.
  assert.equal(JSON.parse(readFileSync(join(old.home, "rooms-trash", `${old.ids.trashed}.json`), "utf8")).projectId, MIGRATED_PROJECT_ID);
  const restored = crane.rooms.restore(old.ids.trashed);
  assert.equal(restored.projectId, MIGRATED_PROJECT_ID);
  assert.deepEqual(crane.rooms.entries(old.ids.trashed).map((e) => e.text), ["@coder 说一句", "回收区里说过"]);

  // Original meta bytes are kept for rollback.
  const backup = join(old.home, "rooms-backup-iter1203");
  assert.equal(readFileSync(join(backup, "rooms", `${old.ids.loose}.json`), "utf8"), before.rooms[`${old.ids.loose}.json`]);
  assert.equal(readFileSync(join(backup, "rooms-trash", `${old.ids.trashed}.json`), "utf8"), before.trash[`${old.ids.trashed}.json`]);
  assert.equal(existsSync(join(backup, "rooms", `${old.ids.filed}.json`)), false, "an untouched meta needs no backup");
});

test("the migration is idempotent, and rollback restores every meta byte for byte", async (t) => {
  const old = await oldHome(t);
  const original = snapshot(old.home, "rooms");
  const first = new Crane({ home: old.home, rolesDir: old.rolesDir, userHome: old.home });
  await first.close();
  const migrated = snapshot(old.home, "rooms");
  const marker = readFileSync(join(old.home, "state", "rooms-into-projects.json"), "utf8");
  const second = new Crane({ home: old.home, rolesDir: old.rolesDir, userHome: old.home });
  assert.deepEqual(snapshot(old.home, "rooms"), migrated, "a second start changes nothing");
  assert.equal(readFileSync(join(old.home, "state", "rooms-into-projects.json"), "utf8"), marker, "nor its record");
  assert.deepEqual(migrateRoomsIntoProjects(old.home, second.projects).moved, 0, "an explicit re-run moves nothing either");
  assert.equal(second.projects.list().filter((p) => p.id === MIGRATED_PROJECT_ID).length, 1, "one default project, never two");

  const undone = rollbackRoomsIntoProjects(old.home, second.projects);
  assert.equal(undone.restored, 3, "loose, dangling and the trashed one");
  assert.deepEqual(snapshot(old.home, "rooms"), original, "rooms/ is exactly as before the migration");
  assert.equal(second.projects.get(MIGRATED_PROJECT_ID), undefined, "the default project the migration created is gone");
  assert.equal(existsSync(join(old.home, "state", "rooms-into-projects.json")), false);
  await second.close();
});

test("a project session with members relays through the rooms engine; one member is enough inside a project", async (t) => {
  const model = await fakeModel([{ text: "码匠先说，@文书 接着" }, { text: "文书接上" }]);
  const { home, rolesDir } = tempHome([role("coder", "码匠", model.url), role("writer", "文书", model.url)]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(async () => { await crane.close(); await model.close(); });
  const repo = join(home, "repo-b");
  (await import("node:fs")).mkdirSync(repo);
  crane.projects.create({ id: "proj-b", name: "B", primaryRepo: repo });

  const solo = crane.rooms.create(["coder"], "单成员", { projectId: "proj-b" });
  assert.deepEqual(solo.members, ["coder"]);
  assert.throws(() => crane.rooms.create(["coder"], "不在项目里"), /at least two/, "an unfiled room still needs two");
  assert.throws(() => crane.rooms.update(solo.id, { projectId: null }), (e: any) => e.status === 400, "a one-member session stays in a project");

  const session = crane.rooms.update(solo.id, { members: ["coder", "writer"] });
  assert.deepEqual(session.members, ["coder", "writer"], "添加成员");
  crane.rooms.post(solo.id, "@码匠 开始");
  await until(() => !crane.rooms.isRunning(solo.id));
  const log = crane.rooms.entries(solo.id);
  assert.deepEqual(log.map((e) => e.from), ["user", "coder", "writer"], "the @ in the coder's reply hands over to the writer (relay)");
  assert.match(model.requests[1].body.messages.at(-1).content, /码匠（对你）：码匠先说/, "the writer reads the coder's line, marked as addressed to it");
  assert.deepEqual(crane.rooms.update(solo.id, { members: ["writer"] }).members, ["writer"], "移除成员 down to one, still in the project");
});

test("a member's compute override applies inside a project session, and the old /api/rooms routes keep working", async (t) => {
  const hits: string[] = [];
  const upstream = createServer((req, res) => { hits.push(String(req.headers.authorization ?? "")); req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "FROM-PB" } }] })); }); });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  t.after(() => { upstream.closeAllConnections?.(); upstream.close(); });
  const url = `http://127.0.0.1:${(upstream.address() as any).port}/v1`;
  const model = await fakeModel([{ text: "默认算力" }]);
  const { home, rolesDir } = tempHome([role("writer", "文书", model.url)]);
  const crane0 = new Crane({ home, rolesDir, userHome: home });
  crane0.changePool((v: any) => v.add({ id: "pb", name: "PB", protocol: "openai", baseUrl: url, key: "sk-iter1203-rip-bbbb", defaultModel: "m", models: ["m"], mode: "order" }));
  const second = crane0.changePool((v: any) => v.addKey("pb", "sk-iter1203-rip-cccc", "PB second"));
  await crane0.close();
  writeFileSync(join(rolesDir, "coder.json"), JSON.stringify({ id: "coder", name: "coder", persona: "p", runtime: "chat", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "s", use: "*" }] }));
  const crane = new Crane({ home, rolesDir, userHome: home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close(); await model.close(); });
  const h = { authorization: `Bearer ${devices.create("iter1203-rip").token}`, "content-type": "application/json" };
  const repo = join(home, "repo-c");
  (await import("node:fs")).mkdirSync(repo);
  crane.projects.create({ id: "proj-c", name: "C", primaryRepo: repo });

  const created = await fetch(`http://127.0.0.1:${port}/api/rooms`, { method: "POST", headers: h, body: JSON.stringify({ members: ["coder", "writer"], projectId: "proj-c" }) });
  assert.equal(created.status, 200);
  const room = await created.json() as any;
  assert.equal(room.projectId, "proj-c");
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/rooms`, { method: "POST", headers: h, body: JSON.stringify({ members: ["coder"], projectId: "proj-nope" }) })).status, 404);
  const listed = await (await fetch(`http://127.0.0.1:${port}/api/rooms`, { headers: h })).json() as any[];
  assert.ok(listed.some((r) => r.id === room.id && r.projectId === "proj-c"), "GET /api/rooms still lists it (an old client keeps working)");

  const patched = await fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}`, { method: "PATCH", headers: h, body: JSON.stringify({ memberCompute: { coder: { kind: "pool", providerId: "pb", accountId: second.id, model: "m" } } }) });
  assert.equal(patched.status, 200);
  crane.rooms.post(room.id, "@coder 你好");
  await until(() => !crane.rooms.isRunning(room.id));
  assert.equal(crane.rooms.entries(room.id).find((e) => e.from === "coder")?.text, "FROM-PB");
  assert.deepEqual(hits, ["Bearer sk-iter1203-rip-cccc"], "exactly the member's chosen key, in a project session");
});
