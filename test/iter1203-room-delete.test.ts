// 云栖台 iteration (2026-12-03) — 群聊无法删除（AUDIT #3）。
// Rooms.remove moves a room's meta + transcript to rooms-trash/ (回收区, nothing destroyed), Rooms.restore brings it
// back; DELETE /api/rooms/:id and POST /api/rooms/:id/restore expose them. A running room refuses (409).
// 合成数据，本机，不调用任何模型。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "你是测试角色。", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

async function setup(t: TestContext) {
  const dirs = tempHome([role("writer"), role("editor")]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("iter1203-room-delete");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const request = (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ...dirs, crane, request };
}

test("Rooms.remove moves the room to the 回收区 and restore brings it back with its transcript", async (t) => {
  const { crane, home } = await setup(t);
  const room = crane.rooms.create(["writer", "editor"], "编辑组");
  (crane.rooms as any).append(room.id, { from: "user", text: "第一句" });
  assert.equal(crane.rooms.list().length, 1);
  const removed = crane.rooms.remove(room.id);
  assert.deepEqual(removed, { ok: true, id: room.id, title: "编辑组" });
  assert.equal(crane.rooms.list().length, 0, "gone from the roster");
  assert.throws(() => crane.rooms.get(room.id), (e: any) => e.status === 404);
  assert.ok(existsSync(join(home, "rooms-trash", `${room.id}.json`)), "meta kept in the trash");
  assert.ok(existsSync(join(home, "rooms-trash", `${room.id}.jsonl`)), "transcript kept in the trash");
  const back = crane.rooms.restore(room.id);
  assert.equal(back.title, "编辑组");
  assert.deepEqual(crane.rooms.entries(room.id).map((e) => e.text), ["第一句"]);
  assert.throws(() => crane.rooms.restore(room.id), (e: any) => e.status === 404, "nothing left in the trash");
});

test("a running room cannot be deleted", async (t) => {
  const { crane } = await setup(t);
  const room = crane.rooms.create(["writer", "editor"]);
  (crane.rooms as any).running.set(room.id, ["writer"]);
  assert.throws(() => crane.rooms.remove(room.id), (e: any) => e.status === 409);
  assert.equal(crane.rooms.list().length, 1);
  (crane.rooms as any).running.delete(room.id);
});

test("DELETE /api/rooms/:id and POST /api/rooms/:id/restore", async (t) => {
  const { crane, request } = await setup(t);
  const room = crane.rooms.create(["writer", "editor"], "编辑组");
  const del = await request(`/rooms/${room.id}`, "DELETE");
  assert.equal(del.status, 200, await del.clone().text());
  assert.equal((await del.json()).ok, true);
  assert.deepEqual(await (await request("/rooms")).json(), []);
  assert.equal((await request(`/rooms/${room.id}`)).status, 404);
  assert.equal((await request(`/rooms/${room.id}`, "DELETE")).status, 404, "a second delete finds nothing");
  const restored = await request(`/rooms/${room.id}/restore`, "POST");
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).title, "编辑组");
  assert.equal(((await (await request("/rooms")).json()) as unknown[]).length, 1);
  assert.equal((await request("/rooms/bad id!", "DELETE")).status, 400);
});
