import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const manual = (id = "manual") => ({ id, provider: "openai", model: "m", keyOptional: true, baseUrl: "http://127.0.0.1:1/v1" });
const role = (id: string, accounts: any[] = [manual()]) => ({ id, name: id, persona: "test persona", runtime: "chat", snapshots: { enabled: false }, projectInstructions: false, accounts });

function fixture(t: TestContext, roles = [role("target"), role("other")]) {
  const { home, rolesDir } = tempHome(roles);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(async () => { await crane.close(); rmSync(home, { recursive: true, force: true }); });
  return { home, rolesDir, crane, path: join(rolesDir, "target.json") };
}

async function api(t: TestContext, crane: Crane) {
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const token = devices.create("pool-binding-test").token;
  return (body: unknown) => fetch(`http://127.0.0.1:${port}/api/roles/target/pool`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

async function holdTurn(t: TestContext, crane: Crane, id: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(crane.agent(id).pool, "complete", async () => {
    entered.resolve();
    await release.promise;
    return { text: "test finished", toolCalls: [], stop: "end" };
  });
  const { promise } = crane.startTurn(id, "running", { text: "wait for test" });
  t.after(async () => { release.resolve(); await promise.catch(() => {}); });
  await Promise.race([entered.promise, promise.then(() => { throw new Error("turn ended before reaching the model"); })]);
  return { release: release.resolve, promise };
}

test("pool binding: API rejects foreign and malformed selections without changing bytes or agents", async (t) => {
  const { crane, path } = fixture(t);
  const shared = crane.vault.add({ name: "shared", baseUrl: "http://127.0.0.1:1/v1", defaultModel: "m" });
  const foreign = crane.vault.add({ name: "foreign", owner: "other", baseUrl: "http://127.0.0.1:1/v1", defaultModel: "m" });
  const post = await api(t, crane);
  const bytes = readFileSync(path);
  const agents = new Map(crane.agents);
  const closed = t.mock.method(agents.get("target")!.mcp, "closeAll", async () => {});
  const badBodies = [null, [], "*", {}, { use: null }, { use: "*" }, { use: {} },
    { use: [null] }, { use: [123] }, { use: [{}] }, { use: [""] }, { use: ["../escape"] },
    { use: ["unknown"] }, { use: ["x".repeat(129)] }, { use: ["*", "*"] },
    { use: [shared.id, shared.id] }, { use: Array.from({ length: 257 }, (_, i) => `p${i}`) },
    { use: [foreign.id] }, { use: ["*", foreign.id] },
  ];
  for (const body of badBodies) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.ok((await response.json()).error);
    assert.deepEqual(readFileSync(path), bytes);
    for (const [id, agent] of agents) assert.equal(crane.agent(id), agent);
  }
  assert.equal(closed.mock.callCount(), 0);
  crane.vault.update(foreign.id, { enabled: false });
  await assert.rejects(crane.bindRolePool("target", [foreign.id]), { status: 400 });
  assert.deepEqual(readFileSync(path), bytes);
});

test("pool binding: engine rejects sparse and accessor arrays without invoking user code", async (t) => {
  const { crane, path } = fixture(t);
  let reads = 0;
  const accessor = Object.defineProperty([], "0", { get() { reads++; return "*"; }, enumerable: true });
  const bytes = readFileSync(path);
  for (const use of [undefined, new Array(1), accessor, [new String("*")], Object.setPrototypeOf(["*"], null)]) {
    await assert.rejects(crane.bindRolePool("target", use), { status: 400 });
    assert.deepEqual(readFileSync(path), bytes);
  }
  assert.equal(reads, 0);
});

test("pool binding: validates the full candidate before saving or replacing the live agent", async (t) => {
  const { crane, path, rolesDir } = fixture(t);
  const p = crane.vault.add({ name: "configured", baseUrl: "http://127.0.0.1:1/v1", defaultModel: "m" });
  const original = crane.agent("target");
  const raw = role("target", [manual(), { id: "saved-pool", use: p.id, models: { main: "m" } }]);
  const invalid = [
    { runtime: "invalid" }, { context: { window: 1 } }, { accounts: [manual(`pool-${p.id}`)] },
    { accounts: [...raw.accounts, { id: "bad", provider: "openai" }] },
  ];
  for (const patch of invalid) {
    writeFileSync(path, JSON.stringify({ ...raw, ...patch }, null, 4) + "\n");
    const bytes = readFileSync(path);
    await assert.rejects(crane.bindRolePool("target", [p.id]), { status: 400 });
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(crane.agent("target"), original);
  }
  writeFileSync(path, JSON.stringify(role("target", [{ id: "shared", use: "*" }])));
  const unbound = await crane.bindRolePool("target", []);
  assert.deepEqual(unbound.accounts, []);
  assert.deepEqual(unbound.poolBindings, []);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).accounts, []);
  assert.equal(crane.agent("target"), original);
  assert.ok(readdirSync(rolesDir).every((name) => !name.endsWith(".tmp")));
});

test("pool binding: busy target returns 409 and preserves its config, MCP and running turn", async (t) => {
  const { crane, path } = fixture(t);
  const post = await api(t, crane);
  const original = crane.agent("target");
  const closed = t.mock.method(original.mcp, "closeAll", async () => {});
  const bytes = readFileSync(path);
  const turn = await holdTurn(t, crane, "target");
  try {
    const response = await post({ use: ["*"] });
    assert.equal(response.status, 409);
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(crane.agent("target"), original);
    assert.equal(crane.isRunning("target", "running"), true);
    assert.equal(closed.mock.callCount(), 0);
  } finally { turn.release(); }
  assert.equal(await turn.promise, "test finished");
});

