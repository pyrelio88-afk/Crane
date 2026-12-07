// RB1 / BC-22 + BC-28（BUG-AUDIT-CORE.md 第二部分，改写自 p2/n03-key-leak.ts、p2/n08-own-token-redact.ts）。
// BC-22：上游 401 回显号池 Key（"Incorrect API key provided: <key>"）时，无厂商前缀的 Key（智谱 `<hex>.<…>`、32 位 hex、短 sk-）
//        不再原样进网关错误响应和 usage/*.jsonl：号池凭证库读出/写入的每个值都登记为已知值，错误出口再过一次 redactText。
// BC-28：Crane 自己的设备令牌 crd_…、网关令牌 crg_… 在常见上下文里被脱敏（规则 + 网关令牌登记为已知值）。
// 合成数据：假 Key、本机假上游（401 回显 Authorization）。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { DeviceStore } from "../src/auth.ts";
import { clearKnownSecrets, redactText, registerPoolSecrets } from "../src/security/redact.ts";
import { testPoolPluginAccount } from "../src/pool-plugin-test.ts";
import { PluginHost } from "../src/plugins/host-worker.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `rb1-bc22-${p}`));
// Fake keys in the three prefix-less shapes the audit found leaking.
const KEYS = { zhipu: "3f9a1c7e5b2d4f608a1b3c5d7e9f0a2b.Xk3pQ9mZr7TtLw2v", hex32: "9c1e4b7a2d5f8e0b3a6c9d2f5e8b1a4c", shortsk: "sk-a1b2c3d4e5f6g7" };

