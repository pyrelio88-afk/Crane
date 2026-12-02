// RB1 / BC-03 + BC-12（BUG-AUDIT-CORE.md，改写自 bc-gw-health.ts）：网关共享号池的健康状态。
// BC-12：上游对模型回过 404 model_not_found 后，网关 24 小时内不再先打它（修复前 4 个请求打了 A 4 次）。
// BC-03：一次 401 禁用的槽位，用户在号池点「重置」（POST /api/pool/:pid/reset、POST /api/pool/reset）后网关恢复使用；
//        凭证变了或过了 30 分钟也自动解除（修复前要等 Core 重启）。合成数据，本机假上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { GATEWAY_DISABLE_TTL_MS, gatewayCredId, orderGatewayCandidates } from "../src/gateway/candidates.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `rb1-bc03-${p}`));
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

async function rig(t: TestContext, aH: H) {
  const a = await up(t, aH), b = await up(t, ok("B"));
  const crane = new Crane({ home: tmp("h-"), userHome: tmp("u-") });
  crane.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: a.url, key: "sk-aaaaaaaaaaaa1111", defaultModel: "m", models: ["m"] }));
  crane.changePool((v: any) => v.add({ name: "PB", protocol: "openai", baseUrl: b.url, key: "sk-bbbbbbbbbbbb2222", defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const h = { authorization: `Bearer ${devices.create("rb1").token}`, "content-type": "application/json" };
  const call = async () => { const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: h, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }); await r.text(); return r.status; };
  const api = async (p: string, m = "GET") => (await fetch(`http://127.0.0.1:${port}/api${p}`, { method: m, headers: h })).json() as any;
  return { a, b, call, api, crane };
}

test("BC-12: a slot that answered model_not_found is skipped for that model by the gateway (A hit once over 4 requests)", async (t) => {
  const r = await rig(t, fail(404, "The model `m` does not exist"));
  for (let i = 0; i < 4; i++) assert.equal(await r.call(), 200);
  assert.equal(r.a.hits(), 1, "A was tried once, then marked");
  assert.equal(r.b.hits(), 4);
});

test("BC-03: after a 401 the user's pool reset (per provider and all) brings the gateway slot back", async (t) => {
  let n = 0;
  const r = await rig(t, (q, res) => { n++; if (n === 1) return fail(401, "invalid api key")(q, res); ok("A")(q, res); });
  assert.equal(await r.call(), 200); // A 401 → disabled, B answers
  assert.equal(await r.call(), 200);
  assert.equal(r.a.hits(), 1, "disabled A is skipped before the reset");
  const pa = (await r.api("/pool")).providers.find((p: any) => p.name === "PA");
  await r.api(`/pool/${pa.id}/reset`, "POST");
  assert.equal(await r.call(), 200);
  assert.ok(r.a.hits() >= 2, "per-provider reset reaches the gateway pool");

  // Disable A again, then the global reset.
  n = 0;
  const before = r.a.hits();
  for (let i = 0; i < 4 && r.a.hits() === before; i++) await r.call();
  const disabledAt = r.a.hits();
  await r.call();
  assert.equal(r.a.hits(), disabledAt, "A is disabled again");
  await r.api("/pool/reset", "POST");
  for (let i = 0; i < 3; i++) await r.call();
  assert.ok(r.a.hits() > disabledAt, "global reset reaches the gateway pool too");
});

test("BC-03 unit: a gateway disable lifts when the slot's credentials change or after the TTL, and holds otherwise", () => {
  const cfg = { id: "gw.a.k1", provider: "openai", baseUrl: "http://x/v1", model: "m", apiKey: "sk-old-aaaaaaaaaaaa" } as any;
  const now = 1_000_000_000;
  const health = { disabled: { at: now, keyFp: gatewayCredId(cfg) }, cooldownUntil: 0 } as any;
  const order = (c: any, at: number) => orderGatewayCandidates([{ cfg: c, model: "m" }], () => health, at).ordered.length;
  assert.equal(order(cfg, now + 1000), 0, "same key, fresh disable: still out");
  assert.equal(order({ ...cfg, apiKey: "sk-new-bbbbbbbbbbbb" }, now + 1000), 1, "new key: lifted");
  health.disabled = { at: now, keyFp: gatewayCredId(cfg) };
  assert.equal(order(cfg, now + GATEWAY_DISABLE_TTL_MS), 1, "after the TTL: tried again");
  const plug = { ...cfg, apiKey: undefined, pluginAccount: { id: "p", handle: "h1" } } as any;
  assert.equal(gatewayCredId(plug), "p:h1");
});
