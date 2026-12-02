import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import "./helpers.ts";
import { AccountPool, PoolError } from "../src/accounts.ts";

type H = (req: IncomingMessage, res: ServerResponse) => void;
async function upstream(h: H) {
  let hits = 0;
  const s = createServer((req, res) => { hits++; req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits: () => hits, close: () => { s.closeAllConnections(); s.close(); } };
}
const okB: H = (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "B" } }] })); };
process.env.R2_KEY = "sk-r2";
async function run(aH: H) {
  const a = await upstream(aH), b = await upstream(okB);
  const pool = new AccountPool([
    { id: "A", provider: "openai", baseUrl: a.url, model: "m", apiKeyEnv: "R2_KEY", priority: 0 },
    { id: "B", provider: "openai", baseUrl: b.url, model: "m", apiKeyEnv: "R2_KEY", priority: 1 },
  ] as any);
  try {
    const r = await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] } as any, { timeouts: { firstByteMs: 3000, idleMs: 1500, totalMs: 8000 } } as any);
    return { ok: r.text, err: undefined as any, b: b.hits() };
  } catch (e) { return { ok: undefined, err: e as any, b: b.hits() }; } finally { a.close(); b.close(); }
}

test("2xx with a corrupt JSON body is accepted-uncertain and never re-sent to another account", async () => {
  const r = await run((_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"choi'); });
  assert.equal(r.b, 0);
  assert.ok(r.err instanceof PoolError && r.err.accepted === true);
});

test("2xx SSE dropped before any text, or ended with no reply and no end marker: no failover", async () => {
  for (const h of [
    ((_q, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n'); setTimeout(() => res.socket?.destroy(), 20); }) as H,
    ((_q, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(); }) as H,
  ]) {
    const r = await run(h);
    assert.equal(r.b, 0);
    assert.equal(r.err?.accepted, true);
  }
});

test("explicit pre-acceptance rejections keep resilience: 429 fails over, 400 does not", async () => {
  const r429 = await run((_q, res) => { res.writeHead(429); res.end("{}"); });
  assert.equal(r429.ok, "B");
  const r400 = await run((_q, res) => { res.writeHead(400); res.end('{"error":"bad"}'); });
  assert.equal(r400.b, 0);
});
