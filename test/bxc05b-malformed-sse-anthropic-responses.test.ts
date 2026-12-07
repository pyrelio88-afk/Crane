// BX-C05 同类：anthropic / responses 协议的 2xx SSE 里帧解析不了、又没有任何输出时，不得当成成功的空回复；
// 已 2xx 接受，不得转给第二把 Key 重发。只用本机 mock 与假 Key。
import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPool } from "../src/accounts.ts";
import { HealthStore } from "../src/pool-health.ts";
import { mock, FAKE_A, FAKE_B, msg } from "./bxc-common.ts";

async function run(t: any, provider: string, frames: string[]) {
  const up = await mock(t, (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const f of frames) res.write(f);
    res.end();
  });
  const records: any[] = [];
  const pool = new AccountPool([
    { id: "s1", provider, baseUrl: up.url, model: "m", apiKey: FAKE_A, priority: 0 },
    { id: "s2", provider, baseUrl: up.url, model: "m", apiKey: FAKE_B, priority: 1 },
  ] as any, { health: new HealthStore(), onAttempt: (r) => records.push(r) });
  const r = await pool.complete(msg, { model: "m" }).then((x) => ({ ok: true, text: x.text, e: undefined as any }), (e) => ({ ok: false, text: e.message, e }));
  return { r, records, hits: up.hits(), pool };
}

test("BX-C05 anthropic：message_start + 畸形帧 + message_stop 不应被当作成功的空回复", async (t) => {
  const { r, records, hits } = await run(t, "anthropic", [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "m", usage: { input_tokens: 1 } } })}\n\n`,
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"hel\n\n",
    "event: content_block_delta\ndata: <html>502 Bad Gateway</html>\n\n",
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ]);
  assert.equal(r.ok, false, `畸形流被当成成功：text=${JSON.stringify(r.text)}`);
  assert.equal(r.e?.accepted, true, "已 2xx 接受，应标 accepted");
  assert.equal(hits, 1, "不得转给第二把 Key 重发");
  assert.ok(!records.some((x) => x.status === "ok"), `用量不应记 ok：${records.map((x) => x.status).join(",")}`);
});

test("BX-C05 responses：畸形帧 + response.completed 不应被当作成功的空回复", async (t) => {
  const { r, records, hits } = await run(t, "openai-responses", [
    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hel\n\n",
    "data: <html>502 Bad Gateway</html>\n\n",
    `data: ${JSON.stringify({ type: "response.completed", response: { model: "m" } })}\n\n`,
  ]);
  assert.equal(r.ok, false, `畸形流被当成成功：text=${JSON.stringify(r.text)}`);
  assert.equal(r.e?.accepted, true);
  assert.equal(hits, 1);
  assert.ok(!records.some((x) => x.status === "ok"));
});

test("BX-C05 responses：全是畸形帧 + [DONE]：按已接受处理，不转给第二把 Key 重发", async (t) => {
  const { r, hits } = await run(t, "openai-responses", [
    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hel\n\n",
    "data: <html>502 Bad Gateway</html>\n\n",
    "data: [DONE]\n\n",
  ]);
  assert.equal(r.ok, false);
  assert.equal(r.e?.accepted, true, `应标 accepted：${r.text}`);
  assert.equal(hits, 1, "已 2xx 接受的请求不得重发");
});

test("BX-C05 回归：正常流里夹一个畸形帧但有输出，仍正常返回", async (t) => {
  const { r } = await run(t, "openai", [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`,
    "data: <html>oops</html>\n\n",
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.text, "hi");
});
