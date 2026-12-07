/**
 * RB3 / BB-02：网关回给调用方的 usage 保留上游报的缓存命中与思考 token（只增可选字段）。
 * OpenAI chat（非流式/流式）：prompt_tokens_details.cached_tokens、completion_tokens_details.reasoning_tokens；
 * Responses：input_tokens_details.cached_tokens、output_tokens_details.reasoning_tokens、total_tokens。
 * （Anthropic 出口的 cache_read_input_tokens 由 RB2 BL-05 修，不在此重复。）全部本机合成上游。
 */
import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const usage = { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 25 } };

async function withGateway(fn: (call: (path: string, body: unknown) => Promise<Response>) => Promise<void>) {
  const up = createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ model: "m", choices: [], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "m", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage }));
    });
  });
  await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()));
  const crane = new Crane({ home: tmp("rb3-bb02-"), userHome: tmp("rb3-bb02u-") });
  crane.changePool((v: any) => v.add({ name: "P", protocol: "openai", baseUrl: `http://127.0.0.1:${(up.address() as any).port}/v1`, key: "sk-rb3bb02-aaaaaaaaaaaa", defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  try {
    const { token } = devices.create("rb3"); const h2 = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h2, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
    const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h2 })).json() as any;
    const origin = st.baseUrl.replace(/\/v1$/, "");
    await fn((path, body) => fetch(`${origin}${path}`, { method: "POST", headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  } finally { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); up.closeAllConnections(); up.close(); }
}

test("BB-02: /v1/chat/completions keeps cached_tokens and reasoning_tokens (non-streaming and streaming)", async () => {
  await withGateway(async (call) => {
    const j: any = await (await call("/v1/chat/completions", { model: "m", messages: [{ role: "user", content: "hi" }] })).json();
    assert.equal(j.usage.prompt_tokens, 100);
    assert.equal(j.usage.prompt_tokens_details?.cached_tokens, 60);
    assert.equal(j.usage.completion_tokens_details?.reasoning_tokens, 25);
    const text = await (await call("/v1/chat/completions", { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] })).text();
    const withUsage = text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6))).find((c) => c.usage);
    assert.equal(withUsage?.usage.prompt_tokens_details?.cached_tokens, 60);
    assert.equal(withUsage?.usage.completion_tokens_details?.reasoning_tokens, 25);
  });
});

test("BB-02: /v1/responses usage carries total_tokens and the cached / reasoning details", async () => {
  await withGateway(async (call) => {
    const j: any = await (await call("/v1/responses", { model: "m", input: "hi" })).json();
    assert.equal(j.usage.input_tokens, 100);
    assert.equal(j.usage.output_tokens, 40);
    assert.equal(j.usage.total_tokens, 140);
    assert.equal(j.usage.input_tokens_details?.cached_tokens, 60);
    assert.equal(j.usage.output_tokens_details?.reasoning_tokens, 25);
    const text = await (await call("/v1/responses", { model: "m", input: "hi", stream: true })).text();
    const done = text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6))).find((e) => e.type === "response.completed");
    assert.equal(done?.response.usage.input_tokens_details?.cached_tokens, 60);
    assert.equal(done?.response.usage.output_tokens_details?.reasoning_tokens, 25);
  });
});
