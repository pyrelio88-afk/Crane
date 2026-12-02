/**
 * RB3 / BC-15：首字节超时 / 拿到响应头前连接被重置时，上游可能已执行并计费。
 * 修后：原请求被中止（上游看到连接关闭），账本记一条 outcome:"uncertain" 占位，切号时跳过同一 Key 的其他渠道；
 * 连接根本没建立（ECONNREFUSED）仍按普通失败切号，不标 uncertain。全部本机合成上游。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import "./helpers.ts";
import { AccountPool, type AttemptRecord } from "../src/accounts.ts";
import { HttpError } from "../src/types.ts";
import { UsageLedger } from "../src/usage.ts";

process.env.RB3_BC15_K1 = "sk-rb3-bc15-key-one-000000";
process.env.RB3_BC15_K2 = "sk-rb3-bc15-key-two-000000";

type H = (req: IncomingMessage, res: ServerResponse) => void;
async function upstream(t: TestContext, h: H) {
  let hits = 0, bodies = 0, closedEarly = 0;
  const s = createServer((req, res) => {
    hits++;
    req.resume();
    req.on("end", () => { bodies++; h(req, res); });
    res.on("close", () => { if (!res.writableEnded) closedEarly++; });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits: () => hits, bodies: () => bodies, closedEarly: () => closedEarly };
}
const ok = (text: string): H => (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); };
const stall = (ms: number): H => (_q, res) => { setTimeout(() => { if (!res.destroyed) ok("late A")(_q, res); }, ms); };
const timeouts = { firstByteMs: 400, idleMs: 2000, totalMs: 8000 };
const req = { system: "s", messages: [{ role: "user", content: "hi" }], tools: [], timeouts } as any;

test("BC-15: first-byte timeout aborts the request, records an uncertain ledger line, skips other channels of the same key", async (t) => {
  const a = await upstream(t, stall(1500));
  const a2 = await upstream(t, ok("A2 same key"));
  const b = await upstream(t, ok("from B"));
  const ledger: AttemptRecord[] = [];
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: a.url, model: "m", apiKeyEnv: "RB3_BC15_K1", priority: 0 },
    { id: "A2", provider: "openai", baseUrl: a2.url, model: "m", apiKeyEnv: "RB3_BC15_K1", priority: 1 },
    { id: "B", provider: "openai", baseUrl: b.url, model: "m", apiKeyEnv: "RB3_BC15_K2", priority: 2 },
  ] as any, { onAttempt: (r) => ledger.push(r) });
  const reply = await pool.complete(req, {} as any);
  assert.equal(reply.text, "from B");
  assert.equal(a.bodies(), 1, "A received the whole request (it may bill it)");
  assert.equal(a2.hits(), 0, "never re-sent through another channel of the same key");
  const la = ledger.find((r) => r.accountId === "A")!;
  assert.equal(la.outcome, "uncertain");
  assert.notEqual(la.status, "ok");
  assert.equal(ledger.find((r) => r.accountId === "B")!.outcome, undefined);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(a.closedEarly(), 1, "the original request was aborted (connection closed before A answered)");
});

test("BC-15: when only channels of the uncertain key remain, the error says the outcome is uncertain and nothing is re-sent", async (t) => {
  const a = await upstream(t, stall(1500));
  const a2 = await upstream(t, ok("A2 same key"));
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: a.url, model: "m", apiKeyEnv: "RB3_BC15_K1", priority: 0 },
    { id: "A2", provider: "openai", baseUrl: a2.url, model: "m", apiKeyEnv: "RB3_BC15_K1", priority: 1 },
  ] as any);
  await assert.rejects(pool.complete(req, {} as any), (e: any) => e instanceof HttpError && e.uncertain === true && /billed/.test(e.message));
  assert.equal(a2.hits(), 0);
});

test("BC-15: a connection that never opened (refused) is a plain failure: not uncertain, the same key's other channel may serve", async (t) => {
  const a2 = await upstream(t, ok("A2 same key"));
  // a port that refuses connections
  const refused = createServer(); await new Promise<void>((r) => refused.listen(0, "127.0.0.1", () => r()));
  const port = (refused.address() as any).port; await new Promise<void>((r) => refused.close(() => r()));
  const ledger: AttemptRecord[] = [];
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: `http://127.0.0.1:${port}/v1`, model: "m", apiKeyEnv: "RB3_BC15_K1", priority: 0 },
    { id: "A2", provider: "openai", baseUrl: a2.url, model: "m", apiKeyEnv: "RB3_BC15_K1", priority: 1 },
  ] as any, { onAttempt: (r) => ledger.push(r) });
  const reply = await pool.complete(req, {} as any);
  assert.equal(reply.text, "A2 same key");
  assert.equal(ledger[0].outcome, undefined);
});

test("BC-15: the usage ledger keeps the uncertain placeholder (optional field) and still writes ordinary lines without it", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "crane-rb3-bc15-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const usage = new UsageLedger(home);
  usage.record("r", { accountId: "A", provider: "openai", model: "m", status: "server", httpStatus: 504, latencyMs: 400, outcome: "uncertain" } as any);
  usage.record("r", { accountId: "B", provider: "openai", model: "m", status: "ok", latencyMs: 10, usage: { input: 1, output: 1 } } as any);
  const dir = join(home, "usage");
  const lines = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n")).map((l) => JSON.parse(l));
  assert.equal(lines.find((l) => l.account === "A").outcome, "uncertain");
  assert.equal("outcome" in lines.find((l) => l.account === "B"), false);
});
