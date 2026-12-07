// RB1 / BC-02（BUG-AUDIT-CORE.md，改写自 bc-gw-fallback.ts）：网关遇到未知或拼错的模型 id 不再把同一个 prompt
// 依次发给全部启用的供应商。修复前：3 个假上游各收到一次 "PRIVATE prompt"；修复后：0 次命中，直接 404 model_not_found，
// 错误体是 OpenAI（/v1/chat/completions）或 Anthropic（/v1/messages）自己的形状。/v1/models 只列可路由的 id（RL1-05 的「只列可路由」）。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `rb1-bc02-${p}`));

async function rig(t: TestContext) {
  const seen: string[] = [];
  const ups = await Promise.all(["A", "B", "C"].map(async (name) => {
    const s = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        seen.push(`${name}:${JSON.parse(b || "{}").model}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "c", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: name }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    t.after(() => { s.closeAllConnections?.(); s.close(); });
    return { name, url: `http://127.0.0.1:${(s.address() as any).port}/v1` };
  }));
  const crane = new Crane({ home: tmp("h-"), userHome: tmp("u-") });
  for (const u of ups) crane.changePool((v: any) => v.add({ name: `P${u.name}`, protocol: "openai", baseUrl: u.url, key: `sk-${u.name.toLowerCase()}aaaaaaaaaa11`, defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const main = { origin: `http://127.0.0.1:${port}`, token: devices.create("rb1").token };
  const st = await crane.gateway.updateConfig({ enabled: true, port: 0 });
  const gw = { origin: `http://127.0.0.1:${st.actualPort}`, token: crane.gateway.ensureToken() };
  return { seen, main, gw };
}

const post = (ep: { origin: string; token: string }, path: string, body: unknown) => fetch(`${ep.origin}${path}`, {
  method: "POST", signal: AbortSignal.timeout(5000),
  headers: { authorization: `Bearer ${ep.token}`, "x-api-key": ep.token, "anthropic-version": "2023-06-01", "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("BC-02: an unknown / mistyped model id reaches 0 of 3 enabled upstreams and answers 404 model_not_found (OpenAI shape), on both ports", async (t) => {
  const { seen, main, gw } = await rig(t);
  for (const ep of [main, gw]) {
    for (const model of ["my-local-cli/opus-typo", "opus-typo"]) {
      const r = await post(ep, "/v1/chat/completions", { model, messages: [{ role: "user", content: "PRIVATE prompt for my local CLI only" }] });
      const body: any = await r.json();
      assert.equal(r.status, 404, `${ep.origin} ${model}`);
      assert.equal(body.error.code, "model_not_found");
      assert.equal(body.error.type, "invalid_request_error");
      assert.equal(body.error.param, "model");
      assert.match(body.error.message, /No enabled provider serves model/);
    }
  }
  assert.deepEqual(seen, [], "no upstream received the prompt");
});

test("BC-02: /v1/messages answers an unknown model in the Anthropic error shape, 0 upstream hits", async (t) => {
  const { seen, main, gw } = await rig(t);
  for (const ep of [main, gw]) {
    const r = await post(ep, "/v1/messages", { model: "claude-typo", max_tokens: 16, messages: [{ role: "user", content: "PRIVATE" }] });
    const body: any = await r.json();
    assert.equal(r.status, 404, ep.origin);
    assert.equal(body.type, "error");
    assert.equal(body.error.type, "not_found_error");
    assert.match(body.error.message, /claude-typo/);
  }
  assert.deepEqual(seen, []);
});

test("BC-02 control: a declared model still routes, and every id /v1/models lists is routable (never model_not_found)", async (t) => {
  const { seen, gw } = await rig(t);
  const list: any = await (await fetch(`${gw.origin}/v1/models`, { headers: { authorization: `Bearer ${gw.token}` } })).json();
  const ids: string[] = list.data.map((m: any) => m.id);
  assert.ok(ids.includes("m"));
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  for (const id of ids) {
    const r = await post(gw, "/v1/chat/completions", { model: id, messages: [{ role: "user", content: "hi" }] });
    const body: any = await r.json();
    assert.notEqual(body?.error?.code, "model_not_found", id);
  }
  assert.ok(seen.length >= 1, "the declared model reached an upstream");
});
