// iter-1203 P0-5（用户第 1 条）：凭据健康状态在角色、网关、Bot 之间共享（src/pool-health.ts）。
// 修复前：角色 A 的 Key 被 429 后，健康状态只记在 state/pool-<A>.json，角色 B 和网关仍会立刻撞上这把 Key。
// 合成数据、本机假上游，不调用真实 LLM。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { AccountPool, keyFingerprint } from "../src/accounts.ts";
import { credentialIdentity, HealthStore } from "../src/pool-health.ts";

type H = (req: IncomingMessage, res: ServerResponse) => void;
const ok = (text: string): H => (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); };
const fail = (code: number, message: string): H => (_q, res) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message } })); };

async function up(t: TestContext, h: H) {
  let hits = 0;
  const s = createServer((req, res) => { hits++; req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits: () => hits };
}

const KEY_A = "sk-iter1203-health-aaaa1111";
const KEY_B = "sk-iter1203-health-bbbb2222";
const msg = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

test("角色 A 的 Key 被 429 后，角色 B 与网关都跳过这把 Key（共享冷却）", async (t) => {
  const a = await up(t, fail(429, "rate limited")), b = await up(t, ok("B"));
  const dirs = tempHome([
    { id: "ra", name: "RA", persona: "a", runtime: "chat", accounts: [{ id: "x", use: "*" }] },
    { id: "rb", name: "RB", persona: "b", runtime: "chat", accounts: [{ id: "y", use: "*" }] },
  ]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  crane.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: a.url, key: KEY_A, defaultModel: "m", models: ["m"], mode: "order" }));
  crane.changePool((v: any) => v.add({ name: "PB", protocol: "openai", baseUrl: b.url, key: KEY_B, defaultModel: "m", models: ["m"], mode: "order" }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });

  const r1 = await crane.agent("ra").pool.complete(msg, { model: "m" });
  assert.equal(r1.text, "B", "role A fails over to B after A's 429");
  assert.equal(a.hits(), 1);

  const r2 = await crane.agent("rb").pool.complete(msg, { model: "m" });
  assert.equal(r2.text, "B");
  assert.equal(a.hits(), 1, "role B does not hit the key role A saw rate-limited");
  const st = crane.agent("rb").pool.status().find((s: any) => s.keyLabel !== undefined && s.cooldownMs > 0);
  assert.ok(st, "role B shows the key as resting");
  assert.equal(st.restKind, "rate_limit");

  const h = { authorization: `Bearer ${devices.create("iter1203m").token}`, "content-type": "application/json" };
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: h, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(a.hits(), 1, "the gateway skips the resting key too");
  assert.ok(b.hits() >= 3);

  const file = join(dirs.home, "state", "pool-health.json");
  assert.ok(existsSync(file), "shared health is persisted");
  const raw = readFileSync(file, "utf8");
  assert.ok(raw.includes(`key:${keyFingerprint(KEY_A)}@`), "recorded by key fingerprint (at its upstream)");
  assert.ok(!raw.includes(KEY_A) && !raw.includes(KEY_B), "never the key itself");
});

