import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fakeModel, tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { Automations, nextRun, describe as when } from "../src/automations.ts";
import { startServer } from "../src/server.ts";

test("号池: keys stay encrypted, roles expand `use` into one account per enabled key", async () => {
  const model = await fakeModel([{ text: "一号" }, { status: 429 }, { text: "二号" }]);
  const { home, rolesDir } = tempHome([]);
  const vault = new ProviderVault(home);
  const p = vault.add({ name: "测试厂商", baseUrl: model.url, protocol: "openai", key: "sk-test-aaaa1111", keyName: "主力", defaultModel: "m" });
  vault.addKey(p.id, "sk-test-bbbb2222", "备用");
  assert.throws(() => vault.addKey(p.id, "sk-test-bbbb2222"), /already/);
  const meta = readFileSync(join(home, "providers.json"), "utf8");
  assert.ok(!meta.includes("sk-test"), "metadata never holds a key");
  const stored = readFileSync(join(home, "secrets", "keys.json"), "utf8");
  assert.ok(!stored.includes("sk-test"), "secrets file contains ciphertext, not API keys");
  const envelope = JSON.parse(stored);
  assert.equal(envelope.format, "crane-secrets");
  assert.equal(envelope.version, 1);
  assert.equal(envelope.algorithm, process.platform === "win32" ? "dpapi-current-user" : "aes-256-gcm");
  assert.ok(envelope.ciphertext.length > 0);
  const reloaded = new ProviderVault(home);
  assert.deepEqual(reloaded.get(p.id)!.keys.map((k) => reloaded.secret(k.id)), ["sk-test-aaaa1111", "sk-test-bbbb2222"]);
  assert.ok(!JSON.stringify(reloaded.view(reloaded.get(p.id)!)).includes("sk-test"), "public pool view never exposes decrypted keys");
  if (process.platform !== "win32") {
    assert.equal(statSync(join(home, "secrets", "keys.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(home, "secrets", "master.key")).mode & 0o777, 0o600);
  }
  assert.deepEqual(vault.view(vault.get(p.id)!).keys.map((k) => k.hint), ["1111", "2222"]);

  writeFileSync(join(rolesDir, "coder.json"), JSON.stringify({ id: "coder", name: "码匠", persona: "p", runtime: "chat", model: "strong", accounts: [{ id: "pool", use: p.id }] }));
  const crane = new Crane({ home, rolesDir });
  const st = crane.agent("coder").pool.status() as any[];
  assert.equal(st.length, 2);
  assert.deepEqual(st.map((s) => s.keyLabel), ["主力", "备用"]);
  assert.ok(st.every((s) => s.models.strong === "m" && s.poolProvider === p.id));
  assert.ok(!JSON.stringify(crane.agent("coder").info()).includes("sk-test"), "role info never carries a key");

  // A key switched off drops out of every role that uses the provider.
  vault.updateKey(p.id, vault.get(p.id)!.keys[1].id, { enabled: false });
  crane.reload();
  assert.equal(crane.agent("coder").pool.status().length, 1);

  // Model list test spends no tokens and records the result.
  const r = await vault.test(p.id, undefined, (async () => new Response(JSON.stringify({ data: [{ id: "m" }, { id: "m-mini" }] }), { status: 200 })) as any);
  assert.equal(r.ok, true);
  assert.deepEqual(vault.get(p.id)!.models, ["m", "m-mini"]);
  await model.close();
});

test("号池 API: add provider + key, assign to a role, keys never returned", async () => {
  const model = await fakeModel([{ text: "好" }]);
  const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "sk-inline-xyz" }] }]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  const tok = devices.create("test").token;
  const call = (path: string, init: any = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" } });
  try {
    const p = await (await call("/pool", { method: "POST", body: JSON.stringify({ preset: "deepseek", purpose: "code", key: "sk-secret-0000abcd", keyName: "家里", defaultModel: "m" }) })).json();
    assert.equal(p.name, "DeepSeek");
    const list = await (await call("/pool")).json();
    assert.ok(!JSON.stringify(list).includes("sk-secret"));
    assert.ok(list.presets.length > 5);
    const role = await (await call("/roles/coder/pool", { method: "POST", body: JSON.stringify({ use: [p.id] }) })).json();
    assert.equal(role.accounts.filter((a: any) => a.poolProvider === p.id).length, 1);
    assert.equal(role.accounts.length, 2, "hand-written accounts stay");
    const again = await (await call("/pool")).json();
    assert.deepEqual(again.providers[0].roles, ["coder"]);
    assert.equal((await call(`/pool/${p.id}`, { method: "DELETE" })).status, 409, "in use: asks first");
  } finally { server.close(); await model.close(); }
});

