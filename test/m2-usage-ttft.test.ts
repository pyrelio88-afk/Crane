import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { AccountPool } from "../src/accounts.ts";
import { UsageLedger } from "../src/usage.ts";
import { isModelSwitched, observeServedModel } from "../src/model-match.ts";
import { postStream } from "../src/providers/sse.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { ResponsesProvider } from "../src/providers/responses.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

process.env.M2_UT_KEY = "sk-m2-ut-key-00000000";

const req = (over: any = {}) => ({ model: "m", system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], ...over });

async function mockSse(t: TestContext, fn: (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>) {
  const s = createServer((q, res) => {
    let raw = "";
    q.on("data", (c) => (raw += c));
    q.on("end", () => { void fn(q, res, JSON.parse(raw || "{}")); });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return `http://127.0.0.1:${(s.address() as any).port}/v1`;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("M2-USAGE-01: isModelSwitched and observeServedModel detect real swaps without false positives", () => {
  assert.equal(isModelSwitched("claude-opus-4-6", "claude-opus-4-6-20260501"), false);
  assert.equal(isModelSwitched("gpt-4o", "gpt-4o-2024-08-06"), false);
  assert.equal(isModelSwitched("deepseek/deepseek-v4.1-flash", "deepseek-v4.1-flash-1017"), false);
  assert.equal(isModelSwitched("Claude-Opus-4-6", "claude-opus-4-6"), false);
  assert.equal(isModelSwitched("alias-smart", "gpt-5-20260101", "gpt-5"), false);

  assert.equal(isModelSwitched("claude-opus-4-6", "claude-sonnet-4-5"), true);
  assert.equal(isModelSwitched("gpt-4", "gpt-4o-mini"), true);
  assert.equal(isModelSwitched("glm-4.6", "glm-5.3-flash"), true);
  assert.equal(isModelSwitched("qwen3:32b", "qwen3:8b"), true);

  let s1 = observeServedModel(undefined, "claude-sonnet-4-5", "claude-opus-4-6");
  s1 = observeServedModel(s1, "claude-opus-4-6", "claude-opus-4-6");
  assert.equal(s1, "claude-sonnet-4-5", "sticky mismatch survives later matching chunk");

  let s2 = observeServedModel(undefined, "claude-opus-4-6", "claude-opus-4-6");
  s2 = observeServedModel(s2, "claude-sonnet-4-5", "claude-opus-4-6");
  assert.equal(s2, "claude-sonnet-4-5", "later mismatch upgrades earlier matching chunk");
});

test("M2-USAGE-01: OpenAI and Responses streams retain sticky mismatched servedModel", async (t) => {
  const oaUrl = await mockSse(t, (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ model: "claude-opus-4-6", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ model: "claude-sonnet-4-5", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const oaReply = await new OpenAIProvider(oaUrl, "sk").complete(req({ model: "claude-opus-4-6" }));
  assert.equal(oaReply.servedModel, "claude-sonnet-4-5");

  const rpUrl = await mockSse(t, (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "response.created", response: { model: "gpt-4o-mini" } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-4o", usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    res.end();
  });
  const rpReply = await new ResponsesProvider(rpUrl, "sk").complete(req({ model: "gpt-4o" }));
  assert.equal(rpReply.servedModel, "gpt-4o-mini");
});

test("M2-USAGE-01: GET /api/usage and UsageLedger.summary aggregate modelSwapCount & modelSwaps, excluding dated variants and test lines", async (t) => {
  const swapUp = await mockSse(t, (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ model: "claude-sonnet-4-5", choices: [{ index: 0, delta: { content: "swapped" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ model: "claude-sonnet-4-5", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const datedUp = await mockSse(t, (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ model: "claude-opus-4-6-20260501", choices: [{ index: 0, delta: { content: "dated" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ model: "claude-opus-4-6-20260501", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });

  const home = mkdtempSync(join(tmpdir(), "crane-m2-usage-"));
  const userHome = mkdtempSync(join(tmpdir(), "crane-m2-usageu-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(userHome, { recursive: true, force: true }); });
  const crane = new Crane({ home, userHome });
  crane.changePool((v: any) => {
    v.add({ name: "SwapProv", protocol: "openai", baseUrl: swapUp, key: "sk-m2-swap-key-11111111", defaultModel: "claude-opus-4-6", models: ["claude-opus-4-6"] });
    v.add({ name: "DatedProv", protocol: "openai", baseUrl: datedUp, key: "sk-m2-dated-key-22222222", defaultModel: "claude-opus-4-6-dated", modelMap: { "claude-opus-4-6-dated": "claude-opus-4-6" }, models: ["claude-opus-4-6-dated"] });
  });
  crane.ledger.record("coder", { accountId: "T", provider: "openai", model: "claude-opus-4-6", servedModel: "gpt-4o-mini", latencyMs: 10, status: "ok", test: true });

  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close().catch(() => {}); });
  const { token } = devices.create("m2u");
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
  const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h })).json() as any;

  for (const m of ["claude-opus-4-6", "claude-opus-4-6-dated"]) {
    const r = await fetch(`${st.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" },
      body: JSON.stringify({ model: m, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r.status, 200);
    await r.text();
  }

  const usageRes: any = await (await fetch(`http://127.0.0.1:${port}/api/usage?since=all`, { headers: h })).json();
  assert.equal(usageRes.modelSwapCount, 1);
  assert.equal(usageRes.totals.modelSwapCount, 1);
  assert.equal(usageRes.modelSwitched.count, 1);
  assert.equal(usageRes.modelSwaps.length, 1);
  assert.equal(usageRes.modelSwaps[0].requestedModel, "claude-opus-4-6");
  assert.equal(usageRes.modelSwaps[0].servedModel, "claude-sonnet-4-5");
});

test("M2-TTFT-01: OpenAI, Anthropic, and Responses ignore pings/startup/empty deltas and measure semantic ttftMs < total latency", async (t) => {
  const oaUrl = await mockSse(t, async (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    await wait(15);
    res.write(": ping\n\n");
    await wait(25);
    res.write("event: ping\ndata: {\"type\":\"ping\"}\n\n");
    await wait(25);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`);
    await wait(80);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: "Hi" } }] })}\n\n`);
    await wait(90);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const t0 = Date.now();
  const oa = await new OpenAIProvider(oaUrl, "sk").complete(req());
  const oaTotal = Date.now() - t0;
  assert.ok(oa.ttftMs !== undefined && oa.ttftMs >= 120 && oa.ttftMs < oaTotal - 40, `oa ttftMs=${oa.ttftMs}, total=${oaTotal}`);

  const anUrl = await mockSse(t, async (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    await wait(20);
    res.write("event: ping\ndata: {\"type\":\"ping\"}\n\n");
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-sonnet-4-5", usage: { input_tokens: 2, output_tokens: 0 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
    await wait(100);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}\n\n`);
    await wait(80);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`);
    res.write("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
    res.end();
  });
  const t1 = Date.now();
  const an = await new AnthropicProvider(anUrl, "sk").complete(req());
  const anTotal = Date.now() - t1;
  assert.ok(an.ttftMs !== undefined && an.ttftMs >= 100 && an.ttftMs < anTotal - 40, `an ttftMs=${an.ttftMs}, total=${anTotal}`);

  const rpUrl = await mockSse(t, async (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    await wait(20);
    res.write(": ping\n\n");
    res.write(`data: ${JSON.stringify({ type: "response.created", response: { model: "gpt-5" } })}\n\n`);
    await wait(100);
    res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Yes" })}\n\n`);
    await wait(80);
    res.write(`data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-5", usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    res.end();
  });
  const t2 = Date.now();
  const rp = await new ResponsesProvider(rpUrl, "sk").complete(req());
  const rpTotal = Date.now() - t2;
  assert.ok(rp.ttftMs !== undefined && rp.ttftMs >= 100 && rp.ttftMs < rpTotal - 40, `rp ttftMs=${rp.ttftMs}, total=${rpTotal}`);
});

test("M2-TTFT-01: tool-call-only stream, AccountPool, GatewayServer (stream=true/false), and keepalive firstByteMs vs mid-stream idleMs", async (t) => {
  const toolUrl = await mockSse(t, async (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    await wait(60);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: "{\"x\":1}" } }] }, finish_reason: "tool_calls" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const pool = new AccountPool([{ id: "A", provider: "openai", baseUrl: toolUrl, model: "m", apiKeyEnv: "M2_UT_KEY" } as any]);
  const reply = await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.ok(reply.ttftMs !== undefined && reply.ttftMs >= 40);
  assert.ok(pool.status()[0].ttftMs !== undefined && pool.status()[0].ttftMs! >= 40);

  // Gateway records ttftMs for both stream=true and stream=false
  const home = mkdtempSync(join(tmpdir(), "crane-m2-ttft-"));
  const userHome = mkdtempSync(join(tmpdir(), "crane-m2-ttftu-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(userHome, { recursive: true, force: true }); });
  const gwUp = await mockSse(t, async (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": ping\n\n");
    await wait(70);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
    await wait(50);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const crane = new Crane({ home, userHome });
  crane.changePool((v: any) => v.add({ name: "G", protocol: "openai", baseUrl: gwUp, key: "sk-m2-gw-ttft-11111111", defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close().catch(() => {}); });
  const { token } = devices.create("m2t");
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
  const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h })).json() as any;

  for (const stream of [false, true]) {
    const r = await fetch(`${st.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r.status, 200);
    await r.text();
  }
  const usageRows = readdirSync(join(home, "usage")).flatMap((f) => readFileSync(join(home, "usage", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  assert.equal(usageRows.length, 2);
  assert.ok(usageRows.every((r) => typeof r.ttftMs === "number" && r.ttftMs >= 50 && r.latencyMs >= r.ttftMs));
  const sumRes: any = await (await fetch(`http://127.0.0.1:${port}/api/usage?since=all`, { headers: h })).json();
  assert.ok(typeof sumRes.totals.avgTtftMs === "number" && sumRes.totals.avgTtftMs >= 50);

  // Repeated : ping does NOT extend firstByteMs
  const pingOnlyUrl = await mockSse(t, (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const iv = setInterval(() => { if (!res.destroyed) res.write(": ping\n\n"); }, 30);
    res.on("close", () => clearInterval(iv));
  });
  const rPing = await postStream(`${pingOnlyUrl}/chat/completions`, { headers: {}, body: {}, label: "openai", timeouts: { firstByteMs: 120, idleMs: 500, totalMs: 2000 } });
  await assert.rejects(async () => { for await (const _ of rPing.events!) { /* drain */ } }, /timeout: no first byte/);

  // Mid-stream : ping AFTER first semantic output keeps idleMs alive
  const midPingUrl = await mockSse(t, async (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: "A" } }] })}\n\n`);
    for (let i = 0; i < 4; i++) { await wait(60); res.write(": ping\n\n"); }
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: "B" }, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const midReply = await new OpenAIProvider(midPingUrl, "sk").complete(req({ timeouts: { firstByteMs: 200, idleMs: 120, totalMs: 2000 } }));
  assert.equal(midReply.text, "AB");
});

test("M2-TTFT-02: zero-output stream leaves ttftMs undefined and UsageLedger.summary returns avgTtftMs=null when unmeasured", async (t) => {
  const zeroUrl = await mockSse(t, async (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": ping\n\n");
    await wait(30);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });

  const reply = await new OpenAIProvider(zeroUrl, "sk").complete(req());
  assert.equal(reply.ttftMs, undefined);

  const pool = new AccountPool([{ id: "A", provider: "openai", baseUrl: zeroUrl, model: "m", apiKeyEnv: "M2_UT_KEY" } as any]);
  await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.equal(pool.status()[0].ttftMs, undefined);

  const home = mkdtempSync(join(tmpdir(), "crane-m2-notft-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ledger = new UsageLedger(home);
  ledger.record("coder", { accountId: "A", provider: "openai", model: "m", latencyMs: 50, status: "ok" });
  const sum0 = ledger.summary({ since: undefined });
  assert.equal(sum0.totals.avgTtftMs, null);
  assert.equal(sum0.rows[0].avgTtftMs, null);

  ledger.record("coder", { accountId: "A", provider: "openai", model: "m", latencyMs: 200, ttftMs: 100, status: "ok" });
  const sum1 = ledger.summary({ since: undefined });
  assert.equal(sum1.totals.avgTtftMs, 100, "unmeasured calls do not pull avgTtftMs down");
});

test("M2-USAGE-REG-01: GatewayServer preserves requestedModel with modelMap and supports wildcard '*' modelMap", async (t) => {
  const seenModels: string[] = [];
  const up = await mockSse(t, (_q, res, body) => {
    seenModels.push(body.model);
    const served = body.model === "gpt-5" && seenModels.length === 1 ? "gpt-4o-mini" : "gpt-5-20260101";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: served, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
  });

  const home = mkdtempSync(join(tmpdir(), "crane-m2-gwmap-"));
  const userHome = mkdtempSync(join(tmpdir(), "crane-m2-gwmapu-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(userHome, { recursive: true, force: true }); });
  const crane = new Crane({ home, userHome });
  crane.changePool((v: any) => {
    v.add({ name: "MapProv", protocol: "openai", baseUrl: up, key: "sk-m2-gwmap-1111111111", defaultModel: "alias-smart", modelMap: { "alias-smart": "gpt-5" }, models: ["alias-smart"] });
    v.add({ name: "WildProv", protocol: "openai", baseUrl: up, key: "sk-m2-gwwild-222222222", defaultModel: "wild-default", modelMap: { "*": "gpt-5" }, models: ["wild-default"] });
  });

  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close().catch(() => {}); });
  const { token } = devices.create("m2map");
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
  const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h })).json() as any;

  // 1. Exact modelMap + swapped response preserves requestedModel="alias-smart"
  const r1 = await fetch(`${st.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "alias-smart", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r1.status, 200);
  await r1.text();

  // 2. Wildcard "*" modelMap maps "custom-alias" -> "gpt-5" upstream without false swap warning on "gpt-5-20260101"
  const r2 = await fetch(`${st.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "custom-alias", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r2.status, 200);
  await r2.text();

  assert.deepEqual(seenModels, ["gpt-5", "gpt-5"]);
  const usageRes: any = await (await fetch(`http://127.0.0.1:${port}/api/usage?since=all`, { headers: h })).json();
  assert.equal(usageRes.modelSwapCount, 1);
  assert.equal(usageRes.modelSwaps[0].requestedModel, "alias-smart");
  assert.equal(usageRes.modelSwaps[0].mappedModel, "gpt-5");
  assert.equal(usageRes.modelSwaps[0].servedModel, "gpt-4o-mini");
});
