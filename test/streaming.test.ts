import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSSE } from "../src/providers/sse.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { AccountPool, PoolError } from "../src/accounts.ts";
import { fakeModel } from "./helpers.ts";

process.env.STREAM_KEY = "sk-stream";
// QA1 NT-01: BC-15（rb3 461cbad）规定首字节超时后不再用同一把 Key 的其它渠道重发；本用例要验证的是
// “首字节前换号”，所以 B 用另一把 Key（断言不变）。同 Key 跳过由 rb3-bc15-first-byte-uncertain.test.ts 覆盖。
process.env.STREAM_KEY_B = "sk-stream-b";
const req = (over: any = {}) => ({ model: "m", system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], ...over });
const toolSpec: any = { name: "write_file", description: "w", risk: "write", parameters: { type: "object" } };

async function* from(chunks: string[]) { for (const c of chunks) yield new TextEncoder().encode(c); }

test("parseSSE: CRLF, split chunks, multi-line data, comments, event names, no trailing blank line", async () => {
  const evs = [];
  for await (const e of parseSSE(from(["event: a\r\nda", "ta: 1\r\n\r\n: comment\n\ndata: x\ndata: y\n\nid: 7\ndata: last"]))) evs.push(e);
  assert.deepEqual(evs.map((e) => [e.event, e.data]), [["a", "1"], ["message", "x\ny"], ["message", "last"]]);
  assert.equal(evs[2].id, "7");
});

test("OpenAI stream: text + reasoning_content deltas, tool_call argument deltas by index, usage via stream_options", async () => {
  const m = await fakeModel([{ reasoning: "想一想……", text: "好的，开始写。", tools: [{ name: "write_file", args: { path: "a.txt", content: "长内容".repeat(5) } }, { name: "list_dir", args: {} }], usage: { input: 120, output: 30, cacheRead: 100 }, chunk: 3 }]);
  const p = new OpenAIProvider(m.url, "sk");
  const deltas: any[] = [];
  const r = await p.complete(req({ tools: [toolSpec] }), (d) => deltas.push(d));
  assert.equal(r.text, "好的，开始写。");
  assert.equal(r.reasoning, "想一想……");
  assert.deepEqual(r.toolCalls.map((c) => c.name), ["write_file", "list_dir"]);
  assert.equal((r.toolCalls[0].args as any).content, "长内容".repeat(5));
  assert.equal(r.stop, "tool_use");
  assert.deepEqual(r.usage, { input: 120, output: 30, cacheRead: 100, reasoning: undefined });
  assert.ok(deltas.filter((d) => d.type === "text").length >= 3, "text arrives in several deltas");
  assert.equal(deltas.filter((d) => d.type === "reasoning").map((d) => d.text).join(""), "想一想……");
  assert.equal(m.requests[0].body.stream, true);
  assert.deepEqual(m.requests[0].body.stream_options, { include_usage: true });
  await m.close();
});

test("OpenAI: streamUsage:false omits stream_options; plain JSON answers still work", async () => {
  const m = await fakeModel([{ text: "json reply", json: true }]);
  const r = await new OpenAIProvider(m.url, "sk", { streamUsage: false }).complete(req());
  assert.equal(r.text, "json reply");
  assert.equal(m.requests[0].body.stream_options, undefined);
  await m.close();
});

