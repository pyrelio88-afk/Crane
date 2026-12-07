// LV-C11（live-code 12-04）：用户取消导致的 aborted 账本行记 0 token（上游此时还没给 usage），已发出的输入与已流出的输出都没计入，
// 预算可以靠取消绕过。取消的这一行应带估算的输入 token（并标明是估算）。本机合成上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import "./helpers.ts";
import { AccountPool, type AttemptRecord } from "../src/accounts.ts";

process.env.LV_C11_KEY = "sk-lv-c11-synthetic";

test("LV-C11 取消的请求：账本行带估算的输入 / 输出 token", async (t) => {
  const s = createServer((req, res) => { req.resume(); req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders();
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "已经输出的一段文字".repeat(20) } }] })}\n\n`);
  }); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections(); s.close(); });
  const ledger: AttemptRecord[] = [];
  const pool = new AccountPool([{ id: "A", provider: "openai", baseUrl: `http://127.0.0.1:${(s.address() as any).port}/v1`, model: "m", apiKeyEnv: "LV_C11_KEY" }] as any, { onAttempt: (r) => ledger.push(r) });
  const ac = new AbortController();
  const system = "你是一个认真负责的程序员角色。".repeat(300);
  await assert.rejects(pool.complete({ system, messages: [{ role: "user", content: "写一个很长的函数" }], tools: [], signal: ac.signal } as any, { onDelta: () => ac.abort() }));
  assert.equal(ledger.length, 1);
  const line = ledger[0] as any;
  assert.equal(line.status, "aborted");
  assert.ok((line.usage?.input ?? 0) > 1_000, `estimated input tokens: ${JSON.stringify(line.usage)}`);
  assert.ok((line.usage?.output ?? 0) > 0, `estimated output tokens: ${JSON.stringify(line.usage)}`);
  assert.equal(line.estimated, true);
});