test("网关的 401 禁用同样被角色看到；用户重置一次全部解除", async (t) => {
  let n = 0;
  const a = await up(t, (q, res) => { n++; if (n === 1) return fail(401, "invalid api key")(q, res); ok("A")(q, res); });
  const b = await up(t, ok("B"));
  const dirs = tempHome([{ id: "ra", name: "RA", persona: "a", runtime: "chat", accounts: [{ id: "x", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  crane.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: a.url, key: KEY_A, defaultModel: "m", models: ["m"], mode: "order" }));
  crane.changePool((v: any) => v.add({ name: "PB", protocol: "openai", baseUrl: b.url, key: KEY_B, defaultModel: "m", models: ["m"], mode: "order" }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const h = { authorization: `Bearer ${devices.create("iter1203m").token}`, "content-type": "application/json" };
  const call = async () => { const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: h, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }); await r.text(); return r.status; };
  assert.equal(await call(), 200);
  assert.equal(a.hits(), 1);
  const r = await crane.agent("ra").pool.complete(msg, { model: "m" });
  assert.equal(r.text, "B");
  assert.equal(a.hits(), 1, "the role skips the key the gateway saw 401");
  assert.ok(crane.agent("ra").pool.status().some((s: any) => /auth 401/.test(s.disabled ?? "")));
  await fetch(`http://127.0.0.1:${port}/api/pool/reset`, { method: "POST", headers: h });
  const again = await crane.agent("ra").pool.complete(msg, { model: "m" });
  assert.equal(again.text, "A", "reset lifts the shared disable for every caller");
});

test("旧的 state/pool-<role>.json（version 1）在首次加载时并入共享存储：取最晚冷却、禁用取并集", () => {
  const dirs = tempHome([]);
  const state = join(dirs.home, "state");
  mkdirSync(state, { recursive: true });
  const now = Date.now();
  const cfg = (id: string) => ({ id, provider: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: KEY_A });
  writeFileSync(join(state, "pool-r1.json"), JSON.stringify({ version: 1, accounts: { s1: { cooldownUntil: now + 60_000, restKind: "rate_limit", streak: 1, fails: 1, unsupported: { other: now + 3_600_000 } } } }));
  writeFileSync(join(state, "pool-r2.json"), JSON.stringify({ version: 1, accounts: { s2: { cooldownUntil: now + 600_000, restKind: "server", streak: 2, fails: 2, unsupported: {} } } }));
  const p1 = new AccountPool([cfg("s1")] as any, { stateFile: join(state, "pool-r1.json") });
  const p2 = new AccountPool([cfg("s2")] as any, { stateFile: join(state, "pool-r2.json") });
  const s1 = p1.status()[0], s2 = p2.status()[0];
  assert.ok(s1.cooldownMs > 500_000 && s2.cooldownMs > 500_000, "the later cooldown wins for both roles");
  assert.equal(s1.restKind, "server");
  assert.deepEqual(s2.unsupported, ["other"], "model marks merge");
  p1.saveState();
  const v2 = JSON.parse(readFileSync(join(state, "pool-r1.json"), "utf8"));
  assert.equal(v2.version, 2, "role files are rewritten as version 2 (shared fields are a snapshot only)");
  const shared = JSON.parse(readFileSync(join(state, "pool-health.json"), "utf8")).credentials;
  assert.ok(shared[credentialIdentity(cfg("s1") as any)].cooldownUntil >= now + 600_000);
  // A reset through one role lifts the credential for the other one too.
  p2.reset("s2");
  assert.equal(p1.status()[0].cooldownMs, 0);
  assert.ok(HealthStore.forStateDir(state).peek(credentialIdentity(cfg("s1") as any))?.cooldownUntil === 0);
});

test("凭据身份：Key 指纹、插件 handle、ChatGPT 账号、无 Key 槽位各自独立", () => {
  const base = { id: "s", provider: "openai", baseUrl: "http://x/v1", model: "m" } as any;
  assert.match(credentialIdentity({ ...base, apiKey: KEY_A }), new RegExp(`^key:${keyFingerprint(KEY_A)}@[0-9a-f]{8}$`));
  assert.notEqual(credentialIdentity({ ...base, apiKey: KEY_A }), credentialIdentity({ ...base, baseUrl: "http://y/v1", apiKey: KEY_A }), "same key on two upstreams: two credentials");
  assert.equal(credentialIdentity({ ...base, apiKey: KEY_A }), credentialIdentity({ ...base, id: "other-role.slot", baseUrl: "http://X/v1/", apiKey: KEY_A }), "same key, same upstream: one credential");
  assert.equal(credentialIdentity({ ...base, pluginAccount: { id: "p", handle: "ph_1" } }), "plugin:p:ph_1");
  assert.equal(credentialIdentity({ ...base, chatgptProfile: "c1" }), "chatgpt:c1");
  assert.notEqual(credentialIdentity({ ...base, id: "a", keyOptional: true }), credentialIdentity({ ...base, id: "b", keyOptional: true }), "keyless slots are never merged");
});
