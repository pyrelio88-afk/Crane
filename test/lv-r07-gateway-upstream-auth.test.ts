/**
 * LV-R07：上游 401/403（渠道 Key 失效）以前被网关原样回给客户端，客户端会以为是「网关令牌」失效；
 * Anthropic 端点 `/v1/messages` 还回了 OpenAI 形状的错误体。修复后：上游鉴权失败一律 502，原码放在 upstream_status；
 * `/v1/messages` 用 Anthropic 错误形状。网关令牌本身错误仍是 401。本机假上游，不联网。
 */
import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

async function withGateway(upstreamStatus: number, fn: (o: { gwOrigin: string; mainOrigin: string; gw: string; dev: string }) => Promise<void>) {
  const s = createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.writeHead(upstreamStatus, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "1000", message: "身份验证失败。" } })); });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const up = `http://127.0.0.1:${(s.address() as any).port}`;
  const crane = new Crane({ home: tmp("lv-r07-"), userHome: tmp("lv-r07u-") });
  crane.changePool((v: any) => v.add({ name: "OA", protocol: "openai", baseUrl: `${up}/v1`, key: "sk-lv-r07-openai-aaaaaaaa", defaultModel: "m", models: ["m"] }));
  crane.changePool((v: any) => v.add({ name: "AN", protocol: "anthropic", baseUrl: `${up}/anthropic`, key: "sk-lv-r07-anth-bbbbbbbbbb", defaultModel: "a", models: ["a"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  try {
    const { token: dev } = devices.create("lv-r07");
    const h = { authorization: `Bearer ${dev}`, "content-type": "application/json" };
    const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
    const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h })).json() as any;
    await fn({ gwOrigin: st.baseUrl.replace(/\/v1$/, ""), mainOrigin: `http://127.0.0.1:${port}`, gw, dev });
  } finally { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); s.closeAllConnections?.(); s.close(); await crane.close(); }
}

const chat = (origin: string, token: string, model: string) => fetch(`${origin}/v1/chat/completions`, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 20, messages: [{ role: "user", content: "hi" }] }),
});
const messages = (origin: string, token: string, model: string, stream = false) => fetch(`${origin}/v1/messages`, {
  method: "POST", headers: { "x-api-key": token, "anthropic-version": "2023-06-01", "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 20, stream, messages: [{ role: "user", content: "hi" }] }),
});

for (const code of [401, 403]) {
  test(`LV-R07 上游 ${code}：OpenAI 端点回 502 + upstream_status=${code}，不回 ${code}`, async () => {
    await withGateway(code, async ({ gwOrigin, gw }) => {
      const r = await chat(gwOrigin, gw, "m");
      const body = await r.json() as any;
      assert.equal(r.status, 502, JSON.stringify(body).slice(0, 300));
      assert.equal(body.error?.upstream_status, code);
      assert.ok(!JSON.stringify(body).includes("sk-lv-r07"), "Key 不回显");
    });
  });

  test(`LV-R07 上游 ${code}：Anthropic 端点回 502 + Anthropic 错误形状`, async () => {
    for (const stream of [false, true]) await withGateway(code, async ({ gwOrigin, gw }) => {
      {
        const r = await messages(gwOrigin, gw, "a", stream);
        const text = await r.text();
        assert.equal(r.status, 502, text.slice(0, 300));
        const body = JSON.parse(text);
        assert.equal(body.type, "error", text.slice(0, 300));
        assert.equal(body.error?.type, "api_error");
        assert.equal(body.error?.upstream_status, code);
        assert.equal(typeof body.error?.message, "string");
      }
    });
  });
}

test("LV-R07 主端口的 /v1/* 同样：上游 401 → 502（OpenAI 形状 / Anthropic 形状）", async () => {
  await withGateway(401, async ({ mainOrigin, dev }) => {
    const r = await chat(mainOrigin, dev, "m");
    const body = await r.json() as any;
    assert.equal(r.status, 502, JSON.stringify(body).slice(0, 300));
    assert.equal(body.error?.upstream_status, 401);
    const a = await fetch(`${mainOrigin}/v1/messages`, {
      method: "POST", headers: { authorization: `Bearer ${dev}`, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "a", max_tokens: 20, messages: [{ role: "user", content: "hi" }] }),
    });
    const ab = await a.json() as any;
    assert.equal(a.status, 502, JSON.stringify(ab).slice(0, 300));
    assert.equal(ab.type, "error");
    assert.equal(ab.error?.upstream_status, 401);
  });
});

test("LV-R07 网关令牌本身错误仍是 401（客户端据此判断令牌失效）", async () => {
  await withGateway(401, async ({ gwOrigin }) => {
    const r = await chat(gwOrigin, "wrong-token", "m");
    assert.equal(r.status, 401);
  });
});
