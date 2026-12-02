/**
 * QA1 NT-F8（out/repro/fault/FINDINGS.md）：上游已接受（2xx 头已到 / 已出字）之后失败——断流、总时长超时、
 * 有头无数据——上游已执行并可能计费，账本必须带 outcome:"accepted"（token 未知），不能只有 server/5xx。
 * 连接前失败（未接受）不得带此标记。全部本机合成上游，不调用真实上游。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { AccountPool, type AttemptRecord } from "../src/accounts.ts";
import { UsageLedger } from "../src/usage.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

process.env.QA1_F8_KEY_A = "sk-qa1-f8-synthetic-key-aaaa";
process.env.QA1_F8_KEY_B = "sk-qa1-f8-synthetic-key-bbbb";
type H = (req: IncomingMessage, res: ServerResponse) => void;
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
async function upstream(t: TestContext | undefined, h: H) {
  const s = createServer((req, res) => { req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const close = () => { s.closeAllConnections(); s.close(); };
  t?.after(close);
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, close };
}
const frame = (text: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`;
const head = (res: ServerResponse) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders(); };
const dropAfterOutput: H = (_q, res) => { head(res); res.write(frame("前半句")); setTimeout(() => res.socket?.destroy(), 50); };
const headStall: H = (_q, res) => { head(res); };
const slowForever: H = (_q, res) => { head(res); const iv = setInterval(() => { if (res.destroyed) return clearInterval(iv); res.write(frame("字")); }, 80); res.on("close", () => clearInterval(iv)); };
const timeouts = { firstByteMs: 400, idleMs: 400, totalMs: 900 };
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], timeouts } as any;

async function poolRun(t: TestContext, h: H) {
  const a = await upstream(t, h);
  const ledger: AttemptRecord[] = [];
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: a.url, model: "m", apiKeyEnv: "QA1_F8_KEY_A", priority: 0 },
  ] as any, { onAttempt: (r) => ledger.push(r) });
  let err: any;
  try { await pool.complete(req, { onDelta: () => {} } as any); } catch (e) { err = e; }
  return { err, ledger };
}

for (const [label, h] of [["stream drop after output", dropAfterOutput], ["200 head then no bytes", headStall], ["total timeout while streaming", slowForever]] as [string, H][]) {
  test(`NT-F8 pool: ${label} → ledger outcome "accepted"`, async (t) => {
    const r = await poolRun(t, h);
    assert.ok(r.err, "the attempt fails");
    assert.equal(r.ledger.length, 1);
    assert.notEqual(r.ledger[0].status, "ok");
    assert.equal(r.ledger[0].outcome, "accepted", JSON.stringify(r.ledger[0]));
  });
}

test("NT-F8 pool: a refused connection (never accepted) carries no accepted outcome", async (t) => {
  const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as any).port; await new Promise<void>((r) => s.close(() => r()));
  const b = await upstream(t, (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] })); });
  const ledger: AttemptRecord[] = [];
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: `http://127.0.0.1:${port}/v1`, model: "m", apiKeyEnv: "QA1_F8_KEY_A", priority: 0 },
    { id: "B", provider: "openai", baseUrl: b.url, model: "m", apiKeyEnv: "QA1_F8_KEY_B", priority: 1 },
  ] as any, { onAttempt: (r) => ledger.push(r) });
  await pool.complete(req, {} as any);
  assert.equal(ledger[0].outcome, undefined);
});

test("NT-F8 ledger: the accepted outcome is written to the usage JSONL", (t) => {
  const home = tmp("qa1-f8-ledger-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ledger = new UsageLedger(home);
  ledger.record("coder", { accountId: "A", provider: "openai", model: "m", latencyMs: 5, status: "server", httpStatus: 502, outcome: "accepted" } as any);
  const rows = readdirSync(join(home, "usage")).flatMap((f) => readFileSync(join(home, "usage", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  assert.equal(rows[0].outcome, "accepted");
});

test("NT-F8 gateway: a stream that drops after output is recorded with outcome accepted", async () => {
  const up = await upstream(undefined, dropAfterOutput);
  const home = tmp("qa1-f8-gw-");
  const crane = new Crane({ home, userHome: tmp("qa1-f8-gwu-") });
  crane.changePool((v: any) => v.add({ name: "P0", protocol: "openai", baseUrl: up.url, key: "sk-qa1-f8-gw-key-cccccccccc", defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  try {
    const { token } = devices.create("qa"); const h2 = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h2, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
    const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h2 })).json() as any;
    const origin = st.baseUrl.replace(/\/v1$/, "");
    const r = await fetch(`${origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" }, body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }) });
    await r.text();
    const rows = readdirSync(join(home, "usage")).flatMap((f) => readFileSync(join(home, "usage", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
    const gwRows = rows.filter((l) => l.role === "gateway");
    assert.equal(gwRows.length, 1, JSON.stringify(rows));
    assert.notEqual(gwRows[0].status, "ok");
    assert.equal(gwRows[0].outcome, "accepted");
  } finally { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); up.close(); await crane.close().catch(() => {}); }
});
