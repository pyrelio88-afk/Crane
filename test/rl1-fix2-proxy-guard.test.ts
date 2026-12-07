// RL1 修复复审 R-1/R-3/R-5（docs/reviews/RL1-review.md「修复复审」，docs/architecture/PROGRESS.md RL1 节，TASKS.md RL1）。
// R-1：读不到 1:1 专属代理的账号，网关 /v1/*、`crane accounts test`、POST /api/pool/:id/test（插件分支）都不发请求。
// 合成数据：假 Key、假代理、本机计数假上游；插件宿主的 completeAccount 用计数桩代替。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { startServer } from "../src/server.ts";
import { PROXY_UNAVAILABLE } from "../src/security/secret-store.ts";
import { resetLockedCredentials, RESET_CONFIRMATION } from "../src/security/credential-reset.ts";
import { tokenFingerprint } from "../src/gateway/token.ts";
import { tempHome } from "./helpers.ts";
import { fakeConnectProxy } from "./helpers-proxy.ts";

const envelope = (tag: string) => JSON.stringify({ format: "crane-secrets", version: 1, algorithm: "dpapi-current-user", ciphertext: Buffer.from(`not-decryptable-${tag}`).toString("base64") });
const role = { id: "coder", name: "coder", persona: "p", runtime: "chat", model: "m", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "pool", use: "*" }] };

