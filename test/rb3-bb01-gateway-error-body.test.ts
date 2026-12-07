/**
 * RB3 / BB-01（与 BL-12 同源）：流式请求收到非 SSE 的 JSON 体（GLM `{"code":500,"msg":"404 NOT_FOUND","success":false}`），
 * sse.ts 的非 SSE 分支以前不校验就当回复：网关回 200 + end_turn 空正文。现在必须是错误（或切到下一个渠道）。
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
type H = (req: any, res: any) => void;
async function up(h: H, prefix: string) {
  let hits = 0;
  const s = createServer((req, res) => { hits++; req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(s.address() as any).port}${prefix}`, hits: () => hits, close: () => { s.closeAllConnections?.(); s.close(); } };
}
const glmError: H = (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ code: 500, msg: "404 NOT_FOUND", success: false })); };
const okAnthropic: H = (_q, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model: "m", content: [{ type: "text", text: "from B" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } }));
};

async function withGateway(channels: H[], fn: (call: (stream: boolean) => Promise<Response>, hits: (() => number)[]) => Promise<void>) {
  const ups = [];
  for (const h of channels) ups.push(await up(h, ups.length === 0 ? "/api/anthropic" : "/v1"));
  const crane = new Crane({ home: tmp("rb3-bb01-"), userHome: tmp("rb3-bb01u-") });
  ups.forEach((u, i) => crane.changePool((v: any) => v.add({ name: `P${i}`, protocol: "anthropic", baseUrl: u.url, key: `sk-rb3bb01-${i}-aaaaaaaaaaaa`, defaultModel: "m", models: ["m"] })));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  try {
    const { token } = devices.create("rb3"); const h2 = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h2, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
    const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h2 })).json() as any;
    const origin = st.baseUrl.replace(/\/v1$/, "");
    const call = (stream: boolean) => fetch(`${origin}/v1/messages`, {
      method: "POST", headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", max_tokens: 64, stream, messages: [{ role: "user", content: "hi" }] }),
    });
    await fn(call, ups.map((u) => u.hits));
  } finally { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); for (const u of ups) u.close(); }
}

test("BB-01: streaming /v1/messages whose only channel answers 200 + GLM error JSON is an error, never 200 + end_turn", async () => {
  await withGateway([glmError], async (call) => {
    const r = await call(true);
    const text = await r.text();
    assert.ok(!/"stop_reason":"end_turn"/.test(text), `no successful end_turn: ${text.slice(0, 300)}`);
    assert.ok(r.status !== 200 || /event: error/.test(text), `an error status or an SSE error event: ${r.status} ${text.slice(0, 300)}`);
    assert.match(text, /404 NOT_FOUND/);
  });
});

test("BB-01: non-streaming /v1/messages with the same body is an error too", async () => {
  await withGateway([glmError], async (call) => {
    const r = await call(false);
    const text = await r.text();
    assert.notEqual(r.status, 200, text.slice(0, 300));
    assert.ok(!/"stop_reason":"end_turn"/.test(text));
  });
});

test("BB-01: with a second channel the gateway fails over and answers from it", async () => {
  await withGateway([glmError, okAnthropic], async (call, hits) => {
    const r = await call(true);
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.match(text, /from B/);
    assert.equal(hits[0](), 1);
    assert.equal(hits[1](), 1);
  });
});
