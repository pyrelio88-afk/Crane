import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const manual = { id: "manual", provider: "openai", model: "m", keyOptional: true, baseUrl: "http://127.0.0.1:1/v1" };
const role = (id: string, accounts: any[] = [{ id: "shared", use: "*" }]) => ({
  id, name: id, persona: "synthetic test", runtime: "chat", tools: [], skills: [], projectInstructions: false,
  snapshots: { enabled: false }, accounts,
});
function fixture(t: TestContext, roles = [role("target"), role("other", [manual])]) {
  const { home, rolesDir } = tempHome(roles);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(async () => { await crane.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, rolesDir, crane, path: join(rolesDir, "target.json") };
}
async function api(t: TestContext, crane: Crane) {
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const token = devices.create("synthetic-pool-test").token;
  return (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
function bytes(paths: string[]) { return paths.map((path) => fs.existsSync(path) ? fs.readFileSync(path) : null); }
async function hold(t: TestContext, crane: Crane, id: string) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.mock.method(crane.agent(id).pool, "complete", async () => {
    entered.resolve(); await release.promise; return { text: "finished", toolCalls: [], stop: "end" };
  });
  const { promise } = crane.startTurn(id, "held", { text: "wait" });
  t.after(async () => { release.resolve(); await promise.catch(() => {}); });
  await Promise.race([entered.promise, promise.then(() => { throw new Error("turn did not reach model"); })]);
  return { promise, release: release.resolve };
}
function renameFailure(t: TestContext, fail: (from: string, to: string) => boolean) {
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, "renameSync", (from: any, to: any) => {
    if (fail(String(from), String(to))) throw Object.assign(new Error("synthetic replacement failure"), { code: "EACCES" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  const restore = () => { spy.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

test("pool API: all affected busy mutations return 409 before changing metadata, secrets or role files", async (t) => {
  const { crane, path, rolesDir } = fixture(t);
  const p = crane.changePool((v) => v.add({ name: "api", baseUrl: "http://127.0.0.1:1/v1", key: "synthetic-key-1111", defaultModel: "m" }));
  const q = crane.changePool((v) => v.add({ preset: "ollama", defaultModel: "m" }));
  const request = await api(t, crane);
  const paths = [crane.vault.file, crane.vault.secretsFile, path, join(rolesDir, "other.json")];
  const before = bytes(paths), target = crane.agent("target"), other = crane.agent("other");
  const pool = target.pool, otherPool = other.pool;
  const closed = t.mock.method(target.mcp, "closeAll", async () => {});
  const otherClosed = t.mock.method(other.mcp, "closeAll", async () => {});
  const turn = await hold(t, crane, "target");
  const mutations: [string, string, unknown?][] = [
    [`/pool/${p.id}`, "PATCH", { defaultModel: "new-model" }],
    [`/pool/${p.id}`, "PATCH", { enabled: false }],
    [`/pool/${p.id}/keys`, "POST", { key: "synthetic-key-2222" }],
    [`/pool/${p.id}/keys/${p.keys[0].id}`, "PATCH", { enabled: false }],
    [`/pool/${p.id}/keys/${p.keys[0].id}`, "DELETE"],
    ["/pool/arrange", "POST", { id: q.id, to: 0 }],
    ["/pool", "POST", { name: "new-shared", preset: "ollama", purpose: "code" }],
    ["/pool", "POST", { name: "new-own", owner: "target", preset: "ollama" }],
    [`/pool/${p.id}?force=1`, "DELETE"],
    ["/roles/target/pool", "POST", { use: [] }],
    ["/reload", "POST"],
  ];
  for (const [url, method, body] of mutations) {
    const res = await request(url, method, body);
    assert.equal(res.status, 409, `${method} ${url}: ${await res.text()}`);
    assert.deepEqual(bytes(paths), before);
    assert.equal(target.pool, pool); assert.equal(other.pool, otherPool);
    assert.equal(crane.agent("target"), target); assert.equal(crane.agent("other"), other);
    assert.equal(crane.isRunning("target", "held"), true);
  }
  assert.equal(closed.mock.callCount(), 0); assert.equal(otherClosed.mock.callCount(), 0);
  turn.release(); assert.equal(await turn.promise, "finished");
});

test("pool API: an unrelated busy role and every Agent/MCP survive owned provider CRUD", async (t) => {
  const { crane, path } = fixture(t);
  const request = await api(t, crane);
  const target = crane.agent("target"), other = crane.agent("other"), otherPool = other.pool;
  const memory = target.memory, skills = target.skills, mcp = target.mcp, snapshots = target.snapshots;
  const closed = t.mock.method(target.mcp, "closeAll", async () => {});
  const otherClosed = t.mock.method(other.mcp, "closeAll", async () => {});
  t.mock.method(crane, "reload", () => { throw new Error("global reload forbidden"); });
  const turn = await hold(t, crane, "other");
  const created = await request("/pool", "POST", { name: "own", owner: "target", preset: "ollama", defaultModel: "m" });
  assert.equal(created.status, 200);
  const p = await created.json();
  assert.deepEqual(target.info().poolBindings, [p.id, "*"]);
  assert.equal(target.pool.slots.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path, "utf8")).accounts[0].use, p.id);
  assert.equal((await request(`/pool/${p.id}`, "PATCH", { defaultModel: "chosen" })).status, 200);
  assert.equal(target.role.accounts[0].model, "chosen");
  const key = await (await request(`/pool/${p.id}/keys`, "POST", { key: "synthetic-owned-key" })).json();
  assert.equal(target.pool.slots[0].cfg.apiKey, "synthetic-owned-key");
  assert.equal((await request(`/pool/${p.id}/keys/${key.id}`, "PATCH", { name: "renamed" })).status, 200);
  assert.equal((target.pool.status()[0] as any).keyLabel, "renamed");
  assert.equal((await request(`/pool/${p.id}/keys/${key.id}`, "DELETE")).status, 200);
  assert.equal(target.pool.slots.length, 1, "zero-key gateway remains usable");
  assert.equal(target.pool.slots[0].cfg.apiKey, undefined);
  assert.equal((await request(`/pool/${p.id}?force=1`, "DELETE")).status, 409);
  assert.equal((await request("/roles/target/pool", "POST", { use: [] })).status, 200);
  assert.equal((await request(`/pool/${p.id}`, "DELETE")).status, 200);
  assert.deepEqual(target.role.accounts, []); assert.deepEqual(target.info().poolBindings, []);
  assert.equal(crane.agent("target"), target); assert.equal(crane.agent("other"), other);
  assert.equal(other.pool, otherPool); assert.equal(target.memory, memory); assert.equal(target.skills, skills);
  assert.equal(target.mcp, mcp); assert.equal(target.snapshots, snapshots);
  assert.equal(closed.mock.callCount(), 0); assert.equal(otherClosed.mock.callCount(), 0);
  turn.release(); assert.equal(await turn.promise, "finished");
});

test("pool API: discovery never selects a model; explicit defaults activate mixed gateway/API fallback and arrangement", async (t) => {
  const gateway = await fakeModel([{ status: 429 }]), fallback = await fakeModel([{ text: "fallback answered" }]);
  const { crane } = fixture(t);
  const request = await api(t, crane);
  const target = crane.agent("target"), other = crane.agent("other"), otherPool = other.pool;
  const p = crane.changePool((v) => v.add({ preset: "ollama", baseUrl: gateway.url }));
  const q = crane.changePool((v) => v.add({ name: "api", baseUrl: fallback.url, key: "synthetic-fallback-key" }));
  const initialPool = target.pool;
  const result = await crane.vault.test(p.id, undefined, (async (_url, init) => {
    assert.equal(init?.redirect, "error");
    return Response.json({ data: [{ id: "expensive-first-model" }, { id: "chosen" }] });
  }) as typeof fetch);
  assert.equal(result.ok, true);
  assert.deepEqual(crane.vault.get(p.id)!.models, ["expensive-first-model", "chosen"]);
  assert.equal(crane.vault.get(p.id)!.defaultModel, undefined);
  assert.deepEqual(crane.vault.expand({ id: "x", use: p.id }, "target"), []);
  assert.equal(target.pool, initialPool); assert.deepEqual(target.role.accounts, []);
  assert.deepEqual((await (await request("/roles")).json()).find((r: any) => r.id === "target").poolBindings, ["*"]);
  assert.equal((await request(`/pool/${p.id}`, "PATCH", { defaultModel: "chosen" })).status, 200);
  assert.equal((await request(`/pool/${q.id}`, "PATCH", { defaultModel: "chosen" })).status, 200);
  assert.equal(target.pool.slots.length, 2);
  assert.equal(await crane.send("target", "fallback", "synthetic ping"), "fallback answered");
  assert.equal(gateway.requests[0].body.model, "chosen"); assert.equal(fallback.requests[0].body.model, "chosen");
  assert.equal((await request("/pool/arrange", "POST", { id: q.id, to: 0 })).status, 200);
  assert.deepEqual(target.pool.slots.map((s) => (s.cfg as any).poolProvider), [q.id, p.id]);
  assert.equal(target.pool.slots[0].cfg.priority, 0);
  assert.equal(crane.agent("target"), target); assert.equal(crane.agent("other"), other); assert.equal(other.pool, otherPool);
  assert.ok(!JSON.stringify(await (await request("/roles")).json()).includes("synthetic-fallback-key"));
});

test("pool API: empty/disabled direct bindings reject deletion until unbound, including force", async (t) => {
  const { crane, path } = fixture(t, [role("target", [])]);
  const p = crane.changePool((v) => v.add({ name: "disabled", preset: "ollama" }));
  await crane.bindRolePool("target", [p.id]);
  crane.changePool((v) => v.update(p.id, { enabled: false }));
  const request = await api(t, crane), before = bytes([path, crane.vault.file]);
  const target = crane.agent("target");
  assert.deepEqual(target.info().accounts, []); assert.deepEqual(target.info().poolBindings, [p.id]);
  assert.deepEqual((await (await request("/pool")).json()).providers[0].roles, ["target"]);
  assert.equal((await request(`/pool/${p.id}?force=1`, "DELETE")).status, 409);
  assert.deepEqual(bytes([path, crane.vault.file]), before);
  assert.equal((await request("/roles/target/pool", "POST", { use: [] })).status, 200);
  assert.equal((await request(`/pool/${p.id}`, "DELETE")).status, 200);
  crane.reload(); assert.deepEqual(crane.agent("target").role.accounts, []);
});

test("pool API: invalid candidates and bad initial keys leave no partial provider or owned binding", async (t) => {
  const { crane, path } = fixture(t);
  const request = await api(t, crane);
  const paths = [path, crane.vault.file, crane.vault.secretsFile], before = bytes(paths);
  for (const key of ["short", "contains a space", 42, null]) {
    const response = await request("/pool", "POST", { name: "bad", owner: "target", preset: "ollama", key });
    assert.equal(response.status, 400);
    assert.deepEqual(bytes(paths), before);
  }
  assert.throws(() => new ProviderVault(crane.home).add({ name: "bad", preset: "ollama", key: "short" }), { status: 400 });
  assert.deepEqual(bytes(paths), before);
  assert.equal((await request("/pool", "POST", { owner: "missing", preset: "ollama", key: "synthetic-not-saved" })).status, 404);
  assert.deepEqual(bytes(paths), before);
  const raw = JSON.parse(fs.readFileSync(path, "utf8"));
  fs.writeFileSync(path, JSON.stringify({ ...raw, context: { window: 1 } }));
  const invalidBytes = bytes(paths);
  const failed = await request("/pool", "POST", { owner: "target", preset: "ollama", key: "synthetic-not-saved" });
  assert.equal(failed.status, 400);
  assert.deepEqual(bytes(paths), invalidBytes);
});

test("pool API: candidate alias constraints are checked before removing its last supporting account", async (t) => {
  const { crane, path } = fixture(t);
  const p = crane.changePool((v) => v.add({ preset: "ollama", defaultModel: "m" }));
  fs.writeFileSync(path, JSON.stringify({ ...role("target", [{ id: "bound", use: p.id, models: { main: "m" } }, manual]), model: "main" }));
  crane.reload();
  const request = await api(t, crane), before = bytes([path, crane.vault.file]);
  const agent = crane.agent("target"), pool = agent.pool;
  assert.equal((await request(`/pool/${p.id}`, "PATCH", { enabled: false })).status, 400);
  assert.equal((await request("/roles/target/pool", "POST", { use: [] })).status, 400);
  assert.deepEqual(bytes([path, crane.vault.file]), before);
  assert.equal(agent.pool, pool);
});

test("pool API: clearing every local cooldown leaves metadata, secrets and live agents untouched", async (t) => {
  const { crane, path } = fixture(t);
  const p = crane.changePool((v) => v.add({ name: "cooling", baseUrl: "http://127.0.0.1:1/v1", key: "synthetic-cooling-key", defaultModel: "m" }));
  const request = await api(t, crane), before = bytes([path, crane.vault.file, crane.vault.secretsFile]);
  const target = crane.agent("target"), other = crane.agent("other");
  for (const agent of [target, other]) for (const slot of (agent.pool as any).slots) slot.st = { ...slot.st, cooldownUntil: Date.now() + 60_000, restKind: "rate_limit", streak: 2, fails: 1 };
  assert.ok(target.pool.status().every((s: any) => !s.ready));
  const response = await request("/pool/reset", "POST");
  assert.equal(response.status, 200);
  assert.ok([...target.pool.status(), ...other.pool.status()].every((s: any) => s.ready && s.restKind === undefined));
  assert.deepEqual(bytes([path, crane.vault.file, crane.vault.secretsFile]), before);
  assert.equal(crane.vault.secret(p.keys[0].id), "synthetic-cooling-key");
  assert.equal(crane.agent("target"), target); assert.equal(crane.agent("other"), other);
});

test("pool API: removed Magpie gateway endpoints (/accounts, /subscriptions, /signin, /quotas) return 404", async (t) => {
  const { crane } = fixture(t);
  const p = crane.changePool((v) => v.add({ preset: "ollama", defaultModel: "llama3.2" }));
  const request = await api(t, crane);
  assert.equal((await request(`/pool/${p.id}/accounts`, "POST", { name: "x" })).status, 404);
  assert.equal((await request(`/pool/${p.id}/accounts/a1`, "PATCH", { enabled: false })).status, 404);
  assert.equal((await request(`/pool/${p.id}/accounts/a1`, "DELETE")).status, 404);
  assert.equal((await request(`/pool/${p.id}/subscriptions`, "GET")).status, 404);
  assert.equal((await request(`/pool/${p.id}/signin`, "POST", { agent: "codex" })).status, 404);
  assert.equal((await request(`/pool/${p.id}/quotas`, "GET")).status, 404);
  assert.equal((await request(`/pool/${p.id}/quotas`, "POST")).status, 404);
});

test("pool API: corrupt metadata fails closed and never overwrites metadata or secrets", async (t) => {
  const { crane, path } = fixture(t);
  crane.changePool((v) => v.add({ preset: "ollama", key: "synthetic-preserved-key" }));
  const request = await api(t, crane);
  for (const raw of ["{", "null", "[]", "{}", '{"version":1,"providers":{}}', '{"version":1,"providers":[{}]}']) {
    fs.writeFileSync(crane.vault.file, raw);
    const paths = [path, crane.vault.file, crane.vault.secretsFile], before = bytes(paths);
    assert.equal((await request("/pool")).status, 500);
    assert.equal((await request("/pool", "POST", { preset: "ollama", purpose: "code" })).status, 500);
    assert.deepEqual(bytes(paths), before);
  }
});

test("pool API: owned-role write failure is reported, rolls back metadata and removes newly added secrets", async (t) => {
  const { crane, path } = fixture(t);
  const existing = crane.changePool((v) => v.add({ name: "existing", preset: "ollama", key: "synthetic-existing-key" }));
  const request = await api(t, crane), before = bytes([path, crane.vault.file]);
  const target = crane.agent("target"), other = crane.agent("other"), otherPool = other.pool;
  let failures = 0;
  const restore = renameFailure(t, (_from, to) => to === path && failures++ === 0);
  const response = await request("/pool", "POST", { name: "new-owned", owner: "target", preset: "ollama", key: "synthetic-rollback-key" });
  restore();
  assert.equal(response.status, 500);
  assert.deepEqual(bytes([path, crane.vault.file]), before);
  assert.deepEqual(crane.vault.list(), [existing]);
  assert.equal(crane.vault.secret(existing.keys[0].id), "synthetic-existing-key");
  assert.deepEqual((crane.vault as any).secrets(), { [existing.keys[0].id]: "synthetic-existing-key" });
  assert.equal(crane.agent("target"), target); assert.equal(crane.agent("other"), other); assert.equal(other.pool, otherPool);
  assert.ok(fs.readdirSync(crane.home).every((f) => !f.endsWith(".tmp") && !f.endsWith(".bak")));
});

test("pool API: metadata write failure after secret deletion stays fail-closed in live pools", async (t) => {
  const { crane } = fixture(t);
  const p = crane.changePool((v) => v.add({ name: "api", baseUrl: "http://127.0.0.1:1/v1", defaultModel: "m", key: "synthetic-delete-key" }));
  const request = await api(t, crane), before = bytes([crane.vault.file]);
  const restore = renameFailure(t, (_from, to) => to === crane.vault.file);
  const response = await request(`/pool/${p.id}/keys/${p.keys[0].id}`, "DELETE");
  restore();
  assert.equal(response.status, 500);
  assert.deepEqual(bytes([crane.vault.file]), before);
  assert.equal(crane.vault.secret(p.keys[0].id), undefined);
  assert.deepEqual(crane.agent("target").role.accounts, []);
});
