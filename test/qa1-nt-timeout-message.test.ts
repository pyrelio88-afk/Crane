/**
 * QA1：首字节/空闲超时文案在亚秒配置下不再显示 "within 0s"（修前：Math.round(100/1000)=0）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { OpenAIProvider } from "../src/providers/openai.ts";

test("QA1: sub-second first-byte timeout message names the real limit (ms), not 0s", async (t) => {
  const s = createServer(() => { /* never answers */ });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => { s.closeAllConnections(); s.close(); });
  const url = `http://127.0.0.1:${(s.address() as any).port}/v1`;
  const req = { model: "m", system: "", messages: [{ role: "user", content: "hi" }], tools: [], timeouts: { firstByteMs: 120 } } as any;
  await assert.rejects(new OpenAIProvider(url, "sk").complete(req), (e: any) => {
    assert.match(String(e.message), /no first byte within 120ms/);
    assert.doesNotMatch(String(e.message), /within 0s/);
    return true;
  });
});
