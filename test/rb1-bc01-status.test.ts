// RB1 / BC-01（/workspace/crane/audit/core/BUG-AUDIT-CORE.md，改写自 bc-gw-status.ts、bc-plugin.ts A 段）：
// 上游错误里的厂商数字码（智谱 "1301"、OneAPI 类 20015）或插件 worker 回报的 status 不再直接进 writeHead。
// 修复前：writeHead 抛 ERR_HTTP_INVALID_STATUS_CODE → 未处理的 rejection、请求挂死，一分钟 21 次就让崩溃守卫退出 Core。
// 修复后：一律 502，原值放在 upstreamStatus / upstream_status；0 个未处理 rejection，崩溃守卫不触发。合成数据，本机假上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { installCrashGuard } from "../src/crash-guard.ts";
import { errorStatusOf, narrowErrorStatus, writableJsonReply } from "../src/http-status.ts";
import { streamError } from "../src/providers/sse.ts";
import { writeGatewayError } from "../src/gateway/errors.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `rb1-bc01-${p}`));

async function upstream(t: TestContext, h: (req: IncomingMessage, res: ServerResponse) => void) {
  const s = createServer((req, res) => { req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return `http://127.0.0.1:${(s.address() as any).port}/v1`;
}

/** Count unhandled rejections and arm the real crash guard (default 20 errors / 60 s) with an exit stub. */
function guard(t: TestContext) {
  const seen = { rejections: 0, exits: 0 };
  const count = () => { seen.rejections++; };
  process.on("unhandledRejection", count);
  const uninstall = installCrashGuard({ log: () => {}, exit: () => { seen.exits++; } });
  t.after(() => { uninstall(); process.off("unhandledRejection", count); });
  return seen;
}

async function serve(t: TestContext, crane: Crane) {
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.pluginHost.closeAll().catch(() => {}); crane.close(); });
  const { token } = devices.create("rb1");
  const chat = (model: string, stream = false) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST", signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
  });
  return { chat, port, token };
}

test("BC-01 unit: only 400–599 is written as an error status; vendor codes become 502 with the original kept", () => {
  assert.deepEqual(narrowErrorStatus(429), { status: 429 });
  assert.deepEqual(narrowErrorStatus(1301), { status: 502, upstreamStatus: 1301 });
  assert.deepEqual(narrowErrorStatus(200), { status: 502, upstreamStatus: 200 });
  assert.deepEqual(narrowErrorStatus("404"), { status: 502, upstreamStatus: "404" });
  assert.deepEqual(errorStatusOf(new Error("x")), { status: 500 });
  assert.deepEqual(errorStatusOf({ status: 20015 }), { status: 502, upstreamStatus: 20015 });
  assert.deepEqual(writableJsonReply(201, { ok: 1 }), { status: 201, body: { ok: 1 } });
  assert.deepEqual(writableJsonReply(1000, { error: "e" }), { status: 502, body: { error: "e", upstreamStatus: 1000 } });
  const zhipu = streamError("openai", { code: "1301", message: "contentFilter" });
  assert.equal(zhipu.status, 502);
  assert.equal((zhipu as any).vendorCode, 1301);
  assert.equal(streamError("openai", { code: 429, message: "slow down" }).status, 429);
  assert.equal(streamError("anthropic", { type: "overloaded_error", message: "busy" }).status, 529);
});

test("RL1-21 unit: the gateway error body carries whitelisted codes (proxy_unavailable) and never internal ones", () => {
  const reply = () => { const out: any = { status: 0, body: "" }; return Object.assign(out, { headersSent: false, writeHead: (s: number) => { out.status = s; }, end: (b: string) => { out.body = b; }, destroy: () => {} }); };
  const a = reply();
  writeGatewayError(a as any, Object.assign(new Error("proxy unavailable"), { status: 503, code: "proxy_unavailable" }));
  assert.equal(a.status, 503);
  assert.equal(JSON.parse(a.body).error.code, "proxy_unavailable");
  const b = reply();
  writeGatewayError(b as any, Object.assign(new Error("x"), { status: 500, code: "ERR_SOMETHING_INTERNAL" }));
  assert.equal(JSON.parse(b.body).error.code, undefined);
});

