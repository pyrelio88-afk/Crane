// iter-1203 P0-4（用户第 2 条「精确选用某个 API 配置」的群聊部分）：群聊里每个角色成员可以单独指定算力（渠道 / Key / 模型），
// 走线程执行选择的现有通道（PoolExecutionSelection）。不设置就跟随角色；与角色自己钉住的 Key（P0-1）取交集，交集为空时报错，
// 写清是哪一层设置导致的，绝不静默换成别的 Key。合成 Key、本机假上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

type H = (req: IncomingMessage, res: ServerResponse) => void;
async function up(t: TestContext, text: string) {
  const hits: string[] = [];
  const h: H = (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); };
  const s = createServer((req, res) => { hits.push(String(req.headers.authorization ?? "")); req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits };
}
const until = async (f: () => boolean, ms = 8000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 15)); } };

async function rig(t: TestContext) {
  const a = await up(t, "FROM-A"), b = await up(t, "FROM-B");
  const dirs = tempHome([]);
  const crane0 = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const pa = crane0.changePool((v: any) => v.add({ id: "pa", name: "PA", protocol: "openai", baseUrl: a.url, key: "sk-iter1203-room-aaaa", defaultModel: "m", models: ["m"], mode: "order" }));
  const pb = crane0.changePool((v: any) => v.add({ id: "pb", name: "PB", protocol: "openai", baseUrl: b.url, key: "sk-iter1203-room-bbbb", defaultModel: "m", models: ["m"], mode: "order" }));
  const pb2 = crane0.changePool((v: any) => v.addKey("pb", "sk-iter1203-room-cccc", "PB second"));
  await crane0.close();
  const { writeFileSync } = await import("node:fs");
  const role = (id: string, accounts: any[]) => writeFileSync(`${dirs.rolesDir}/${id}.json`, JSON.stringify({ id, name: id, persona: "p", runtime: "chat", snapshots: { enabled: false }, projectInstructions: false, accounts }));
  role("coder", [{ id: "s", use: "*" }]);
  role("writer", [{ id: "s", use: "pa" }, { id: "t", use: "pb", credentials: [pb.keys[0].id] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  t.after(() => crane.close());
  return { crane, a, b, pa, pb, pbSecond: pb2.id as string, home: dirs.home };
}

test("a member's compute override is used for its room turns; clearing it goes back to the role default", async (t) => {
  const r = await rig(t);
  const room = r.crane.rooms.create(["coder", "writer"], "算力覆盖");
  r.crane.rooms.update(room.id, { memberCompute: { coder: { kind: "pool", providerId: "pb", accountId: r.pbSecond, model: "m" } } } as any);
  assert.deepEqual(r.crane.rooms.get(room.id).memberCompute, { coder: { kind: "pool", providerId: "pb", accountId: r.pbSecond, model: "m" } });
  r.crane.rooms.post(room.id, "@coder 你好");
  await until(() => !r.crane.rooms.isRunning(room.id));
  assert.equal(r.crane.rooms.entries(room.id).find((e) => e.from === "coder")?.text, "FROM-B");
  assert.equal(r.a.hits.length, 0, "the role's first channel was not used");
  assert.deepEqual(r.b.hits, ["Bearer sk-iter1203-room-cccc"], "exactly the chosen key");

  r.crane.rooms.update(room.id, { memberCompute: { coder: null } } as any);
  assert.equal(r.crane.rooms.get(room.id).memberCompute, undefined);
  r.crane.rooms.post(room.id, "@coder 再来");
  await until(() => !r.crane.rooms.isRunning(room.id));
  assert.equal(r.a.hits.length, 1, "back to the role default (PA first)");
});

test("an override outside what the role may use is refused with the layer named — never swapped silently", (t) => rig(t).then((r) => {
  const room = r.crane.rooms.create(["coder", "writer"], "交集");
  // writer is pinned to PB's first key (role setting); asking for PB's second key in this room is an empty intersection.
  assert.throws(() => r.crane.rooms.update(room.id, { memberCompute: { writer: { kind: "pool", providerId: "pb", accountId: r.pbSecond, model: "m" } } } as any),
    (e: any) => e.status === 400 && /角色/.test(e.message) && /writer/.test(e.message));
  assert.throws(() => r.crane.rooms.update(room.id, { memberCompute: { nobody: { kind: "pool", providerId: "pb", model: "m" } } } as any),
    (e: any) => e.status === 400 && /成员/.test(e.message));
  assert.throws(() => r.crane.rooms.update(room.id, { memberCompute: { coder: { kind: "pool", providerId: "pb" } } } as any), (e: any) => e.status === 400);
  assert.equal(r.crane.rooms.get(room.id).memberCompute, undefined, "nothing was saved");
  // The writer's own pinned key is fine.
  r.crane.rooms.update(room.id, { memberCompute: { writer: { kind: "pool", providerId: "pb", accountId: r.pb.keys[0].id, model: "m" } } } as any);
  assert.ok(r.crane.rooms.get(room.id).memberCompute?.writer);
}));

test("the room PATCH API carries memberCompute and reports refusals as 400", async (t) => {
  const r = await rig(t);
  const { server, port, devices } = await startServer(r.crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await r.crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); });
  const h = { authorization: `Bearer ${devices.create("iter1203m").token}`, "content-type": "application/json" };
  const room = r.crane.rooms.create(["coder", "writer"], "API");
  const ok = await fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}`, { method: "PATCH", headers: h, body: JSON.stringify({ memberCompute: { coder: { kind: "pool", providerId: "pb", model: "m" } } }) });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json() as any).memberCompute, { coder: { kind: "pool", providerId: "pb", model: "m" } });
  const bad = await fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}`, { method: "PATCH", headers: h, body: JSON.stringify({ memberCompute: { writer: { kind: "pool", providerId: "pb", accountId: r.pbSecond, model: "m" } } }) });
  assert.equal(bad.status, 400);
  const opts = await (await fetch(`http://127.0.0.1:${port}/api/execution-options/coder`, { headers: h })).json() as any;
  assert.ok(opts.accounts.some((a: any) => a.providerId === "pb" && a.accountId === r.pbSecond && a.kind === "api_key"), "the picker reuses the role's execution options, each marked API Key or 登录账号");
});