async function echo401(t: TestContext) {
  const s = createServer((q, res) => {
    q.resume();
    q.on("end", () => {
      const k = String(q.headers.authorization ?? "").replace(/^Bearer /, "");
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${k}. You can find your API key at https://example.invalid/keys.`, type: "invalid_request_error", code: "invalid_api_key" } }));
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return `http://127.0.0.1:${(s.address() as any).port}/v1`;
}

const walk = (d: string, out: string[] = []): string[] => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p, out); else out.push(p); } return out; };

test("BC-22: an upstream 401 echoing a prefix-less pool key leaks it to neither the gateway responses (both ports) nor any file but the credential store", async (t) => {
  const home = tmp("h-");
  const crane = new Crane({ home, userHome: tmp("u-") });
  for (const [name, key] of Object.entries(KEYS)) {
    const url = await echo401(t);
    crane.changePool((v: any) => v.add({ name: `P-${name}`, protocol: "openai", baseUrl: url, key, defaultModel: `m-${name}`, models: [`m-${name}`] }));
  }
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const main = { origin: `http://127.0.0.1:${port}`, token: devices.create("rb1").token };
  const st = await crane.gateway.updateConfig({ enabled: true, port: 0 });
  const gw = { origin: `http://127.0.0.1:${st.actualPort}`, token: crane.gateway.ensureToken() };

  const bodies: string[] = [];
  for (const ep of [main, gw]) for (const name of Object.keys(KEYS)) for (const stream of [false, true]) {
    await crane.gateway.resetPools(); // every request reaches the upstream again
    const r = await fetch(`${ep.origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${ep.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: `m-${name}`, stream, messages: [{ role: "user", content: "hi" }] }) });
    bodies.push(`${ep.origin} ${name} ${stream} → ${r.status} ${await r.text()}`);
  }
  assert.ok(bodies.some((b) => /Incorrect API key provided: «secret:pool:/.test(b)), "the upstream's explanation survives with the key replaced");
  const files = walk(home).filter((f) => !/secrets|keys\.json|vault|pool\.json$|providers\.json/.test(f));
  assert.ok(files.some((f) => /usage/.test(f)), "the usage ledger was written");
  for (const [name, key] of Object.entries(KEYS)) {
    assert.deepEqual(bodies.filter((b) => b.includes(key)), [], `${name}: not in any HTTP response`);
    assert.deepEqual(files.filter((f) => readFileSync(f, "latin1").includes(key)).map((f) => f.slice(home.length)), [], `${name}: not in any file`);
  }
});

test("BC-22: a key changed in the pool is redacted from the moment it is saved", (t) => {
  const crane = new Crane({ home: tmp("h-"), userHome: tmp("u-") });
  t.after(() => crane.close());
  const fresh = "7d2c9e1f4a6b8d0c2e4f6a8b0c2d4e6f";
  assert.equal(redactText(`echo ${fresh}`), `echo ${fresh}`, "control: unknown before it is saved");
  crane.changePool((v: any) => v.add({ name: "P-new", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", key: fresh, defaultModel: "m", models: ["m"] }));
  assert.match(redactText(`echo ${fresh}`), /^echo «secret:pool:[0-9a-f]{8}»$/);
});

test("BC-28: device crd_ and gateway crg_ tokens are redacted in the usual contexts", (t) => {
  const dev = new DeviceStore(tmp("d-")).create("phone").token;
  const crg = "crg_AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  for (const s of [dev, `token: ${crg}`, `gateway:\n  token: ${crg}`, `curl -s localhost:7788/v1/models -H 'x-crane-token: ${crg}'`, `CRANE_GATEWAY_TOKEN=${crg}`]) {
    const r = redactText(s);
    assert.notEqual(r, s, JSON.stringify(s));
    assert.ok(!r.includes(dev) && !r.includes(crg), JSON.stringify(r));
  }
  // The live gateway token is also a known value, whatever its shape.
  const crane = new Crane({ home: tmp("h-"), userHome: tmp("u-") });
  t.after(() => crane.close());
  const live = crane.gateway.ensureToken();
  assert.ok(!redactText(`token=${live} trailing`).includes(live));
  assert.equal(redactText("crd_short"), "crd_short", "short non-token words are left alone");
});

// RB1 评审 M-1：/api/pool/:pid/test 的 /models 探测 401 后改发一次真实 completion，上游 401 回显的 Key 曾原样进 HTTP 200 响应体。
// 场景按真实启动：keys.json 已存在，新进程（clearKnownSecrets）只靠读取路径登记。
test("BC-22 (RB1 M-1): POST /api/pool/:pid/test never returns the pool key an upstream 401 echoes (single key and all)", async (t) => {
  const home = tmp("h-"), userHome = tmp("u-");
  const url = await echo401(t);
  const first = new Crane({ home, userHome });
  first.changePool((v: any) => v.add({ name: "P-hex", protocol: "openai", baseUrl: url, key: KEYS.hex32, defaultModel: "m-hex", models: ["m-hex"] }));
  const pid = first.vault.list()[0].id;
  first.close();
  clearKnownSecrets(); // a fresh process: nothing registered yet
  const crane = new Crane({ home, userHome });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { server.closeAllConnections?.(); server.close(); crane.close(); });
  const headers = { authorization: `Bearer ${devices.create("rb1").token}`, "content-type": "application/json" };
  const bodies: string[] = [];
  for (const body of [{}, { all: true }]) {
    const r = await fetch(`http://127.0.0.1:${port}/api/pool/${pid}/test`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(r.status, 200);
    bodies.push(await r.text());
  }
  for (const b of bodies) {
    assert.ok(!b.includes(KEYS.hex32), `pool test response leaks the key: ${b}`);
    assert.match(b, /"ok":false/);
    assert.match(b, /«secret:pool:[0-9a-f]{8}»/, "the upstream's explanation survives with the key replaced");
  }
});

test("BC-22 (RB1 M-1): the plugin-account pool test redacts a known secret in the error it returns", async () => {
  const leaked = "5e8b1a4c9c1e4b7a2d5f8e0b3a6c9d2f";
  clearKnownSecrets();
  registerPoolSecrets({ k: leaked }); // the way the vault registers what it reads
  const p: any = { id: "p1", models: ["m"], defaultModel: "m", keys: [], accounts: [] };
  const account: any = { id: "a1", enabled: true, plugin: { id: "plug", handle: "h" } };
  const host = { completeAccount: async () => { throw new Error(`upstream 401: Incorrect API key provided: ${leaked}.`); } };
  const vault = { view: () => ({ accounts: [{ id: "a1" }] }) } as any;
  const out = await testPoolPluginAccount(host as any, vault, p, account);
  assert.equal(out.ok, false);
  assert.ok(!String(out.error).includes(leaked), String(out.error));
  assert.match(String(out.error), /Incorrect API key provided: «secret:pool:[0-9a-f]{8}»/);
});

// RB1 评审 S-4：真实启动时 keys.json 早已存在，号池 Key 只能靠 ProviderVault 读出时登记（读取路径），不经过 changePool 写入。
// 新进程（clearKnownSecrets）→ new Crane → 两端口 401 回显：响应与凭证库以外的文件里都没有明文。
test("BC-22 (RB1 S-4): after a restart the pool keys are registered from the read path — no plaintext in either port's responses or any file", async (t) => {
  const home = tmp("h-"), userHome = tmp("u-");
  const first = new Crane({ home, userHome });
  for (const [name, key] of Object.entries(KEYS)) {
    const url = await echo401(t);
    first.changePool((v: any) => v.add({ name: `P-${name}`, protocol: "openai", baseUrl: url, key, defaultModel: `m-${name}`, models: [`m-${name}`] }));
  }
  first.close();
  clearKnownSecrets(); // a fresh process: keys.json is on disk, nothing registered
  for (const key of Object.values(KEYS)) assert.equal(redactText(`x ${key}`), `x ${key}`, "control: unknown before the vault reads it");
  const crane = new Crane({ home, userHome });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const main = { origin: `http://127.0.0.1:${port}`, token: devices.create("rb1").token };
  const st = await crane.gateway.updateConfig({ enabled: true, port: 0 });
  const gw = { origin: `http://127.0.0.1:${st.actualPort}`, token: crane.gateway.ensureToken() };
  const bodies: string[] = [];
  for (const ep of [main, gw]) for (const name of Object.keys(KEYS)) for (const stream of [false, true]) {
    await crane.gateway.resetPools();
    const r = await fetch(`${ep.origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${ep.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: `m-${name}`, stream, messages: [{ role: "user", content: "hi" }] }) });
    bodies.push(`${ep.origin} ${name} ${stream} → ${r.status} ${await r.text()}`);
  }
  assert.ok(bodies.some((b) => /Incorrect API key provided: «secret:pool:/.test(b)), "the upstream's explanation survives with the key replaced");
  const files = walk(home).filter((f) => !/secrets|keys\.json|vault|pool\.json$|providers\.json/.test(f));
  for (const [name, key] of Object.entries(KEYS)) {
    assert.deepEqual(bodies.filter((b) => b.includes(key)), [], `${name}: not in any HTTP response`);
    assert.deepEqual(files.filter((f) => readFileSync(f, "latin1").includes(key)).map((f) => f.slice(home.length)), [], `${name}: not in any file`);
  }
});

// RB1 评审 S-5（RB1-G2① 低成本部分）：插件 OAuth 账号凭据（secrets/plugin-accounts.json）登记为已知值——
// 写入时（登录/导入/后台刷新）与读取时（启动、取用）都登记；账号名 label、邮箱等非凭据字段不登记。
test("BC-22 (RB1 S-5): plugin account credentials are known secrets from the moment they are saved and again after a restart", () => {
  const home = tmp("h-");
  const tok = { access: "b7e2c91f04d8a3e65f1c2d7a9b0e4f83", refresh: "4c8e1a7f2b9d03e6a5c7f1b2d8e04a9c", cookie: "e1f04d8a3e65b7e2c91f1c2d7a9b0f38" }; // prefix-less: only the known-value layer catches them
  const email = "someone.plugin@example.com";
  clearKnownSecrets();
  const host = new PluginHost(home, new PluginRegistry(home));
  const ref = host.saveAccountSecret("plug", { access_token: tok.access, nested: { refresh_token: tok.refresh }, cookies: [tok.cookie], email }, "My account");
  for (const v of Object.values(tok)) assert.match(redactText(`upstream 401: ${v}`), /^upstream 401: «secret:plugin:[0-9a-f]{8}»$/, "redacted from the save");
  assert.equal(redactText(`hi ${email}`), `hi ${email}`, "a non-credential field is not registered");
  assert.equal(redactText("My account"), "My account", "the label is not registered");
  const refreshed = "0a9c4c8e1a7f2b9d03e6a5c7f1b2d8e4";
  host.updateAccountSecret("plug", ref.handle, { access_token: refreshed });
  assert.ok(!redactText(refreshed).includes(refreshed), "a background refresh is registered too");

  clearKnownSecrets(); // a fresh process
  assert.equal(redactText(`x ${refreshed}`), `x ${refreshed}`, "control: unknown before the store is read");
  new PluginHost(home, new PluginRegistry(home));
  assert.match(redactText(`x ${refreshed}`), /^x «secret:plugin:[0-9a-f]{8}»$/, "registered at startup from the read path");
});
