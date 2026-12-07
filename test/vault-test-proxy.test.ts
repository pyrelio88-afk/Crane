/**
 * 算力舱渠道「测试」按钮必须和真实对话请求走同一条专属代理路径（fail-closed）。
 * 复现：渠道绑定的代理已断开时，旧实现仍用普通 fetch 直连上游并显示「连通正常」。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeConnectProxy } from "./helpers-proxy.ts";
import { ProviderVault } from "../src/vault.ts";
import { proxiedFetch } from "../src/net/proxied-fetch.ts";

const KEY = "sk-vault-probe-proxy-000000";

async function fakeUpstream(t: TestContext) {
  const requests: { method?: string; url?: string; auth?: string }[] = [];
  const server: Server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m-proxy" }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, requests };
}

function vaultIn(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "crane-probe-proxy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const vault = new ProviderVault(home, { userHome: home });
  let secrets: Record<string, string> = {};
  t.mock.method(vault as any, "secrets", () => ({ ...secrets }));
  t.mock.method(vault as any, "writeSecrets", (value: Record<string, string>) => { secrets = { ...value }; });
  return vault;
}

test("probe: a channel whose dedicated proxy is down fails closed — zero upstream requests, no direct fetch", async (t) => {
  const upstream = await fakeUpstream(t);
  const proxy = await fakeConnectProxy();
  const deadPort = proxy.port;
  await proxy.close(); // 代理已断开
  const vault = vaultIn(t);
  const p = vault.add({ name: "px", baseUrl: upstream.url, key: KEY, proxies: [`http://pu:pp@127.0.0.1:${deadPort}`] });
  let directCalls = 0;
  const direct = (async (...args: Parameters<typeof fetch>) => { directCalls++; return fetch(...args); }) as typeof fetch;
  const r = await vault.test(p.id, undefined, direct, proxiedFetch);
  assert.equal(r.ok, false, "proxy down must not report 连通正常");
  assert.match(r.error ?? "", /专属代理不可用.*已拒绝直连/);
  assert.ok(!(r.error ?? "").includes("pp@"), "proxy credentials never appear in the error");
  assert.equal(upstream.requests.length, 0, "no request reached the upstream");
  assert.equal(directCalls, 0, "the plain (direct) fetch was never used");
  assert.equal(vault.get(p.id)!.keyChecks?.[p.keys[0].id]?.ok, false);
});

test("probe: a channel with a live dedicated proxy sends the model-list GET through that proxy only", async (t) => {
  const upstream = await fakeUpstream(t);
  const proxy = await fakeConnectProxy();
  t.after(() => proxy.close());
  const vault = vaultIn(t);
  const p = vault.add({ name: "px", baseUrl: upstream.url, key: KEY, proxies: [`http://pu:pp@127.0.0.1:${proxy.port}`] });
  let directCalls = 0;
  const direct = (async (...args: Parameters<typeof fetch>) => { directCalls++; return fetch(...args); }) as typeof fetch;
  const r = await vault.test(p.id, undefined, direct, proxiedFetch);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.models, ["m-proxy"]);
  assert.equal(proxy.seen.length, 1, "exactly one tunnel through the channel's proxy");
  assert.equal(directCalls, 0);
  assert.equal(upstream.requests.length, 1);
  assert.equal(upstream.requests[0].method, "GET");
  assert.equal(upstream.requests[0].url, "/v1/models");
  assert.equal(upstream.requests[0].auth, `Bearer ${KEY}`);
});

test("probe: proxies configured but unreadable (locked/reset store) fail closed without any request", async (t) => {
  const upstream = await fakeUpstream(t);
  const vault = vaultIn(t);
  const p = vault.add({ name: "px", baseUrl: upstream.url, key: KEY, proxies: ["http://pu:pp@127.0.0.1:9"] });
  t.mock.method(vault as any, "readProxies", () => []);
  let directCalls = 0;
  const r = await vault.test(p.id, undefined, (async () => { directCalls++; return new Response("{}"); }) as typeof fetch, proxiedFetch);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /专属代理不可用.*已拒绝直连/);
  assert.equal(directCalls, 0);
  assert.equal(upstream.requests.length, 0);
});

test("probe: a channel without a proxy keeps using the plain fetch path", async (t) => {
  const upstream = await fakeUpstream(t);
  const vault = vaultIn(t);
  const p = vault.add({ name: "plain", baseUrl: upstream.url, key: KEY });
  let directCalls = 0;
  const direct = (async (...args: Parameters<typeof fetch>) => { directCalls++; return fetch(...args); }) as typeof fetch;
  const r = await vault.test(p.id, undefined, direct, proxiedFetch);
  assert.equal(r.ok, true, r.error);
  assert.equal(directCalls, 1);
  assert.equal(upstream.requests.length, 1);
});

test("probe: a proxied channel probed without the proxy transport fails closed instead of going direct", async (t) => {
  const upstream = await fakeUpstream(t);
  const proxy = await fakeConnectProxy();
  t.after(() => proxy.close());
  const vault = vaultIn(t);
  const p = vault.add({ name: "px", baseUrl: upstream.url, key: KEY, proxies: [`http://pu:pp@127.0.0.1:${proxy.port}`] });
  let directCalls = 0;
  const r = await vault.test(p.id, undefined, (async () => { directCalls++; return new Response("{}"); }) as typeof fetch);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /专属代理不可用.*已拒绝直连/);
  assert.equal(directCalls, 0);
  assert.equal(proxy.seen.length, 0);
  assert.equal(upstream.requests.length, 0);
});

test("probe over HTTP (the 测试 button): dead proxy → failure, zero upstream requests, no completion fallback", async (t) => {
  const { tempHome } = await import("./helpers.ts");
  const { Crane } = await import("../src/engine.ts");
  const { startServer } = await import("../src/server.ts");
  const upstream = await fakeUpstream(t);
  const proxy = await fakeConnectProxy();
  const deadPort = proxy.port;
  await proxy.close();
  const dirs = tempHome([{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }] as any);
  const seed = new ProviderVault(dirs.home, { userHome: dirs.home });
  seed.add({ id: "px", name: "Px", protocol: "openai", baseUrl: upstream.url, defaultModel: "m", models: ["m"], proxies: [`http://pu:pp@127.0.0.1:${deadPort}`] });
  seed.addKey("px", KEY, "K");
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d())); });
  const { token } = devices.create("probe");
  const r = await fetch(`http://127.0.0.1:${port}/api/pool/px/test`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
  const body = await r.json() as any;
  assert.equal(r.status, 200);
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /专属代理不可用.*已拒绝直连/);
  assert.equal(upstream.requests.length, 0, "neither the model list nor a completion fallback reached the upstream");
});
