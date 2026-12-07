import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const base = (id = "writer") => ({ id, name: "写作者", persona: "你是写作伙伴。", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });
async function setup(t: TestContext, definitions: any[] = [base()]) {
  const dirs = tempHome(definitions);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("local-api-test");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const request = (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ...dirs, crane, request };
}

test("role API: safe public views, immutable ids and original filenames survive edits", async t => {
  const secret = "local-mcp-secret-not-for-clients";
  const { rolesDir, request } = await setup(t, [{ ...base(), mcpServers: { private: { command: process.execPath, env: { TOKEN: secret } } }, internalExtension: { secret } }]);
  const original = join(rolesDir, "writer.json"), renamed = join(rolesDir, "custom-filename.json");
  renameSync(original, renamed);
  for (const path of ["/roles", "/roles/writer/config"]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes(secret) && !text.includes("local-test-key") && !text.includes("mcpServers"));
  }
  assert.equal((await request("/roles/writer/config", "PATCH", { name: "新名字", tags: ["小说"] })).status, 200);
  assert.equal(existsSync(original), false);
  const saved = JSON.parse(readFileSync(renamed, "utf8"));
  assert.equal(saved.name, "新名字");
  assert.equal(saved.mcpServers.private.env.TOKEN, secret);
  const before = readFileSync(renamed, "utf8");
  assert.equal((await request("/roles/writer/config", "PATCH", { id: "renamed" })).status, 400);
  assert.equal((await request("/roles/writer/config", "PATCH", { accounts: [] })).status, 400);
  assert.equal((await request("/roles/writer/config", "PATCH", { persona: "" })).status, 400);
  assert.equal(readFileSync(renamed, "utf8"), before);
  assert.equal((await request("/roles/absent/config")).status, 404);
});

test("role API: delegation allowlists are editable, exposed safely, and reject self-delegation", async t => {
  const { request, rolesDir } = await setup(t);
  const patched = await request("/roles/writer/config", "PATCH", { delegates: ["researcher"] });
  assert.equal(patched.status, 200, await patched.clone().text());
  assert.deepEqual((await patched.json()).delegates, ["researcher"]);
  assert.deepEqual((await (await request("/roles")).json())[0].delegates, ["researcher"]);
  const before = readFileSync(join(rolesDir, "writer.json"), "utf8");
  assert.equal((await request("/roles/writer/config", "PATCH", { delegates: ["writer"] })).status, 400);
  assert.equal(readFileSync(join(rolesDir, "writer.json"), "utf8"), before);
});

test("role API: create with an empty shared pool, import is preview-only and archive preserves data", async t => {
  const { request, crane, rolesDir } = await setup(t);
  const card = { spec: "chara_card_v2", data: { name: "月鹤", description: "月球图书管理员", first_mes: "欢迎来到月球。", extensions: { script: "throw new Error('never')" } } };
  const preview = await request("/roles/import", "POST", { card });
  assert.equal(preview.status, 200);
  const data = await preview.json();
  assert.equal(data.greeting, "欢迎来到月球。");
  assert.equal(data.extensions, undefined);
  assert.equal(readdirSync(rolesDir).filter(p => p.endsWith(".json")).length, 1);
  const created = await request("/roles", "POST", { ...data, id: "moon" });
  assert.equal(created.status, 201, await created.clone().text());
  assert.deepEqual((await created.json()).accounts, []);
  assert.equal((await request("/roles", "POST", { ...data, id: "moon" })).status, 409);
  const ws = crane.agent("moon").role.workspace!;
  writeFileSync(join(ws, "keep.txt"), "keep my work");
  crane.agent("moon").memory.remember("keep my memories");
  const session = await (await request("/roles/moon/sessions", "POST")).json();
  const historyPath = crane.agent("moon").memory.sessionPath(session.id);
  const automation = crane.automations.create({ role: "moon", prompt: "check", schedule: { kind: "interval", everyMin: 15 } });
  const archived = await request("/roles/moon", "DELETE");
  assert.equal(archived.status, 200);
  assert.equal(existsSync(join(rolesDir, "moon.json")), false);
  assert.equal(readdirSync(join(rolesDir, ".deleted")).length, 1);
  assert.equal(readFileSync(join(ws, "keep.txt"), "utf8"), "keep my work");
  assert.equal(existsSync(historyPath), true);
  assert.equal(crane.automations.get(automation.id)!.enabled, false);
  assert.equal((await request("/roles/moon/config")).status, 404);
});

test("role API: active role edits are blocked without disrupting other roles", async t => {
  const model = await fakeModel([{ tools: [{ name: "write_file", args: { path: "x", content: "x" } }] }, { text: "done" }]);
  const account = [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "local-test-key" }];
  const { crane, request } = await setup(t, [{ ...base(), runtime: "agent", tools: ["write_file"], accounts: account, permissions: { write: "ask" } }, base("other")]);
  const reached = Promise.withResolvers<void>(), decision = Promise.withResolvers<boolean>();
  const runningAgent = crane.agent("writer");
  const turn = crane.startTurn("writer", "working", { text: "write" }, { approve: async () => { reached.resolve(); return decision.promise; } });
  t.after(() => decision.resolve(false));
  await reached.promise;
  assert.equal((await request("/roles/writer/config", "PATCH", { name: "blocked" })).status, 409);
  assert.equal((await request("/roles/writer", "DELETE")).status, 409);
  assert.equal((await request("/roles/other/config", "PATCH", { name: "allowed" })).status, 200);
  assert.equal(crane.agent("writer"), runningAgent);
  assert.equal(crane.isRunning("writer", "working"), true);
  decision.resolve(false);
  assert.equal(await turn.promise, "done");
});

test("role greetings and worldbook reach the model once and survive reload", async t => {
  const model = await fakeModel([{ text: "欢迎" }, { text: "继续" }]);
  const definition = { ...base(), greeting: "您好，旅人。", examples: "用户：你好\n助手：您好", authorNote: "请简短。", accounts: [{ id: "a", provider: "openai", model: "m", baseUrl: model.url, apiKey: "local-test-key" }], worldbook: [{ id: "moon", name: "月球", keys: ["月球"], content: "月球档案在北塔。", enabled: true }] };
  const { crane, home, rolesDir, request } = await setup(t, [definition]);
  const session = await (await request("/roles/writer/sessions", "POST")).json();
  assert.equal(session.greeting, definition.greeting);
  await crane.send("writer", session.id, "带我去月球");
  await crane.send("writer", session.id, "继续");
  const first = model.requests[0].body.messages;
  assert.match(first[0].content, /月球档案在北塔/);
  assert.match(first[0].content, /请简短/);
  assert.ok(first.some((m: any) => m.role === "assistant" && m.content === definition.greeting));
  const reloaded = new Crane({ home, rolesDir });
  t.after(() => reloaded.close());
  const greetings = reloaded.session("writer", session.id).all().filter((e: any) => e.type === "assistant" && e.text === definition.greeting);
  assert.equal(greetings.length, 1);
});

test("roles referenced by groups cannot be archived", async t => {
  const { request, crane } = await setup(t, [base(), base("other")]);
  crane.rooms.create(["writer", "other"], "编辑组");
  assert.equal((await request("/roles/writer", "DELETE")).status, 409);
  assert.equal(crane.agents.has("writer"), true);
});
