// QA1 NT-PERF-04（out/repro/perf/FINDINGS.md）：Crane 在原生 Bot 回合途中被 kill -9，
// 上游已接受并流出部分回复。重启后核对投递不得判 failed_not_accepted（「可以重试」，重试=上游重复计费），
// 应保留为 uncertain；用户这条消息也不能从 Bot 转写中消失。
// 模拟崩溃：收到 accepted 事件后立刻按字节复制 CRANE_HOME（= kill -9 那一刻的磁盘状态），在副本上起新进程核对。
// 本机假上游，合成数据，不含任何真实 Key。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeModel, tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

async function boot(t: TestContext, home: string) {
  const crane = new Crane({ home, rolesDir: join(home, "roles.d"), userHome: home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", channels: false, automations: false, recover: false } as any);
  t.after(async () => {
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections?.();
    await closed;
    await crane.close();
  });
  const { token } = devices.create("qa1-crash");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" };
  const base = `http://127.0.0.1:${port}`;
  const api = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(8000) });
  return { crane, api };
}

test("NT-PERF-04: delivery accepted with upstream output, then crash → reconcile keeps it uncertain and the user message stays in the transcript", async (t) => {
  const model = await fakeModel([{ text: "上游已经开始回复的一段很长的内容……".repeat(20), chunk: 6, hangAfter: 4 }]);
  const state = tempHome([]);
  const snap = mkdtempSync(join(tmpdir(), "crane-qa1-crash-"));
  t.after(async () => {
    await model.close();
    rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(snap, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const a = await boot(t, state.home);
  const bot = a.crane.bots.create({
    kind: "api", name: "QA1 Crash Bot", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: model.url },
    hasBotApiKey: true,
  } as any);
  a.crane.botRuntimeCredentials.setApiKey(bot.id, "qa1-fixture-key");

  const ac = new AbortController();
  const res = await a.api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "崩溃前发出的问题", requestId: "qa1-crash-1" }), signal: ac.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let sawDelta = false;
  while (!sawDelta) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    sawDelta = /"type":"delta"/.test(buf);
  }
  assert.ok(sawDelta, "upstream streamed part of the reply before the crash");
  // kill -9 那一刻的磁盘状态
  cpSync(state.home, snap, { recursive: true });
  ac.abort();
  await reader.cancel().catch(() => {});

  const b = await boot(t, snap);
  const before = b.crane.botDelivery.get(bot.id, "qa1-crash-1");
  assert.equal(before?.status, "accepted");
  const rec = await (await b.api(`/api/bots/${bot.id}/deliveries/qa1-crash-1/reconcile`, { method: "POST", body: "{}" })).json();
  assert.notEqual(rec.record.status, "failed_not_accepted", "upstream already accepted and streamed; a retry would be billed twice");
  assert.equal(rec.record.status, "uncertain");
  // 重复核对稳定
  const rec2 = await (await b.api(`/api/bots/${bot.id}/deliveries/qa1-crash-1/reconcile`, { method: "POST", body: "{}" })).json();
  assert.equal(rec2.record.status, "uncertain");
  const msgs = await (await b.api(`/api/bots/${bot.id}/messages`)).json();
  const users = msgs.messages.filter((m: any) => m.type === "user" && m.text === "崩溃前发出的问题");
  assert.equal(users.length, 1, "the interrupted user message stays in the Bot transcript exactly once");
});