test("自动化: schedules, next run, firing opens a turn in its own conversation", async () => {
  const model = await fakeModel([{ text: "今日简报：一切正常" }]);
  const { home, rolesDir } = tempHome([{ id: "scholar", name: "学者", persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "k-123456789" }] }]);
  const crane = new Crane({ home, rolesDir });
  const autos = crane.automations;
  assert.throws(() => autos.create({ role: "scholar", prompt: "x", schedule: { kind: "interval", everyMin: 5 } }), /everyMin/);
  const a = autos.create({ role: "scholar", title: "早报", prompt: "整理今天的新论文", schedule: { kind: "weekly", at: "09:00", days: [1, 2, 3, 4, 5] } });
  assert.equal(when(a.schedule), "工作日 09:00");
  const mon8 = new Date(2026, 10, 16, 8, 0).getTime(); // Mon 2026-11-16 08:00 local
  assert.equal(nextRun(a, mon8), new Date(2026, 10, 16, 9, 0).getTime());
  const fri10 = new Date(2026, 10, 20, 10, 0).getTime();
  assert.equal(nextRun(a, fri10), new Date(2026, 10, 23, 9, 0).getTime(), "skips the weekend");

  let started = 0;
  autos.tick(() => { started++; }, a.created + 8 * 86_400_000);
  assert.equal(started, 1);
  autos.tick(() => { started++; }, a.created + 8 * 86_400_000 + 1000);
  assert.equal(started, 1, "fires once per slot");

  const { promise } = crane.startTurn("scholar", a.sessionId, { text: a.prompt });
  await promise;
  const threads = crane.sessions("scholar");
  assert.ok(threads.some((t) => t.id === a.sessionId));
  // full-text search finds the reply
  const hits = crane.search("简报");
  assert.equal(hits[0].id, a.sessionId);
  assert.match(hits[0].snippet, /简报/);
  await model.close();
});

test("context usage is reported for the 会话 panel", async () => {
  const model = await fakeModel([{ text: "ok" }]);
  const { home, rolesDir } = tempHome([{ id: "c", name: "c", persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "deepseek-chat", apiKey: "k-123456789", contextWindow: 64000 }] }]);
  const crane = new Crane({ home, rolesDir });
  await crane.startTurn("c", "s1", { text: "你好".repeat(50) }).promise;
  const st = crane.state("c", "s1");
  assert.equal(st.context.window, 64000);
  assert.ok(st.context.used > 0 && st.context.share > 0 && st.context.share < 0.1);
  await model.close();
});

test("共享号池 + 专属: `*` takes the whole shared pool, a private provider only serves its owner", async () => {
  const { home, rolesDir } = tempHome([]);
  const vault = new ProviderVault(home);
  const a = vault.add({ name: "共享甲", baseUrl: "http://127.0.0.1:1/v1", protocol: "openai", key: "sk-share-a-1111", defaultModel: "m" });
  const b = vault.add({ name: "共享乙", baseUrl: "http://127.0.0.1:2/v1", protocol: "openai", key: "sk-share-b-2222", defaultModel: "m" });
  const mine = vault.add({ owner: "coder", name: "码匠专属", baseUrl: "http://127.0.0.1:3/v1", protocol: "openai", key: "sk-own-3333", defaultModel: "m" });
  writeFileSync(join(rolesDir, "coder.json"), JSON.stringify({ id: "coder", name: "码匠", persona: "p", runtime: "chat", accounts: [{ id: "own", use: mine.id, priority: -100 }, { id: "shared", use: "*" }] }));
  writeFileSync(join(rolesDir, "scholar.json"), JSON.stringify({ id: "scholar", name: "学者", persona: "p", runtime: "chat", accounts: [{ id: "shared", use: "*" }] }));
  const crane = new Crane({ home, rolesDir });
  const coder = (crane.agent("coder").pool.status() as any[]).map((s) => s.poolProvider);
  assert.deepEqual(coder, [mine.id, a.id, b.id], "own key first, then the shared pool in order");
  const scholar = (crane.agent("scholar").pool.status() as any[]).map((s) => s.poolProvider);
  assert.deepEqual(scholar, [a.id, b.id], "the shared pool never includes another role's private provider");
  assert.throws(() => vault.expand({ id: "x", use: mine.id }, "scholar"), /another role/);
});

