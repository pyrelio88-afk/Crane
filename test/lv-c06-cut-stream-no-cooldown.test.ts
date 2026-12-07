// LV-C06（live-code 12-04，OpenAI / Anthropic 协议各复现 1 次）：输出开始之后流被截断，共享凭据被按 server 类冷却 60 秒；
// 钉住该渠道的会话下一回合直接报英文「selected account is cooling down」。截断说明的是这一次连接，不是凭据坏了：
// 不应冷却（或只短冷却），报错用中文。本机合成上游，不调用真实上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import "./helpers.ts";
import { AccountPool } from "../src/accounts.ts";

process.env.LV_C06_KEY = "sk-lv-c06-synthetic";
type H = (req: IncomingMessage, res: ServerResponse) => void;
async function upstream(t: TestContext, h: H) {
  const s = createServer((req, res) => { req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return `http://127.0.0.1:${(s.address() as any).port}/v1`;
}
const frame = (text: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`;
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], timeouts: { firstByteMs: 2_000, idleMs: 2_000, totalMs: 5_000 } } as any;

test("LV-C06 输出开始后断流：凭据不冷却，同一渠道下一次请求照常发出，报错为中文", async (t) => {
  let n = 0;
  const url = await upstream(t, (_q, res) => {
    n++;
    res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders();
    if (n === 1) { res.write(frame("前半句")); setTimeout(() => res.socket?.destroy(), 30); return; }
    res.write(frame("完整回答")); res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`); res.end("data: [DONE]\n\n");
  });
  const pool = new AccountPool([{ id: "glmo", provider: "openai", poolProvider: "glmo", baseUrl: url, model: "m", apiKeyEnv: "LV_C06_KEY" }] as any);
  const execution = { kind: "pool" as const, providerId: "glmo", model: "m" };
  let err: any;
  try { await pool.complete(req, { execution, onDelta: () => {} }); } catch (e) { err = e; }
  assert.ok(err, "the cut stream fails the attempt");
  assert.match(String(err.message), /[\u4e00-\u9fff]/, `error is Chinese: ${err.message}`);
  assert.doesNotMatch(String(err.message), /^stream broke after output started/);
  const st = pool.slots[0].st;
  assert.ok(!(st.cooldownUntil > Date.now() + 5_000), `credential must not rest after a cut stream (cooldownUntil in ${Math.round((st.cooldownUntil - Date.now()) / 1000)}s)`);
  const reply = await pool.complete(req, { execution, onDelta: () => {} });
  assert.equal(reply.text, "完整回答");
  assert.equal(n, 2);
});

test("LV-C06 钉住的渠道确实在冷却时：报错为中文并说明何时恢复", async (t) => {
  const url = await upstream(t, (_q, res) => { res.writeHead(429, { "content-type": "application/json", "retry-after": "120" }); res.end(JSON.stringify({ error: { message: "rate limited" } })); });
  const pool = new AccountPool([{ id: "glmo", provider: "openai", poolProvider: "glmo", baseUrl: url, model: "m", apiKeyEnv: "LV_C06_KEY" }] as any);
  const execution = { kind: "pool" as const, providerId: "glmo", model: "m" };
  await assert.rejects(pool.complete(req, { execution }));
  const err: any = await pool.complete(req, { execution }).then(() => undefined, (e) => e);
  assert.ok(err, "second call is refused while resting");
  assert.equal(err.kind, "rate_limit");
  assert.ok(err.coolUntil > Date.now());
  assert.match(String(err.message), /冷却/, err.message);
  assert.doesNotMatch(String(err.message), /selected account is cooling down/);
});
