// LV-C08 离线复现：压缩摘要请求被思考吃满 max_tokens（finish_reason=length、正文为空），
// Crane 仍写入 compaction 事件 summary="(empty summary)"，被覆盖的历史从此不再发给模型。
// 运行：npm run test:core -- test/lv-c08-empty-summary.test.ts（由 live-code repro 转为回归测试，断言未改）
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountPool } from "../src/accounts.ts";
import { SessionLog } from "../src/session.ts";
import { ContextManager } from "../src/context.ts";

test("压缩摘要只有思考、finish=length 时不应写入空摘要并丢弃历史", async () => {
  // 与真实 GLM Coding Plan（glm-4.6 实由 glm-5.3-flash 应答）同形：reasoning_content 用满 2048，content 为空
  const srv = http.createServer((req, res) => {
    req.resume(); req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "思考……".repeat(50) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "length" }], usage: { prompt_tokens: 1697, completion_tokens: 2048, completion_tokens_details: { reasoning_tokens: 2048 } } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  }).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  process.env.LV_FAKE_TOKEN = "local-test-only";
  const pool = new AccountPool([{ id: "fx", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "LV_FAKE_TOKEN" }]);
  const dir = mkdtempSync(join(tmpdir(), "lv-c08-"));
  const log = new SessionLog(join(dir, "s.jsonl"), "rv");
  for (let i = 0; i < 4; i++) { log.append({ type: "user", text: `第${i}轮：项目代号是青岚${i}` } as any); log.append({ type: "assistant", text: `记下了 ${i}` } as any); log.append({ type: "done", text: "", status: "done" } as any); }
  const role: any = { id: "rv", name: "rv", accounts: pool.slots.map((s: any) => s.cfg), model: "m" };
  const cm = new ContextManager({ log, role, pool, workspace: dir, state: () => ({}), emit: () => {}, mainAlias: "m" });
  let done: boolean, err: unknown;
  try { done = await cm.compact({ by: "manual" }); } catch (e) { err = e; }
  srv.close();
  const comp = log.all().find((e: any) => e.type === "compaction") as any;
  // 预期：抛错或返回 false、不写 compaction；实际：写入 "(empty summary)"
  assert.ok(!comp, `写入了 compaction：summary=${JSON.stringify(comp?.summary)} coveredUpTo=${comp?.coveredUpTo}（err=${err}）`);
});

test("LV-C08 第一次摘要被思考吃满时，加大预算重试一次；拿到完整摘要才写 compaction", async () => {
  const bodies: any[] = [];
  const srv = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => { raw += c; }); req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (bodies.length === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "思考……" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "length" }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "摘要：项目代号依次为青岚0–青岚2。" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  }).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  process.env.LV_FAKE_TOKEN = "local-test-only";
  const pool = new AccountPool([{ id: "fx", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "LV_FAKE_TOKEN" }]);
  const dir = mkdtempSync(join(tmpdir(), "lv-c08b-"));
  const log = new SessionLog(join(dir, "s.jsonl"), "rv");
  for (let i = 0; i < 4; i++) { log.append({ type: "user", text: `第${i}轮：项目代号是青岚${i}` } as any); log.append({ type: "assistant", text: `记下了 ${i}` } as any); log.append({ type: "done", text: "", status: "done" } as any); }
  const role: any = { id: "rv", name: "rv", accounts: pool.slots.map((s: any) => s.cfg), model: "m" };
  const cm = new ContextManager({ log, role, pool, workspace: dir, state: () => ({}), emit: () => {}, mainAlias: "m" });
  try {
    assert.equal(await cm.compact({ by: "manual" }), true);
  } finally { srv.close(); }
  assert.equal(bodies.length, 2, "one retry");
  assert.ok(bodies[0].max_tokens >= 8_192, `first budget ${bodies[0].max_tokens} fits a reasoning model`);
  assert.ok(bodies[1].max_tokens > bodies[0].max_tokens, "the retry has a larger budget");
  const comp = log.all().find((e: any) => e.type === "compaction") as any;
  assert.equal(comp?.summary, "摘要：项目代号依次为青岚0–青岚2。");
});
