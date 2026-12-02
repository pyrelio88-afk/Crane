// QA1 NT-UI-02：原生 Bot 回复被上游 finish_reason=length 截断时，是「被截断的回复」而不是「发送失败」：
// 转写保留已生成正文并标 status:"limit"，HTTP 回 done/limit，投递记录为 done（不给重试）。合成数据，无真实 Key。
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { fakeModel, tempHome, readSSE } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

test("NT-UI-02 HTTP: an output-limit stop keeps the truncated reply (done/limit), not failed_not_accepted", async (t) => {
  const model = await fakeModel([{ text: "天气是头号话题。".repeat(20), finish: "length" }]);
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", channels: false, automations: false, recover: false } as any);
  t.after(async () => {
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections?.(); await closed; await crane.close(); await model.close();
    rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const bot = crane.bots.create({ kind: "api", name: "Limit Bot", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: model.url }, hasBotApiKey: true } as any);
  crane.botRuntimeCredentials.setApiKey(bot.id, "qa1-fixture-key");
  const { token } = devices.create("qa1");
  const res = await fetch(`http://127.0.0.1:${port}/api/bots/${bot.id}/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" }, body: JSON.stringify({ text: "写长文", requestId: "qa1-limit-1" }), signal: AbortSignal.timeout(8000) });
  const events = await readSSE(res);
  const done = events.find((e: any) => e.type === "done");
  assert.ok(done, `no done event: ${JSON.stringify(events.map((e: any) => e.type))}`);
  assert.equal(done.status, "limit");
  assert.ok(String(done.text).startsWith("天气是头号话题。"));
  assert.ok(!events.some((e: any) => e.type === "error"), "must not be reported as a failed send");
  const msgs: any[] = crane.bots.getMessages(bot.id);
  assert.equal(msgs.at(-1).type, "assistant");
  assert.equal(msgs.at(-1).status, "limit");
  assert.equal(msgs.at(-1).text, done.text);
});