test("自动化: a run records how it ended — done, passed for a (pass) reply, error for a failed turn", async () => {
  const model = await fakeModel([{ text: "简报写好了" }, { text: "(pass)" }]);
  const { home, rolesDir } = tempHome([{ id: "scholar", name: "学者", persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "k-123456789" }] }]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  const tok = devices.create("test").token;
  const call = (path: string, init: any = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" } });
  const settle = async (id: string) => { for (let i = 0; i < 300; i++) { const a = crane.automations.get(id)!; if (a.lastStatus !== "started") return a; await new Promise((r) => setTimeout(r, 10)); } throw new Error("run never settled"); };
  try {
    const a = await (await call("/automations", { method: "POST", body: JSON.stringify({ role: "scholar", title: "早报", prompt: "写简报", schedule: { kind: "daily", at: "09:00" } }) })).json();
    assert.equal((await (await call(`/automations/${a.id}/run`, { method: "POST" })).json()).lastStatus, "started");
    assert.equal((await settle(a.id)).lastStatus, "done");
    await call(`/automations/${a.id}/run`, { method: "POST" });
    assert.equal((await settle(a.id)).lastStatus, "passed", "nothing to report is not an error");
    await model.close();
    await call(`/automations/${a.id}/run`, { method: "POST" });
    const failed = await settle(a.id);
    assert.equal(failed.lastStatus, "error");
    assert.ok(failed.lastError);
    const listed = (await (await call("/automations?role=scholar")).json())[0];
    assert.equal(listed.lastStatus, "error", "the status survives a reload of the list");
  } finally { server.close(); await model.close().catch(() => {}); }
});

test("自动化: a one-off follow-up fires once at its time, then turns itself off", async () => {
  const { home, rolesDir } = tempHome([{ id: "scholar", name: "学者", persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:9", model: "m", apiKey: "k-123456789" }] }]);
  const crane = new Crane({ home, rolesDir });
  const autos = crane.automations;
  assert.throws(() => autos.create({ role: "scholar", prompt: "x", schedule: { kind: "once", date: "2026-02-30", at: "09:00" } }), /YYYY-MM-DD/);
  assert.throws(() => autos.create({ role: "scholar", prompt: "x", schedule: { kind: "once", date: "2020-01-01", at: "09:00" } }), /already passed/);
  const soon = new Date(Date.now() + 3600_000);
  const date = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, "0")}-${String(soon.getDate()).padStart(2, "0")}`;
  const at = `${String(soon.getHours()).padStart(2, "0")}:${String(soon.getMinutes()).padStart(2, "0")}`;
  const a = autos.create({ role: "scholar", prompt: "看看回复", schedule: { kind: "once", date, at } });
  assert.match(when(a.schedule), /一次$/);
  assert.equal(nextRun(a), new Date(soon.getFullYear(), soon.getMonth(), soon.getDate(), soon.getHours(), soon.getMinutes()).getTime());
  let started = 0;
  autos.tick(() => { started++; }, Date.now());
  assert.equal(started, 0, "not yet");
  autos.tick(() => { started++; }, Date.now() + 2 * 3600_000);
  assert.equal(started, 1);
  assert.equal(autos.get(a.id)!.enabled, false, "done once it has run");
  autos.update(a.id, { enabled: true });
  autos.tick(() => { started++; }, Date.now() + 3 * 3600_000);
  assert.equal(started, 1, "a fired follow-up never fires again by itself");
  await crane.close();
});