test("Anthropic stream: thinking + signature, text deltas, input_json_delta tool args, usage incl. cache", async () => {
  const m = await fakeModel([{ reasoning: "let me think", text: "Writing.", tools: [{ name: "write_file", args: { path: "b.txt", content: "xyz" } }], usage: { input: 50, output: 9, cacheRead: 40 } }]);
  const deltas: any[] = [];
  const r = await new AnthropicProvider(m.url, "sk").complete(req({ tools: [toolSpec] }), (d) => deltas.push(d));
  assert.equal(r.text, "Writing.");
  assert.equal(r.reasoning, "let me think");
  assert.equal(r.reasoningSignature, "sig-abc");
  assert.deepEqual(r.toolCalls[0].args, { path: "b.txt", content: "xyz" });
  assert.equal(r.stop, "tool_use");
  assert.equal(r.usage!.input, 90); // 50 fresh + 40 cache read
  assert.equal(r.usage!.cacheRead, 40);
  assert.equal(r.usage!.output, 9);
  assert.ok(deltas.some((d) => d.type === "reasoning"));
  // thinking blocks are replayed with their signature on the next request
  const wire = AnthropicProvider.toWire([{ role: "assistant", content: "x", reasoning: "r", reasoningSignature: "sig" }]);
  assert.deepEqual(wire[0].content[0], { type: "thinking", thinking: "r", signature: "sig" });
  await m.close();
});

test("in-stream errors become HttpErrors with a mapped status", async () => {
  const m = await fakeModel([{ text: "partial", streamError: { type: "overloaded_error", message: "Overloaded" } }]);
  await assert.rejects(new AnthropicProvider(m.url, "sk").complete(req()), (e: any) => e.status === 529);
  await m.close();
});

test("timeouts: first byte and idle (configurable)", async () => {
  const slow = await fakeModel([{ text: "late", stallMs: 400 }]);
  await assert.rejects(new OpenAIProvider(slow.url, "sk").complete(req({ timeouts: { firstByteMs: 100 } })), /timeout: no first byte/);
  const hang = await fakeModel([{ text: "hello world", hangAfter: 3 }]);
  await assert.rejects(new OpenAIProvider(hang.url, "sk").complete(req({ timeouts: { idleMs: 150 } })), /timeout: no data \(idle\)/);
  await slow.close(); await hang.close();
});

test("pool fails over before the first token (first-byte timeout) but not after output started", async () => {
  const stall = await fakeModel([{ text: "too slow", stallMs: 500 }]);
  const good = await fakeModel([{ text: "from B" }]);
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: stall.url, model: "m", apiKeyEnv: "STREAM_KEY", priority: 0 },
    { id: "B", provider: "openai", baseUrl: good.url, model: "m", apiKeyEnv: "STREAM_KEY_B", priority: 1 },
  ]);
  const out: string[] = [];
  const r = await pool.complete({ ...req(), timeouts: { firstByteMs: 100 } }, { onDelta: (d) => out.push(d.text) });
  assert.equal(r.text, "from B");
  assert.equal(out.join(""), "from B", "only the serving account's tokens reach the caller");
  assert.equal(pool.status()[0].restKind, "server");

  const drop = await fakeModel([{ text: "this reply breaks half way", dropAfter: 4 }]);
  const good2 = await fakeModel([{ text: "never asked" }]);
  const pool2 = new AccountPool([
    { id: "A", provider: "openai", baseUrl: drop.url, model: "m", apiKeyEnv: "STREAM_KEY", priority: 0 },
    { id: "B", provider: "openai", baseUrl: good2.url, model: "m", apiKeyEnv: "STREAM_KEY", priority: 1 },
  ]);
  const seen: string[] = [];
  await assert.rejects(pool2.complete(req(), { onDelta: (d) => seen.push(d.text) }), (e: any) => e instanceof PoolError && /after output started/.test(e.message));
  assert.ok(seen.length > 0);
  assert.equal(good2.requests.length, 0, "no failover once tokens were delivered");
  await stall.close(); await good.close(); await drop.close(); await good2.close();
});

test("user cancel aborts the stream without penalising the account", async () => {
  const hang = await fakeModel([{ text: "abcdefgh", hangAfter: 2 }]);
  const pool = new AccountPool([{ id: "A", provider: "openai", baseUrl: hang.url, model: "m", apiKeyEnv: "STREAM_KEY" }]);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(pool.complete({ ...req(), signal: ac.signal }), (e: any) => e.name === "AbortError");
  assert.equal(pool.status()[0].ready, true);
  await hang.close();
});