test("pool binding: keeps filename, metadata, order and both Agent/MCP instances", async (t) => {
  const { crane, path, rolesDir } = fixture(t);
  const own = crane.vault.add({ name: "own", owner: "target", baseUrl: "http://127.0.0.1:1/v1", defaultModel: "m" });
  const first = { id: "custom-own", use: own.id, model: "explicit", headers: { "x-test": "kept" }, weight: 2, priority: -10 };
  const shared = { id: "custom-shared", use: "*", models: { main: "m" }, contextWindow: 64000, priority: 200 };
  const raw = { ...role("target", [first, shared, manual("manual-a"), manual("manual-b")]), workspace: "./local-workspace", envPassthrough: ["TEST_ONLY"], description: "retained" };
  writeFileSync(path, JSON.stringify(raw));
  const originalPath = join(rolesDir, "01-custom-role.JSON");
  renameSync(path, originalPath);
  crane.reload();
  const target = crane.agent("target");
  const other = crane.agent("other");
  const agents = crane.agents;
  const targetClosed = t.mock.method(target.mcp, "closeAll", async () => {});
  const otherClosed = t.mock.method(other.mcp, "closeAll", async () => {});
  t.mock.method(crane, "reload", () => { throw new Error("binding must not reload all roles"); });
  const post = await api(t, crane);
  const turn = await holdTurn(t, crane, "other");
  try {
    const response = await post({ use: ["*", own.id] });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, "target");
    assert.deepEqual(JSON.parse(readFileSync(originalPath, "utf8")), {
      ...raw, accounts: [{ ...shared, priority: 0 }, { ...first, priority: 100 }, manual("manual-a"), manual("manual-b")],
    });
    assert.equal(existsSync(path), false);
    assert.equal(crane.agents, agents);
    assert.equal(crane.agent("target"), target);
    assert.equal(crane.agent("other"), other);
    assert.equal(crane.isRunning("other", "running"), true);
    assert.equal(targetClosed.mock.callCount(), 0);
    assert.equal(otherClosed.mock.callCount(), 0);
    assert.ok(readdirSync(rolesDir).every((name) => !name.endsWith(".tmp")));
    const removed = await post({ use: [] });
    assert.equal(removed.status, 200);
    assert.deepEqual(JSON.parse(readFileSync(originalPath, "utf8")).accounts, [manual("manual-a"), manual("manual-b")]);
    assert.equal(crane.agent("other"), other);
  } finally { turn.release(); }
  assert.equal(await turn.promise, "test finished");
});

test("pool binding: missing model is dormant, then a configured model activates the saved binding", async (t) => {
  const { crane, path } = fixture(t, [role("target", [{ id: "shared", use: "*" }])]);
  assert.deepEqual(crane.agent("target").role.accounts, []);
  const p = crane.vault.add({ name: "dormant", baseUrl: "http://127.0.0.1:1/v1", key: "sk-test-dormant-1234" });
  const post = await api(t, crane);
  const dormant = await post({ use: [p.id] });
  assert.equal(dormant.status, 200);
  assert.deepEqual((await dormant.json()).accounts, []);
  assert.deepEqual(crane.vault.expand({ id: "shared", use: "*" }, "target"), []);
  const bytes = readFileSync(path);
  assert.deepEqual(JSON.parse(bytes.toString()).accounts, [{ id: `pool-${p.id}`, use: p.id, priority: 0 }]);
  crane.vault.update(p.id, { defaultModel: "m" });
  const active = await post({ use: [p.id] });
  assert.equal(active.status, 200);
  const info = await active.json();
  assert.equal(info.accounts.length, 1);
  assert.equal(info.accounts[0].poolProvider, p.id);
  assert.equal(crane.agent("target").role.accounts[0].model, "m");
  assert.ok(!JSON.stringify(info).includes("sk-test-dormant"));
  assert.deepEqual(readFileSync(path), bytes);
});

test("vault expansion: no invented models and one secret decryption per expanded provider", (t) => {
  const { home } = fixture(t, []);
  const vault = new ProviderVault(home);
  const p = vault.add({ name: "test", baseUrl: "http://127.0.0.1:1/v1" });
  p.keys = ["one", "two"].map((id) => ({ id, name: id, fp: id, hint: id, enabled: true, added: 1 }));
  t.mock.method(vault, "get", () => p);
  const decrypt = t.mock.method(vault as any, "secrets", () => ({ one: "test-only-key-one", two: "test-only-key-two" }));
  const binding = { id: "pool", use: p.id };
  assert.deepEqual(vault.expand(binding, "target"), []);
  assert.equal(decrypt.mock.callCount(), 0);
  const explicit = vault.expand({ ...binding, model: "explicit" }, "target");
  assert.deepEqual(explicit.map((a) => a.model), ["explicit", "explicit"]);
  assert.equal(decrypt.mock.callCount(), 1);
  const mapped = vault.expand({ ...binding, models: { main: "mapped" } }, "target");
  assert.deepEqual(mapped.map((a) => a.models), [{ main: "mapped" }, { main: "mapped" }]);
  assert.equal(decrypt.mock.callCount(), 2);
  p.models = ["", "listed"];
  assert.deepEqual(vault.expand(binding, "target"), []);
  assert.equal(decrypt.mock.callCount(), 2);
  p.defaultModel = "default";
  assert.deepEqual(vault.expand(binding, "target").map((a) => a.model), ["default", "default"]);
  assert.equal(decrypt.mock.callCount(), 3);
  p.models = []; p.defaultModel = undefined; p.keys = []; p.keyOptional = true;
  assert.deepEqual(vault.expand(binding, "target"), []);
  assert.equal(vault.expand({ ...binding, model: "explicit" }, "target").length, 1);
  assert.equal(decrypt.mock.callCount(), 3);
});
