// RB2 / BL-05、BL-06（/workspace/crane/audit/live/BUG-AUDIT-LIVE.md）——本地网关的 Anthropic 流式用量与请求参数透传。
// - BL-05：/v1/messages 流式 message_start.message 带 usage（及 stop_reason/stop_sequence: null），message_delta.usage 带
//          input_tokens 与 output_tokens；按官方 SDK MessageStream#accumulateMessage 同款逻辑累积不抛 TypeError。
// - BL-06：stop/stop_sequences、top_p、tool_choice 在 OpenAI↔Anthropic 两种协议间透传到上游；暂不支持的
//          response_format（非 text）、n>1、logprobs 返回 501，不再静默吞掉。
// 假上游（helpers.fakeModel，同时会说 OpenAI 与 Anthropic 两种协议），合成 Key，不触网。
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel } from "./helpers.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

type Gw = { origin: string; token: string; upstream: Awaited<ReturnType<typeof fakeModel>>; close: () => Promise<void> };

async function gateway(): Promise<Gw> {
  const upstream = await fakeModel([{ text: "鹤鸣九皋", usage: { input: 21, output: 7 } }]);
  const c = new Crane({ home: tmp("rb2-gw-"), userHome: tmp("rb2-gwu-") });
  c.changePool((v: any) => v.add({ name: "po", protocol: "openai", baseUrl: upstream.url, key: "sk-rb2fixture0000aaaa", defaultModel: "m", models: ["m"] }));
  c.changePool((v: any) => v.add({ name: "pn", protocol: "anthropic", baseUrl: upstream.url, key: "sk-rb2fixture0000bbbb", defaultModel: "m", models: ["m"] }));
  const s = await startServer(c, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  const deviceAuth = { authorization: `Bearer ${s.devices.create("gw").token}`, "content-type": "application/json" };
  const mainBase = `http://127.0.0.1:${s.port}`;
  const st: any = await (await fetch(`${mainBase}/api/gateway/config`, { method: "PATCH", headers: deviceAuth, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
  const { token } = await (await fetch(`${mainBase}/api/gateway/rotate-token`, { method: "POST", headers: deviceAuth })).json() as any;
  return {
    origin: st.baseUrl.replace(/\/v1$/, ""), token, upstream,
    close: async () => { await c.gateway.stop().catch(() => {}); s.server.closeAllConnections?.(); s.server.close(); await upstream.close(); },
  };
}

async function sseEvents(res: Response): Promise<any[]> {
  const text = await res.text();
  return text.split("\n\n").flatMap((block) => {
    const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("");
    if (!data || data === "[DONE]") return [];
    return [JSON.parse(data)];
  });
}

/** The official SDK's accumulation (anthropic-sdk-typescript src/lib/MessageStream.ts#accumulateMessage), reduced to the fields it touches. */
function accumulate(events: any[]) {
  let snapshot: any;
  for (const event of events) {
    if (event.type === "message_start") { snapshot = event.message; continue; }
    if (!snapshot) throw new Error(`Unexpected event order, got ${event.type} before "message_start"`);
    if (event.type === "message_delta") {
      snapshot.stop_reason = event.delta.stop_reason;
      snapshot.stop_sequence = event.delta.stop_sequence;
      snapshot.usage.output_tokens = event.usage.output_tokens;
      if (event.usage.input_tokens != null) snapshot.usage.input_tokens = event.usage.input_tokens;
      if (event.usage.cache_creation_input_tokens != null) snapshot.usage.cache_creation_input_tokens = event.usage.cache_creation_input_tokens;
      if (event.usage.cache_read_input_tokens != null) snapshot.usage.cache_read_input_tokens = event.usage.cache_read_input_tokens;
    } else if (event.type === "content_block_start") snapshot.content.push(event.content_block);
    else if (event.type === "content_block_delta" && event.delta.type === "text_delta") snapshot.content.at(event.index).text += event.delta.text;
  }
  return snapshot;
}

describe("RB2 gateway contract", () => {
  let gw: Gw;
  before(async () => { gw = await gateway(); });
  after(async () => { await gw.close(); });
  const post = (path: string, body: unknown) => fetch(`${gw.origin}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${gw.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  for (const model of ["pn/m", "po/m"]) {
    test(`BL-05 /v1/messages stream via ${model}: message_start carries usage, message_delta carries input and output tokens, the SDK accumulation does not throw`, async () => {
      const res = await post("/v1/messages", { model, max_tokens: 64, stream: true, messages: [{ role: "user", content: "鹤" }] });
      assert.equal(res.status, 200);
      const events = await sseEvents(res);
      const start = events.find((e) => e.type === "message_start");
      assert.ok(start, JSON.stringify(events));
      assert.equal(start.message.stop_reason, null);
      assert.equal(start.message.stop_sequence, null);
      assert.equal(typeof start.message.usage?.input_tokens, "number");
      assert.equal(typeof start.message.usage?.output_tokens, "number");
      const delta = events.find((e) => e.type === "message_delta");
      assert.equal(delta.usage.input_tokens, 21);
      assert.equal(delta.usage.output_tokens, 7);
      const message = accumulate(events);
      assert.equal(message.content[0].text, "鹤鸣九皋");
      assert.equal(message.usage.input_tokens, 21);
      assert.equal(message.usage.output_tokens, 7);
    });
  }

  test("BL-06 /v1/chat/completions → OpenAI upstream: stop, top_p and tool_choice reach the upstream body", async () => {
    const res = await post("/v1/chat/completions", {
      model: "po/m", max_tokens: 50, stop: "5", top_p: 0.5, tool_choice: "none",
      tools: [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }],
      messages: [{ role: "user", content: "从1数到9" }],
    });
    assert.equal(res.status, 200);
    await res.json();
    const sent = gw.upstream.requests.at(-1)!;
    assert.match(sent.path, /chat\/completions$/);
    assert.deepEqual(sent.body.stop, ["5"]);
    assert.equal(sent.body.top_p, 0.5);
    assert.equal(sent.body.tool_choice, "none");
  });

  test("BL-06 /v1/chat/completions → Anthropic upstream: stop → stop_sequences, tool_choice required/function mapped", async () => {
    for (const [choice, wire] of [["required", { type: "any" }], [{ type: "function", function: { name: "f" } }, { type: "tool", name: "f" }], ["none", { type: "none" }]] as const) {
      const res = await post("/v1/chat/completions", {
        model: "pn/m", max_tokens: 50, stop: ["5", "6"], top_p: 0.25, tool_choice: choice,
        tools: [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }],
        messages: [{ role: "user", content: "从1数到9" }],
      });
      assert.equal(res.status, 200);
      await res.json();
      const sent = gw.upstream.requests.at(-1)!;
      assert.match(sent.path, /messages$/);
      assert.deepEqual(sent.body.stop_sequences, ["5", "6"]);
      assert.equal(sent.body.top_p, 0.25);
      assert.deepEqual(sent.body.tool_choice, wire);
    }
  });

  test("BL-06 /v1/messages → OpenAI upstream: stop_sequences → stop, tool_choice tool → function", async () => {
    const res = await post("/v1/messages", {
      model: "po/m", max_tokens: 50, stop_sequences: ["END"], top_p: 0.9, tool_choice: { type: "tool", name: "f" },
      tools: [{ name: "f", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "说点什么" }],
    });
    assert.equal(res.status, 200);
    await res.json();
    const sent = gw.upstream.requests.at(-1)!;
    assert.deepEqual(sent.body.stop, ["END"]);
    assert.equal(sent.body.top_p, 0.9);
    assert.deepEqual(sent.body.tool_choice, { type: "function", function: { name: "f" } });
  });

  test("BL-06 /v1/messages → Anthropic upstream: stop_sequences, top_p and tool_choice pass through", async () => {
    const res = await post("/v1/messages", {
      model: "pn/m", max_tokens: 50, stop_sequences: ["END"], top_p: 0.75, tool_choice: { type: "any" },
      tools: [{ name: "f", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "说点什么" }],
    });
    assert.equal(res.status, 200);
    await res.json();
    const sent = gw.upstream.requests.at(-1)!;
    assert.deepEqual(sent.body.stop_sequences, ["END"]);
    assert.equal(sent.body.top_p, 0.75);
    assert.deepEqual(sent.body.tool_choice, { type: "any" });
  });

  test("BL-06 parameters the gateway cannot honor are refused with 501 instead of being dropped", async () => {
    const before = gw.upstream.requests.length;
    for (const extra of [{ response_format: { type: "json_object" } }, { n: 2 }, { logprobs: true }]) {
      const res = await post("/v1/chat/completions", { model: "po/m", messages: [{ role: "user", content: "x" }], ...extra });
      assert.equal(res.status, 501, JSON.stringify(extra));
      await res.json();
    }
    const ok = await post("/v1/chat/completions", { model: "po/m", n: 1, response_format: { type: "text" }, logprobs: false, messages: [{ role: "user", content: "x" }] });
    assert.equal(ok.status, 200, "the defaults are still accepted");
    await ok.json();
    assert.equal(gw.upstream.requests.length, before + 1);
  });
});

// RB2 review S-3（BL-06 补全）/ N-2（docs/reviews/RB2-review.md）：
// - S-3：openai-responses 上游写出 top_p、tool_choice，遇 stop 回 501（Responses API 没有 stop），不再静默丢弃；
//        无账号插件的 translateAndFetch 路径带上 stop / topP / toolChoice。
// - N-2：上游因 stop sequence 停下时，/v1/messages 返回 stop_reason "stop_sequence" 与命中的序列。
// 本机假上游（同时应答 /responses 与 /messages），合成 Key，不触网。
async function wireUpstream() {
  const requests: { path: string; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}");
    requests.push({ path: req.url ?? "", body });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    if (req.url?.endsWith("/responses")) {
      send("response.output_text.delta", { type: "response.output_text.delta", delta: "鹤" });
      send("response.completed", { type: "response.completed", response: { model: body.model, usage: { input_tokens: 3, output_tokens: 1 } } });
    } else {
      send("message_start", { type: "message_start", message: { model: body.model, usage: { input_tokens: 5, output_tokens: 0 } } });
      send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "一二三" } });
      send("message_delta", { type: "message_delta", delta: { stop_reason: "stop_sequence", stop_sequence: "END" }, usage: { output_tokens: 3 } });
      send("message_stop", { type: "message_stop" });
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, requests, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

describe("RB2 review S-3 / N-2 gateway params", () => {
  let up: Awaited<ReturnType<typeof wireUpstream>>;
  let origin = "", token = "", mainBase = "", deviceToken = "";
  let closeAll: () => Promise<void>;
  before(async () => {
    up = await wireUpstream();
    const home = tmp("rb2-s3-");
    const dir = join(home, "plugins", "local", "rb2-plug");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rb2-plug", version: "1.0.0", type: "module", main: "index.mjs" }));
    writeFileSync(join(dir, "index.mjs"), "export default { async translateAndFetch(_ctx, req) { return { text: JSON.stringify({ stop: req.stop ?? null, topP: req.topP ?? null, toolChoice: req.toolChoice ?? null }) }; } };");
    new PluginRegistry(home).recordInstall({ id: "rb2-plug", kind: "provider-auth", name: "rb2", version: "1.0.0", enabled: true,
      installDir: dir, entryPath: join(dir, "index.mjs"), source: { type: "local", path: dir }, riskStatus: "active",
      egressAllow: ["api.example.invalid"], agents: ["*"], installedAt: 1, updatedAt: 1 } as any);
    const c = new Crane({ home, userHome: tmp("rb2-s3u-") });
    c.changePool((v: any) => v.add({ name: "pr", protocol: "openai-responses", baseUrl: up.url, key: "sk-rb2fixture0000cccc", defaultModel: "m", models: ["m"] }));
    c.changePool((v: any) => v.add({ name: "ps", protocol: "anthropic", baseUrl: up.url, key: "sk-rb2fixture0000dddd", defaultModel: "m", models: ["m"] }));
    const s = await startServer(c, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
    deviceToken = s.devices.create("gw").token;
    const deviceAuth = { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" };
    mainBase = `http://127.0.0.1:${s.port}`;
    const st: any = await (await fetch(`${mainBase}/api/gateway/config`, { method: "PATCH", headers: deviceAuth, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
    token = ((await (await fetch(`${mainBase}/api/gateway/rotate-token`, { method: "POST", headers: deviceAuth })).json()) as any).token;
    origin = st.baseUrl.replace(/\/v1$/, "");
    closeAll = async () => { await c.gateway.stop().catch(() => {}); s.server.closeAllConnections?.(); s.server.close(); await c.pluginHost.closeAll().catch(() => {}); await up.close(); };
  });
  after(async () => { await closeAll(); });
  const post = (path: string, body: unknown, base = origin, bearer = token) => fetch(`${base}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const tools = [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }];

  test("S-3 → Responses upstream: top_p and tool_choice are written in the Responses shape", async () => {
    for (const [choice, wire] of [[{ type: "function", function: { name: "f" } }, { type: "function", name: "f" }], ["required", "required"], ["none", "none"]] as const) {
      const res = await post("/v1/chat/completions", { model: "pr/m", top_p: 0.4, tool_choice: choice, tools, messages: [{ role: "user", content: "鹤" }] });
      assert.equal(res.status, 200);
      await res.json();
      const sent = up.requests.at(-1)!;
      assert.match(sent.path, /\/responses$/);
      assert.equal(sent.body.top_p, 0.4);
      assert.deepEqual(sent.body.tool_choice, wire);
    }
  });

  test("S-3 → Responses upstream: stop is refused with 501 (the Responses API has no stop), nothing is sent", async () => {
    const before = up.requests.length;
    const res = await post("/v1/chat/completions", { model: "pr/m", stop: ["5"], messages: [{ role: "user", content: "从1数到9" }] });
    assert.equal(res.status, 501);
    await res.text();
    const res2 = await post("/v1/messages", { model: "pr/m", max_tokens: 20, stop_sequences: ["5"], messages: [{ role: "user", content: "从1数到9" }] });
    assert.equal(res2.status, 501);
    await res2.text();
    assert.equal(up.requests.length, before, "the request never reaches the upstream");
    const ok = await post("/v1/chat/completions", { model: "pr/m", messages: [{ role: "user", content: "鹤" }] });
    assert.equal(ok.status, 200, "the Responses account is not penalised by the refusal");
    await ok.json();
  });

  test("S-3 plugin without a Vault account: stop, top_p and tool_choice reach translateAndFetch", async () => {
    const res = await post("/v1/chat/completions", { model: "plugin:rb2-plug/m", stop: "END", top_p: 0.3, tool_choice: "required", tools, messages: [{ role: "user", content: "x" }] }, mainBase, deviceToken);
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.deepEqual(JSON.parse(body.choices[0].message.content), { stop: ["END"], topP: 0.3, toolChoice: "required" });
  });

  test("N-2 /v1/messages: an upstream stop on a stop sequence answers stop_reason stop_sequence with the sequence (JSON and stream)", async () => {
    const res = await post("/v1/messages", { model: "ps/m", max_tokens: 20, stop_sequences: ["END"], messages: [{ role: "user", content: "数数" }] });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.stop_reason, "stop_sequence");
    assert.equal(body.stop_sequence, "END");
    const sres = await post("/v1/messages", { model: "ps/m", max_tokens: 20, stream: true, stop_sequences: ["END"], messages: [{ role: "user", content: "数数" }] });
    const delta = (await sseEvents(sres)).find((e) => e.type === "message_delta");
    assert.equal(delta.delta.stop_reason, "stop_sequence");
    assert.equal(delta.delta.stop_sequence, "END");
  });
});
