/**
 * RB3 / BL-12（+ BL-10）：上游 HTTP 200 但响应体是错误。
 * 不能当成「成功的空回复」：号池记失败并切号，账本不记 ok，Code 回合不以 done 结束；
 * 模型列表测试把 HTTP 200 + {"code":401} 报成鉴权失败。全部为本机合成上游，不调用真实上游。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fakeModel, tempHome } from "./helpers.ts";
import { AccountPool, PoolError, type AttemptRecord } from "../src/accounts.ts";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";

process.env.RB3_BL12_KEY = "sk-rb3-bl12-synthetic-key-0001";

type H = (req: IncomingMessage, res: ServerResponse) => void;
async function upstream(t: TestContext, h: H, prefix = "/v1") {
  let hits = 0;
  const s = createServer((req, res) => { hits++; req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}${prefix}`, hits: () => hits };
}
const json = (body: unknown, ct = "application/json"): H => (_q, res) => { res.writeHead(200, { "content-type": ct }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
const okOpenAI = json({ model: "m", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "from B" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
const okAnthropic = json({ model: "m", content: [{ type: "text", text: "from B" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } });

async function poolRun(t: TestContext, provider: "openai" | "anthropic", aHandler: H, aPrefix = "/v1") {
  const a = await upstream(t, aHandler, aPrefix);
  const b = await upstream(t, provider === "openai" ? okOpenAI : okAnthropic);
  const ledger: AttemptRecord[] = [];
  const pool = new AccountPool([
    { id: "A", provider, baseUrl: a.url, model: "m", apiKeyEnv: "RB3_BL12_KEY", priority: 0 },
    { id: "B", provider, baseUrl: b.url, model: "m", apiKeyEnv: "RB3_BL12_KEY", priority: 1 },
  ] as any, { onAttempt: (r) => ledger.push(r) });
  let text: string | undefined, err: any;
  try { text = (await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] } as any, {} as any)).text; }
  catch (e) { err = e; }
  return { text, err, ledger, pool, aHits: a.hits(), bHits: b.hits() };
}

test("BL-12: anthropic 200 + {code:500,msg:'404 NOT_FOUND'} (Base URL without /v1) is a failure: fails over, counts a fail, ledger not ok", async (t) => {
  const r = await poolRun(t, "anthropic", json({ code: 500, msg: "404 NOT_FOUND", success: false }), "/api/anthropic");
  assert.equal(r.text, "from B", "the turn is served by the next account");
  const a = r.ledger.find((x) => x.accountId === "A")!;
  assert.notEqual(a.status, "ok", "the ledger never records the error body as ok");
  assert.equal(a.status, "server");
  assert.match(a.message ?? "", /404 NOT_FOUND/);
  assert.match(a.message ?? "", /\/v1/, "hints the Anthropic Base URL convention");
  const st = r.pool.status().find((s) => s.id === "A")!;
  assert.equal(st.fails, 1);
  assert.equal(st.okCount, 0);
  assert.equal(st.ready, false, "the failing channel cools down");
});

test("BL-12: openai 200 + GLM {code:1302} is a rate limit (fails over), {code:401} disables the account", async (t) => {
  const r1302 = await poolRun(t, "openai", json({ code: 1302, msg: "您当前使用该API的并发数过高", success: false }));
  assert.equal(r1302.text, "from B");
  assert.equal(r1302.ledger[0].status, "rate_limit");
  const r401 = await poolRun(t, "openai", json({ code: 401, msg: "令牌已过期或验证不正确", success: false }));
  assert.equal(r401.text, "from B");
  assert.equal(r401.ledger[0].status, "auth");
  assert.ok(r401.pool.status().find((s) => s.id === "A")!.disabled, "401 in a 200 body disables the account like a real 401");
});

test("BL-12: {error:{...}} in an anthropic 200 body and a body with no content/choices are errors, not empty replies", async (t) => {
  const rErr = await poolRun(t, "anthropic", json({ error: { type: "overloaded_error", message: "busy" } }));
  assert.equal(rErr.text, "from B");
  assert.notEqual(rErr.ledger[0].status, "ok");
  const rEmpty = await poolRun(t, "openai", json({ id: "x", object: "chat.completion" }));
  assert.equal(rEmpty.text, "from B");
  assert.notEqual(rEmpty.ledger[0].status, "ok");
});

test("BL-12: a streaming reply whose first frame is a vendor error envelope fails over", async (t) => {
  const sse: H = (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ code: 1302, msg: "并发数过高", success: false })}\n\n`);
  };
  const r = await poolRun(t, "openai", sse);
  assert.equal(r.text, "from B");
  assert.equal(r.ledger[0].status, "rate_limit");
  const ra = await poolRun(t, "anthropic", sse);
  assert.equal(ra.text, "from B");
  assert.equal(ra.ledger[0].status, "rate_limit");
});

test("BL-12: a 200 HTML page (not JSON) is not a model reply: fails over; a corrupt JSON body stays accepted-uncertain", async (t) => {
  const r = await poolRun(t, "openai", json("<html><body>Welcome</body></html>", "text/html"));
  assert.equal(r.text, "from B");
  assert.notEqual(r.ledger[0].status, "ok");
  const corrupt = await poolRun(t, "openai", json('{"choi'));
  assert.equal(corrupt.bHits, 0);
  assert.ok(corrupt.err instanceof PoolError && corrupt.err.accepted === true);
});

test("BL-12: a Code turn whose only account answers 200 + error body ends with status error, not done", async (t) => {
  const a = await upstream(t, json({ code: 500, msg: "404 NOT_FOUND", success: false }), "/api/anthropic");
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "You are R.", runtime: "agent",
    accounts: [{ id: "a", provider: "anthropic", baseUrl: a.url, model: "m", apiKeyEnv: "RB3_BL12_KEY" }],
  }]);
  const crane = new Crane({ home, rolesDir });
  const events: any[] = [];
  await assert.rejects(crane.send("r", "s", "go", { emit: (e) => events.push(e) }), /404 NOT_FOUND/);
  const done = events.find((e) => e.type === "done");
  assert.equal(done?.status, "error");
  assert.ok(events.some((e) => e.type === "error" && /404 NOT_FOUND/.test(e.text)));
  assert.ok(!events.some((e) => e.type === "assistant" && e.text === ""), "no empty assistant message is written");
});

test("BL-12: a well-formed but empty reply (no text, no tool call) fails the Code turn with a readable error", async () => {
  const model = await fakeModel([{ text: "" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "You are R.", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "RB3_BL12_KEY" }],
  }]);
  const crane = new Crane({ home, rolesDir });
  const events: any[] = [];
  await assert.rejects(crane.send("r", "s", "go", { emit: (e) => events.push(e) }), /空回复/);
  assert.equal(events.find((e) => e.type === "done")?.status, "error");
  assert.ok(events.some((e) => e.type === "error" && /空回复/.test(e.text)));
  await model.close();
});

test("BL-10: model-list probe with HTTP 200 + {code:401} reports an auth failure, not 'response invalid'", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "crane-rb3-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const vault = new ProviderVault(home);
  let secrets: Record<string, string> = {};
  t.mock.method(vault as any, "secrets", () => ({ ...secrets }));
  t.mock.method(vault as any, "writeSecrets", (v: Record<string, string>) => { secrets = { ...v }; });
  const key = process.env.RB3_BL12_KEY!;
  const p = vault.add({ name: "glm", baseUrl: "https://glm.example.test/api/anthropic", key, protocol: "anthropic" } as any);
  const body = JSON.stringify({ code: 401, msg: `令牌已过期或验证不正确 ${key}`, success: false });
  const r = await vault.test(p.id, undefined, (async () => new Response(body, { status: 200 })) as any);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /鉴权失败/);
  assert.ok(!JSON.stringify(r).includes(key), "the key never appears in the probe result");
  const r2 = await vault.test(p.id, undefined, (async () => new Response(JSON.stringify({ code: 500, msg: "404 NOT_FOUND", success: false }), { status: 200 })) as any);
  assert.match(r2.error ?? "", /code 500/);
  assert.match(r2.error ?? "", /404 NOT_FOUND/);
});
