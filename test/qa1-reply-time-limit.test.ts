/**
 * QA1 NT-F7（out/repro/fault/FINDINGS.md）：整次回复时长上限（sse.ts totalMs，默认 600s 不变）要能为网关和 Bot 调大，
 * 超限时给明确的「达到整次回复时长上限、已截断」提示（含可调的设置名），而不是只有一句 timeout。
 * 全部本机合成上游；时长用最小值附近的假时钟不可行，所以：配置读写与边界用直接断言，透传用拦截上游请求时检查
 * provider 收到的 timeouts；截断提示用 pool/provider 层的小超时验证。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { DEFAULT_TIMEOUTS, postStream } from "../src/providers/sse.ts";
import { replyTimeoutMs } from "../src/reply-timeout.ts";
import { GatewayServer } from "../src/gateway/server.ts";
import { validateBotRuntimeBinding } from "../src/bot-compute.ts";

test("NT-F7: default whole-reply limit stays 600s; replyTimeoutMs accepts 60s..4h integers only", () => {
  assert.equal(DEFAULT_TIMEOUTS.totalMs, 600_000);
  assert.equal(replyTimeoutMs(1_800_000), 1_800_000);
  assert.equal(replyTimeoutMs(60_000), 60_000);
  assert.equal(replyTimeoutMs(4 * 3_600_000), 4 * 3_600_000);
  for (const bad of [59_999, 4 * 3_600_000 + 1, 1.5e6 + 0.5, "1800000", null, undefined, -1]) assert.equal(replyTimeoutMs(bad), undefined, String(bad));
});

test("NT-F7: gateway replyTimeoutMs is saved, survives a reload, shows in status, and rejects bad values", async () => {
  const home = mkdtempSync(join(tmpdir(), "qa1-f7-gw-"));
  try {
    const gw = new GatewayServer(home, {} as any);
    assert.equal((gw.status() as any).replyTimeoutMs, 600_000, "default is the old 600s");
    await gw.updateConfig({ replyTimeoutMs: 1_800_000 } as any);
    assert.equal((gw.status() as any).replyTimeoutMs, 1_800_000);
    assert.equal(JSON.parse(readFileSync(gw.configFile, "utf8")).replyTimeoutMs, 1_800_000);
    const again = new GatewayServer(home, {} as any);
    assert.equal((again.status() as any).replyTimeoutMs, 1_800_000);
    await assert.rejects(gw.updateConfig({ replyTimeoutMs: 5 } as any), (e: any) => e.status === 400);
    await gw.stop().catch(() => {}); await again.stop().catch(() => {});
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("NT-F7: Bot binding takes botApiReplyTimeoutMs (validated)", () => {
  const b = validateBotRuntimeBinding({ mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiReplyTimeoutMs: 1_800_000 } as any) as any;
  assert.equal(b.botApiReplyTimeoutMs, 1_800_000);
  assert.throws(() => validateBotRuntimeBinding({ mode: "chat", credentialSource: "bot-api", botApiReplyTimeoutMs: 10 } as any), (e: any) => e.status === 400);
});

test("NT-F7: hitting the whole-reply limit mid-stream says the reply was cut at the time limit", async (t) => {
  const s = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const iv = setInterval(() => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "字" } }] })}\n\n`), 50);
      res.on("close", () => clearInterval(iv));
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections(); s.close(); });
  const r = await postStream(`http://127.0.0.1:${(s.address() as any).port}/v1/chat/completions`, { headers: {}, body: {}, label: "openai", timeouts: { firstByteMs: 500, idleMs: 500, totalMs: 400 } });
  let err: any;
  try { for await (const _ of r.events!) { /* drain */ } } catch (e) { err = e; }
  assert.ok(err, "the stream is cut");
  assert.equal(err.replyTimeLimit, true, "marked as the whole-reply time limit");
  assert.match(String(err.message), /整次回复时长上限/);
  assert.match(String(err.message), /已截断/);
});