/** A fake OpenAI-compatible upstream that counts every request it receives. */
async function countingUpstream(t: TestContext) {
  const hits = { n: 0 };
  const server: Server = createServer((req, res) => {
    hits.n++;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c1", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return { hits, baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1` };
}

/** Count (and answer) every plugin-account request instead of starting a plugin worker. */
function countPluginCalls(t: TestContext, crane: Crane) {
  const calls = { n: 0 };
  t.mock.method(crane.pluginHost, "completeAccount", async () => { calls.n++; return { text: "OK", toolCalls: [], stop: "end" }; });
  return calls;
}

/**
 * Two providers behind a configured 1:1 proxy, both pointing at the counting upstream:
 * `local` (keyless) and `plug` (only a plugin OAuth account, no keys). `lose()` resets the store so the
 * proxy URLs are gone while the proxy metadata stays — the "需重新填写代理" state.
 */
async function proxiedHome(t: TestContext) {
  const { home, rolesDir } = tempHome([role]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const upstream = await countingUpstream(t);
  const vault = new ProviderVault(home, { userHome: home });
  // A9: a readable 1:1 proxy is really used now, so the control path needs a live (fake, loopback) proxy.
  const proxy = await fakeConnectProxy();
  t.after(() => proxy.close());
  const proxies = [`http://user:pw@127.0.0.1:${proxy.port}`];
  vault.add({ id: "local", name: "Local", protocol: "openai", baseUrl: upstream.baseUrl, keyOptional: true, defaultModel: "m", models: ["m"], proxies });
  vault.add({ id: "plug", name: "Plug", protocol: "openai", baseUrl: upstream.baseUrl, keyOptional: true, defaultModel: "m", models: ["m"], proxies });
  const open = () => {
    const crane = new Crane({ home, rolesDir, userHome: home });
    t.after(() => crane.close());
    return crane;
  };
  const crane0 = open();
  crane0.changePool((v) => v.upsertPluginAccount({ id: "plug", name: "Plug", protocol: "openai", baseUrl: upstream.baseUrl, pluginId: "rl1-demo", handle: "ph_000000000000bbbb", accountLabel: "P", models: ["m"], defaultModel: "m" }));
  const lose = () => {
    crane0.close();
    writeFileSync(join(home, "secrets", "keys.json"), envelope("keys")); // the home moved to another machine
    resetLockedCredentials(home, RESET_CONFIRMATION);
    return open();
  };
  return { home, crane0, upstream, lose };
}

async function startGateway(crane: Crane) {
  const status = await crane.gateway.updateConfig({ enabled: true, port: 0 });
  const token = crane.gateway.ensureToken();
  return async (model: string) => {
    const r = await fetch(`http://127.0.0.1:${status.actualPort}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });
    return { status: r.status, body: await r.json() as any };
  };
}

test("RL1 R-1 gateway: /v1/chat/completions never sends a request for a slot whose 1:1 proxy is unreadable (fake upstream gets 0)", async (t) => {
  const { crane0, upstream, lose } = await proxiedHome(t);
  // Control: while the proxy is readable the same gateway path does reach the upstream and the plugin host.
  const plugin0 = countPluginCalls(t, crane0);
  const call0 = await startGateway(crane0);
  assert.equal((await call0("local/m")).status, 200);
  assert.equal((await call0("plugin:rl1-demo/m")).status, 200);
  assert.equal(upstream.hits.n, 1, "control: the keyless provider was called");
  assert.equal(plugin0.n, 1, "control: the plugin account was called");
  await crane0.gateway.stop();

  const crane = lose();
  const slots = crane.agents.get("coder")!.pool.slots;
  assert.ok(slots.length >= 2 && slots.every((s) => (s.cfg as any).proxyUnavailable), "every slot is behind the lost proxy");
  upstream.hits.n = 0;
  const plugin = countPluginCalls(t, crane);
  const call = await startGateway(crane);
  for (const model of ["local/m", "plugin:rl1-demo/m", "auto"]) {
    const r = await call(model);
    assert.equal(r.status, 503, model);
    assert.equal(r.body.error.message, PROXY_UNAVAILABLE, `${model}: says why`);
    assert.equal(r.body.error.code, "proxy_unavailable", `${model}: machine-readable code in the body (RL1-21)`);
  }
  assert.equal(upstream.hits.n, 0, "the fake upstream received 0 requests");
  assert.equal(plugin.n, 0, "the plugin host received 0 requests");
});

test("RL1 R-1 crane accounts test: an unreadable 1:1 proxy is a config row and the fake upstream gets 0 requests", async (t) => {
  const { crane0, upstream, lose } = await proxiedHome(t);
  const plugin0 = countPluginCalls(t, crane0);
  const before = await crane0.testAccounts("coder");
  assert.ok(before.some((r) => r.ok), "control: testAccounts reaches the upstream while the proxy is readable");
  assert.ok(upstream.hits.n + plugin0.n >= 1);

  const crane = lose();
  upstream.hits.n = 0;
  const plugin = countPluginCalls(t, crane);
  const rows = await crane.testAccounts("coder");
  assert.ok(rows.length >= 2);
  for (const r of rows) {
    assert.equal(r.ok, false);
    assert.equal(r.kind, "config");
    assert.equal(r.message, PROXY_UNAVAILABLE);
    assert.equal(r.latencyMs, 0);
  }
  assert.equal(upstream.hits.n, 0, "the fake upstream received 0 requests");
  assert.equal(plugin.n, 0, "the plugin host received 0 requests");
  const slots = crane.agents.get("coder")!.pool.slots;
  assert.ok(slots.every((s) => !s.st.disabled && !s.st.cooldownUntil), "a config refusal does not penalize the slot");
});

test("RL1 R-1 POST /api/pool/:id/test (plugin account): an unreadable 1:1 proxy is refused before the plugin host is called", async (t) => {
  const { crane0, lose } = await proxiedHome(t);
  const serve = async (crane: Crane) => {
    const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
    t.after(() => new Promise<void>((r) => server.close(() => r())));
    const token = devices.create("rl1-fix2").token;
    return async (body: object) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/pool/plug/test`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as any };
    };
  };
  const plugin0 = countPluginCalls(t, crane0);
  const test0 = await serve(crane0);
  const ok = await test0({});
  assert.equal(ok.body.ok, true, "control: the plugin account is tested while the proxy is readable");
  assert.equal(plugin0.n, 1);
  assert.equal((crane0.vault.view(crane0.vault.get("plug")!) as any).accounts[0].proxyUnavailable, undefined);

  const crane = lose();
  assert.equal((crane.vault.view(crane.vault.get("plug")!) as any).accounts[0].proxyUnavailable, true, "the pool view flags the account like its slot");
  const plugin = countPluginCalls(t, crane);
  const call = await serve(crane);
  const one = await call({});
  assert.equal(one.status, 200);
  assert.deepEqual([one.body.ok, one.body.ms, one.body.error], [false, 0, PROXY_UNAVAILABLE]);
  const all = await call({ all: true });
  assert.deepEqual([all.body.results[0].ok, all.body.results[0].error], [false, PROXY_UNAVAILABLE]);
  assert.equal(plugin.n, 0, "the plugin host received 0 requests");
});

test("RL1 R-3: src/security/reset-confirmation.ts stays dependency-free (the UI imports it as a value)", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "src", "security", "reset-confirmation.ts"), "utf8");
  assert.doesNotMatch(src, /^\s*import\b/m, "no static import");
  assert.doesNotMatch(src, /\bimport\s*\(/, "no dynamic import");
  assert.doesNotMatch(src, /\brequire\s*\(/, "no require");
  assert.doesNotMatch(src, /^\s*export\b[^\n;]*\bfrom\s*["']/m, "no re-export from another module");
});

test("RL1 R-5: an unwritable gateway.json never turns a valid token into a failure; the fingerprint is saved later", async (t) => {
  const { home, rolesDir } = tempHome([role]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // A directory in place of gateway.json: every atomic write of the config fails (read-only home stand-in, works as root too).
  mkdirSync(join(home, "gateway.json", "blocker"), { recursive: true });
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  const token = crane.gateway.ensureToken();
  assert.match(token, /^crg_/);
  const res: any = { status: 0, body: "", headersSent: false, writeHead(s: number) { this.status = s; this.headersSent = true; }, end(b?: string) { this.body = b ?? ""; } };
  await crane.gateway.handleHttpRequest({ url: "/v1/models", method: "GET", headers: { authorization: `Bearer ${token}` } } as any, res);
  assert.equal(res.status, 200, "authorized despite the failed fingerprint write");
  assert.equal(JSON.parse(res.body).object, "list");
  const bad: any = { ...res, status: 0, body: "", headersSent: false };
  await crane.gateway.handleHttpRequest({ url: "/v1/models", method: "GET", headers: { authorization: "Bearer crg_wrong" } } as any, bad);
  assert.equal(bad.status, 401, "a wrong token is still refused");
  // Once the config is writable again, the next config save persists the fingerprint kept in memory.
  rmSync(join(home, "gateway.json"), { recursive: true, force: true });
  await crane.gateway.updateConfig({ maskingEnabled: false });
  assert.equal(JSON.parse(readFileSync(join(home, "gateway.json"), "utf8")).tokenFp, tokenFingerprint(token));
});
