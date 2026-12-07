// BX-S: 正文上限 5 MB，但 SSE 背压上限 1 MB 在「单个事件」上就会触发：发送一条 >1 MB 的消息，
// POST …/messages 的流式响应在发出响应头前就被掐断（客户端只看到网络错误，回合其实已经在跑），
// 之后任何从该事件之前开始的实时流（?since=0 / Last-Event-ID）都在重放到它时被掐断，永远越不过去。本机假模型。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome, readSSE } from "./helpers.ts";

test("BX-S SSE: a single >1 MB (but <5 MB body cap) user message must not make the session unstreamable", async (t: TestContext) => {
  const fm = await fakeModel([{ text: "ok" }]);
  const crane = new Crane(tempHome([{ id: "coder", name: "c", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", baseUrl: fm.url, model: "m", apiKey: "local-test-key", contextWindow: 10_000_000 }] }] as any));
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await fm.close(); });
  const { token } = devices.create("bx");
  const s = crane.createSession("coder", undefined, false);
  const auth = { authorization: `Bearer ${token}` };
  let postError: unknown = null, postTypes: string[] = [];
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/roles/coder/sessions/${s.id}/messages`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ text: "x".repeat(3_000_000) }) });
    postTypes = (await readSSE(r)).map((e) => e.type);
  } catch (e) { postError = (e as any)?.cause?.code ?? String(e); }
  for (let i = 0; i < 100 && crane.isRunning("coder", s.id); i++) await new Promise((r) => setTimeout(r, 50));
  const log = crane.session("coder", s.id).since(0).map((e) => e.type);
  assert.ok(log.includes("done"), "the turn itself ran to completion");
  assert.equal(postError, null, `POST /messages stream was cut before the client saw anything (${postError})`);
  assert.ok(postTypes.includes("done"));
  // live replay from the start
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 1500);
  const seen: string[] = []; let liveError: unknown = null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/roles/coder/sessions/${s.id}/events?since=0`, { headers: auth, signal: ac.signal });
    await readSSE(r, (e) => { seen.push(e.type); });
  } catch (e: any) { if (e?.name !== "AbortError") liveError = e?.cause?.code ?? String(e); }
  clearTimeout(timer);
  assert.equal(liveError, null, `replay from since=0 is cut every time (${liveError})`);
  assert.ok(seen.includes("done"));
});
