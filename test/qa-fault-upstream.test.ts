/**
 * QA 故障注入回归（NT-F1…F6）：上游异常流 / 错误体 / 同 Key 重发。全部为本机合成上游，不调用真实上游。
 *  F1 流以干净 EOF 结束但无结束标记（OpenAI 无 finish_reason 且无 [DONE]；Anthropic 无 stop_reason 且无 message_stop）≠ 完整回复
 *  F2 已有输出后的流内错误帧：上游已执行，不得切号重发（网关非流式出口此前会重发）
 *  F3 200 体 / SSE 帧里的 {"error":{"code":"1302"}} 按限流（429）处理，不是 502
 *  F4 content-type 是 event-stream、体却是 JSON 错误：识别为分类错误并可切号，而非「已接收、回复丢失」
 *  F5 网关路径 BC-15：响应头前断开的 Key 不再经同 Key 的其他渠道重发，账本 outcome=uncertain
 *  F6 非流式 200 + choices:[] 不是回复
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountPool, PoolError, type AttemptRecord } from "../src/accounts.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { HttpError } from "../src/types.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

process.env.QA_FAULT_KEY_A = "sk-qa-fault-synthetic-key-aaaa";
process.env.QA_FAULT_KEY_B = "sk-qa-fault-synthetic-key-bbbb";
type H = (req: IncomingMessage, res: ServerResponse) => void;
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
async function upstream(t: TestContext | undefined, h: H, prefix = "/v1") {
  let hits = 0;
  const s = createServer((req, res) => { hits++; req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const close = () => { s.closeAllConnections(); s.close(); };
  t?.after(close);
  return { url: `http://127.0.0.1:${(s.address() as any).port}${prefix}`, hits: () => hits, close };
}
const sse = (body: string): H => (_q, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(body); };
const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const aev = (type: string, o: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
const json = (body: unknown): H => (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const okOpenAI = json({ model: "m", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "from B" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] } as any;

async function poolRun(t: TestContext, aHandler: H) {
  const a = await upstream(t, aHandler);
  const b = await upstream(t, okOpenAI);
  const ledger: AttemptRecord[] = [];
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: a.url, model: "m", apiKeyEnv: "QA_FAULT_KEY_A", priority: 0 },
    { id: "B", provider: "openai", baseUrl: b.url, model: "m", apiKeyEnv: "QA_FAULT_KEY_B", priority: 1 },
  ] as any, { onAttempt: (r) => ledger.push(r) });
  let text: string | undefined, err: any;
  const deltas: string[] = [];
  try { text = (await pool.complete(req, { onDelta: (d: any) => deltas.push(d.text) } as any)).text; } catch (e) { err = e; }
  return { text, err, ledger, deltas, aHits: a.hits(), bHits: b.hits() };
}

test("F1 OpenAI: text then clean EOF with no finish_reason and no [DONE] is not a finished reply", async (t) => {
  const r = await poolRun(t, sse(data({ choices: [{ index: 0, delta: { content: "half a sentence" } }] })));
  assert.equal(r.text, undefined, "not returned as a complete answer");
  assert.ok(r.err instanceof PoolError, String(r.err));
  assert.match(r.err.message, /without an end marker|after output started/);
  assert.equal(r.bHits, 0, "output was delivered: never re-sent");
  assert.notEqual(r.ledger[0].status, "ok");
});

test("F1 Anthropic: text then clean EOF with no stop_reason and no message_stop is not a finished reply", async (t) => {
  const a = await upstream(t, sse(aev("message_start", { message: { model: "m", usage: { input_tokens: 1, output_tokens: 0 } } })
    + aev("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + aev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "half" } })));
  await assert.rejects(new AnthropicProvider(a.url, "sk").complete(req), (e: any) => e instanceof HttpError && e.accepted === true && /without an end marker/.test(e.message));
});

test("F1 keeps working replies: finish_reason without [DONE], and [DONE] without finish_reason, both still succeed", async (t) => {
  const a = await upstream(t, sse(data({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })));
  assert.equal((await new OpenAIProvider(a.url, "sk").complete(req)).text, "ok");
  const b = await upstream(t, sse(data({ choices: [{ index: 0, delta: { content: "ok2" } }] }) + "data: [DONE]\n\n"));
  assert.equal((await new OpenAIProvider(b.url, "sk").complete(req)).text, "ok2");
});

test("F2 OpenAI: an in-stream error after output started is accepted (never re-sent)", async (t) => {
  const a = await upstream(t, sse(data({ choices: [{ index: 0, delta: { content: "partial" } }] }) + data({ error: { code: "1302", message: "并发数过高" } })));
  await assert.rejects(new OpenAIProvider(a.url, "sk").complete(req), (e: any) => e instanceof HttpError && e.accepted === true);
  // before any output it stays fail-over safe
  const b = await upstream(t, sse(data({ error: { code: "1302", message: "并发数过高" } })));
  await assert.rejects(new OpenAIProvider(b.url, "sk").complete(req), (e: any) => e instanceof HttpError && !e.accepted && e.status === 429);
});

test("F2 tool-call-only stream that breaks with an error frame is not re-sent to another account", async (t) => {
  const r = await poolRun(t, sse(data({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: "{\"command\":" } }] } }] })
    + data({ error: { message: "upstream overloaded", type: "server_error" } })));
  assert.ok(r.err, "fails");
  assert.equal(r.bHits, 0);
});

test("F3 200 + {error:{code:'1302'}} (JSON body and first SSE frame) is a rate limit, not a 502", async (t) => {
  const r = await poolRun(t, json({ error: { code: "1302", message: "您当前使用该API的并发数过高" } }));
  assert.equal(r.text, "from B");
  assert.equal(r.ledger[0].status, "rate_limit");
  const r2 = await poolRun(t, sse(data({ error: { code: "1302", message: "并发数过高" } })));
  assert.equal(r2.text, "from B");
  assert.equal(r2.ledger[0].status, "rate_limit");
});

test("F4 content-type text/event-stream with a JSON error body fails over with the vendor error", async (t) => {
  const r = await poolRun(t, sse(JSON.stringify({ code: 1302, msg: "并发数过高", success: false })));
  assert.equal(r.text, "from B", String(r.err?.message));
  assert.equal(r.ledger[0].status, "rate_limit");
  assert.match(String(r.ledger[0].message), /1302|并发/);
  const a = await upstream(t, sse(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })));
  await assert.rejects(new AnthropicProvider(a.url, "sk").complete(req), (e: any) => e instanceof HttpError && e.status === 529 && !e.accepted);
  // an event-stream that is cut before anything stays "accepted, not re-sent"
  const c = await upstream(t, sse(""));
  await assert.rejects(new OpenAIProvider(c.url, "sk").complete(req), (e: any) => e instanceof HttpError && e.accepted === true);
});

test("F6 200 + choices:[] is not a reply: fails over", async (t) => {
  const r = await poolRun(t, json({ id: "x", object: "chat.completion", choices: [] }));
  assert.equal(r.text, "from B");
  assert.equal(r.ledger[0].status, "server");
});

async function withGateway(channels: { h: H | "reset"; key: string }[], fn: (call: (path: string, body: any) => Promise<Response>, hits: (() => number)[], home: string) => Promise<void>) {
  const ups: Awaited<ReturnType<typeof upstream>>[] = [];
  for (const c of channels) ups.push(await upstream(undefined, c.h === "reset" ? (q) => q.socket.destroy() : c.h));
  const home = tmp("qa-fault-gw-");
  const crane = new Crane({ home, userHome: tmp("qa-fault-gwu-") });
  ups.forEach((u, i) => crane.changePool((v: any) => v.add({ name: `P${i}`, protocol: "openai", baseUrl: u.url, key: channels[i].key, defaultModel: "m", models: ["m"] })));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  try {
    const { token } = devices.create("qa"); const h2 = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h2, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
    const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h2 })).json() as any;
    const origin = st.baseUrl.replace(/\/v1$/, "");
    const call = (path: string, body: any) => fetch(`${origin}${path}`, { method: "POST", headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    await fn(call, ups.map((u) => u.hits), home);
  } finally { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); for (const u of ups) u.close(); }
}
const ledgerRows = (home: string) => readdirSync(join(home, "usage")).flatMap((f) => readFileSync(join(home, "usage", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));

test("F5 gateway: a reset before response headers is uncertain; the same key's other channel is not tried", async () => {
  const same = "sk-qa-fault-same-key-cccccccccc";
  await withGateway([{ h: "reset", key: same }, { h: okOpenAI, key: same }], async (call, hits, home) => {
    const r = await call("/v1/chat/completions", { model: "m", messages: [{ role: "user", content: "hi" }] });
    await r.text();
    assert.notEqual(r.status, 200);
    assert.equal(hits[1](), 0, "same key, other channel: not re-sent");
    assert.ok(ledgerRows(home).some((l) => l.outcome === "uncertain"), "ledger marks the attempt uncertain");
  });
  await withGateway([{ h: "reset", key: same }, { h: okOpenAI, key: "sk-qa-fault-other-key-dddddddd" }], async (call, hits) => {
    const r = await call("/v1/chat/completions", { model: "m", messages: [{ role: "user", content: "hi" }] });
    assert.equal(r.status, 200, "a different key may still answer");
    assert.equal(hits[1](), 1);
  });
});

test("F2 gateway non-stream: an in-stream error after output is not re-sent to the next channel", async () => {
  const broken = sse(data({ choices: [{ index: 0, delta: { content: "前半句" } }] }) + data({ error: { code: "1302", message: "并发数过高" } }));
  await withGateway([{ h: broken, key: "sk-qa-fault-k1-eeeeeeeeeeee" }, { h: okOpenAI, key: "sk-qa-fault-k2-ffffffffffff" }], async (call, hits) => {
    const r = await call("/v1/chat/completions", { model: "m", messages: [{ role: "user", content: "hi" }] });
    await r.text();
    assert.equal(hits[1](), 0, "not re-sent");
    assert.notEqual(r.status, 200);
  });
});
