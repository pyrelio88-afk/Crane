import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
type H = (req: any, res: any) => void;
async function up(h: H) {
  let hits = 0;
  const s = createServer((req, res) => { hits++; let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits: () => hits, close: () => { s.closeAllConnections?.(); s.close(); } };
}
const okB: H = (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "B" } }] })); };
async function withGateway(aH: H, fn: (call: () => Promise<Response>, a: any, b: any) => Promise<string>) {
  const a = await up(aH), b = await up(okB);
  const crane = new Crane({ home: tmp("rev-gw11-"), userHome: tmp("rev-gw11u-") });
  crane.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: a.url, key: "sk-aaaaaaaaaaaa1111", defaultModel: "m", models: ["m"] }));
  crane.changePool((v: any) => v.add({ name: "PB", protocol: "openai", baseUrl: b.url, key: "sk-bbbbbbbbbbbb2222", defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  try {
    const { token } = devices.create("rev"); const h2 = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h2, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
    const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h2 })).json() as any;
    const origin = st.baseUrl.replace(/\/v1$/, "");
    const call = () => fetch(`${origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    return await fn(call, a, b);
  } finally { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); a.close(); b.close(); }
}
// R11: account health is shared across gateway requests; accepted-then-lost replies are 502 + outcome unknown.
test("gateway: accepted-then-corrupt reply answers 502 with x-crane-outcome unknown and is not re-sent", async () => {
  await withGateway((_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"choi'); }, async (call, _a, b) => {
    const r = await call(); const body: any = await r.json();
    assert.equal(r.status, 502);
    assert.equal(r.headers.get("x-crane-outcome"), "unknown");
    assert.equal(body.error.outcome, "unknown");
    assert.equal(b.hits(), 0);
    return "";
  });
});
test("gateway: a key that answered 429 rests across requests instead of being tried first again", async () => {
  await withGateway((_q, res) => { res.writeHead(429, { "retry-after": "30", "content-type": "application/json" }); res.end('{"error":{"message":"rate"}}'); }, async (call, a, b) => {
    const r1 = await call(); await r1.text();
    const r2 = await call(); await r2.text();
    assert.equal(r1.status, 200); assert.equal(r2.status, 200);
    assert.equal(a.hits(), 1); assert.equal(b.hits(), 2);
    return "";
  });
});