test("BC-01 unit: a gateway error reply never throws; a failed write destroys the socket instead of hanging", () => {
  let destroyed = false;
  const res = { headersSent: false, writeHead: () => { throw Object.assign(new Error("boom"), { code: "ERR_HTTP_INVALID_STATUS_CODE" }); }, end: () => {}, destroy: () => { destroyed = true; } };
  assert.doesNotThrow(() => writeGatewayError(res as any, Object.assign(new Error("x"), { status: 404 })));
  assert.equal(destroyed, true);
});

test("BC-01 main port: SSE in-stream code 1301 and HTTP 200 JSON code 20015 answer 502 promptly — 21 requests, 0 unhandled rejections, crash guard not tripped", async (t) => {
  const seen = guard(t);
  const sse = await upstream(t, (_q, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: {"error":{"code":"1301","message":"contentFilter: unsafe content"}}\n\n`); });
  const js = await upstream(t, (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(`{"error":{"code":20015,"message":"length of prompt_tokens must be less than max_seq_len"}}`); });
  const crane = new Crane({ home: tmp("h-"), userHome: tmp("u-") });
  crane.changePool((v: any) => v.add({ name: "Z", protocol: "openai", baseUrl: sse, key: "sk-zzzzzzzzzzzz9999", defaultModel: "glm-sse", models: ["glm-sse"] }));
  crane.changePool((v: any) => v.add({ name: "Y", protocol: "openai", baseUrl: js, key: "sk-yyyyyyyyyyyy8888", defaultModel: "glm-json", models: ["glm-json"] }));
  const { chat } = await serve(t, crane);
  const statuses: number[] = [];
  for (let i = 0; i < 21; i++) {
    const r = await chat(i % 2 ? "glm-json" : "glm-sse", i % 4 >= 2);
    await r.text();
    statuses.push(r.status);
  }
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(statuses.every((s) => s >= 400 && s <= 599), `statuses: ${statuses.join(",")}`);
  assert.ok(statuses.includes(502), "a vendor code answers 502");
  assert.equal(seen.rejections, 0, "no unhandled rejection");
  assert.equal(seen.exits, 0, "the crash guard did not exit Core");
});

test("BC-01 gateway port: a vendor code answers 502 in the OpenAI error shape, no unhandled rejection", async (t) => {
  const seen = guard(t);
  const sse = await upstream(t, (_q, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: {"error":{"code":"1301","message":"contentFilter"}}\n\n`); });
  const crane = new Crane({ home: tmp("h-"), userHome: tmp("u-") });
  crane.changePool((v: any) => v.add({ name: "Z", protocol: "openai", baseUrl: sse, key: "sk-zzzzzzzzzzzz9999", defaultModel: "glm", models: ["glm"] }));
  await serve(t, crane);
  const st = await crane.gateway.updateConfig({ enabled: true, port: 0 });
  const token = crane.gateway.ensureToken();
  const r = await fetch(`http://127.0.0.1:${st.actualPort}/v1/chat/completions`, {
    method: "POST", signal: AbortSignal.timeout(5000), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "glm", messages: [{ role: "user", content: "hi" }] }),
  });
  const body: any = await r.json();
  assert.equal(r.status, 502);
  assert.equal(typeof body.error.message, "string");
  assert.equal(seen.rejections, 0);
  assert.equal(seen.exits, 0);
});

test("BC-01 plugin: a worker status of 1000 answers 502, not a hung request with an unhandled rejection", async (t) => {
  const seen = guard(t);
  const home = tmp("p-");
  const dir = join(home, "plugins", "local", "rb1-plug");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rb1-plug", version: "1.0.0", type: "module", main: "index.mjs" }));
  writeFileSync(join(dir, "index.mjs"), `export default { async translateAndFetch() { throw Object.assign(new Error("plugin says no"), { status: 1000 }); } };`);
  new PluginRegistry(home).recordInstall({ id: "rb1-plug", kind: "provider-auth", name: "rb1", version: "1.0.0", enabled: true,
    installDir: dir, entryPath: join(dir, "index.mjs"), source: { type: "local", path: dir }, riskStatus: "active",
    egressAllow: ["api.example.invalid"], agents: ["*"], installedAt: 1, updatedAt: 1 } as any);
  const crane = new Crane({ home, userHome: tmp("pu-") });
  const { chat } = await serve(t, crane);
  const r = await chat("plugin:rb1-plug/badstatus");
  await r.text();
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.status, 502, "an out-of-range plugin status answers 502");
  assert.equal(seen.rejections, 0);
  assert.equal(seen.exits, 0);
});
