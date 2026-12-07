// BX-S07 回归：删除群聊后，成员在该群里的会话以「私聊」身份出现在 /api/threads（幽灵会话）。本机假模型，不调用真实上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

test("BX-S room delete: member room sessions must not resurface as DM threads", async (t: TestContext) => {
  const fm = await fakeModel([{ text: "收到" }]);
  const role = (id: string) => ({ id, name: id, persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", baseUrl: fm.url, model: "m", apiKey: "local-test-key" }] });
  const crane = new Crane(tempHome([role("writer"), role("editor")]));
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await fm.close(); });
  const { token } = devices.create("bx");
  const api = (p: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const room = crane.rooms.create(["writer", "editor"], "编辑组");
  crane.rooms.post(room.id, "大家好");
  for (let i = 0; i < 200 && (crane.rooms.isRunning(room.id) || Object.keys(crane.rooms.get(room.id).sessions).length === 0); i++) await new Promise((r) => setTimeout(r, 25));
  const sids = Object.values(crane.rooms.get(room.id).sessions);
  assert.ok(sids.length > 0, "members answered, so they have room sessions");
  const before = (await (await api("/threads")).json()) as any[];
  assert.equal(before.filter((x) => x.kind === "dm" && sids.includes(x.id)).length, 0, "while the room exists, its sessions are shown as the room");
  assert.equal((await api(`/rooms/${room.id}`, "DELETE")).status, 200);
  const after = (await (await api("/threads")).json()) as any[];
  const ghosts = after.filter((x) => x.kind === "dm" && sids.includes(x.id));
  assert.deepEqual(ghosts.map((g) => g.key), [], "deleted room's member sessions appear as standalone DM threads");
});

test("BX-S room delete: an open room event stream is neither told nor closed when the room is deleted", async (t: TestContext) => {
  const role = (id: string) => ({ id, name: id, persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });
  const crane = new Crane(tempHome([role("writer"), role("editor")]));
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  const { token } = devices.create("bx");
  const room = crane.rooms.create(["writer", "editor"], "编辑组");
  const ac = new AbortController();
  const r = await fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}/events`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  const reader = r.body!.getReader();
  await reader.read(); // initial frames
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } })).status, 200);
  let text = "", ended = false;
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), deadline - Date.now()))]);
    if (!chunk) break;
    if (chunk.done) { ended = true; break; }
    text += new TextDecoder().decode(chunk.value);
  }
  ac.abort();
  assert.ok(ended || /deleted|removed/.test(text), "the stream stays open and silent for a room that no longer exists");
});
