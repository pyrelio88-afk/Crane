import { test } from "node:test";
import assert from "node:assert/strict";
import { PRESETS, applyPreset } from "../src/providers/presets.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { ProviderVault } from "../src/vault.ts";
import { fakeModel, tempHome } from "./helpers.ts";

test("subscription API-key presets use only vendor-documented endpoints and separate credentials", () => {
  const expected: Record<string, [string, string, string]> = {
    "kimi-code-cn": ["openai", "https://api.kimi.com/coding/v1", "KIMI_CODE_API_KEY"],
    "kimi-code-intl": ["openai", "https://api.kimi.ai/coding/v1", "KIMI_CODE_API_KEY"],
    "kimi-code-anthropic-cn": ["anthropic", "https://api.kimi.com/coding/v1", "KIMI_CODE_API_KEY"],
    "kimi-code-anthropic-intl": ["anthropic", "https://api.kimi.ai/coding/v1", "KIMI_CODE_API_KEY"],
    "minimax-m-plan": ["openai", "https://api.minimax.io/v1", "MINIMAX_M_PLAN_API_KEY"],
    "minimax-m-plan-anthropic": ["anthropic", "https://api.minimax.io/anthropic/v1", "MINIMAX_M_PLAN_API_KEY"],
    "mimo-token-plan-cn": ["openai", "https://token-plan-cn.xiaomimimo.com/v1", "MIMO_TOKEN_PLAN_API_KEY"],
    "mimo-token-plan-sgp": ["openai", "https://token-plan-sgp.xiaomimimo.com/v1", "MIMO_TOKEN_PLAN_API_KEY"],
    "mimo-token-plan-ams": ["openai", "https://token-plan-ams.xiaomimimo.com/v1", "MIMO_TOKEN_PLAN_API_KEY"],
    "mimo-token-plan-anthropic-cn": ["anthropic", "https://token-plan-cn.xiaomimimo.com/anthropic/v1", "MIMO_TOKEN_PLAN_API_KEY"],
    "mimo-token-plan-anthropic-sgp": ["anthropic", "https://token-plan-sgp.xiaomimimo.com/anthropic/v1", "MIMO_TOKEN_PLAN_API_KEY"],
    "mimo-token-plan-anthropic-ams": ["anthropic", "https://token-plan-ams.xiaomimimo.com/anthropic/v1", "MIMO_TOKEN_PLAN_API_KEY"],
  };
  for (const [id, [protocol, baseUrl, apiKeyEnv]] of Object.entries(expected)) {
    assert.ok(PRESETS[id], `preset ${id} exists`);
    const account = applyPreset({ id: "test", preset: id, model: "vendor-model" });
    assert.equal(account.provider, protocol, `${id} protocol`);
    assert.equal(account.baseUrl, baseUrl, `${id} base URL`);
    assert.equal(account.apiKeyEnv, apiKeyEnv, `${id} credential lane`);
    assert.equal(account.apiKeyAuth, PRESETS[id].apiKeyAuth, `${id} uses the vendor's documented auth scheme`);
    assert.ok(PRESETS[id].docs.startsWith("https://"), `${id} points to vendor docs`);
  }
  assert.equal(PRESETS["kimi-cn"].baseUrl, "https://api.moonshot.cn/v1", "Kimi Platform pay-as-you-go remains distinct from Kimi Code membership");
  for (const id of ["kimi-code-cn", "kimi-code-intl", "kimi-code-anthropic-cn", "kimi-code-anthropic-intl"])
    assert.equal(PRESETS[id].headers?.["User-Agent"], "Crane/0.10.1", "identify Crane truthfully for Kimi Code integrations");
});

test("subscription presets flow through the vault key pool into role accounts", () => {
  const { home } = tempHome([]);
  const vault = new ProviderVault(home);
  const p = vault.add({ preset: "kimi-code-cn", baseUrl: "https://api.kimi.com/coding/v1", key: "kimi-code-test-key" });
  const roleAccount = vault.expand({ id: "kimi", use: p.id, model: "k3.1-pro" })[0];
  assert.equal(roleAccount.apiKey, "kimi-code-test-key");
  assert.equal(roleAccount.baseUrl, "https://api.kimi.com/coding/v1");
  assert.equal(roleAccount.headers["User-Agent"], "Crane/0.10.1");
  const minimax = vault.add({ preset: "minimax-m-plan-anthropic", key: "minimax-plan-test-key" });
  assert.equal(vault.expand({ id: "minimax", use: minimax.id, model: "MiniMax-M3.1-Flash" })[0].apiKeyAuth, "bearer");
});

test("MiniMax M Plan model probing uses its documented Bearer key scheme", async () => {
  const { home } = tempHome([]);
  const vault = new ProviderVault(home);
  const p = vault.add({ preset: "minimax-m-plan-anthropic", key: "minimax-plan-test-key" });
  const result = await vault.test(p.id, undefined, async (input, init) => {
    assert.equal(String(input), "https://api.minimax.io/anthropic/v1/models");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer minimax-plan-test-key");
    assert.equal(new Headers(init?.headers).get("x-api-key"), null);
    return new Response(JSON.stringify({ data: [{ id: "MiniMax-M3.1-Flash" }] }), { status: 200 });
  });
  assert.deepEqual(result.models, ["MiniMax-M3.1-Flash"]);
  assert.equal(result.ok, true);
});

test("Kimi Code and MiniMax M Plan subscription presets call standard compatible APIs with their own headers", async (t) => {
  const server = await fakeModel([{ text: "kimi response", json: true }, { text: "minimax response", json: true }]);
  t.after(() => server.close());

  const kimi = applyPreset({ id: "kimi", preset: "kimi-code-cn", model: "k3.1-pro" });
  const kimiReply = await new OpenAIProvider(server.url, "kimi-code-test-key", kimi).complete({
    model: "k3.1-pro", system: "", messages: [{ role: "user", content: "hello" }], tools: [],
  } as any);
  assert.equal(kimiReply.text, "kimi response");
  assert.equal(server.requests[0].headers["user-agent"], "Crane/0.10.1");
  assert.equal(server.requests[0].headers.authorization, "Bearer kimi-code-test-key");

  const minimax = applyPreset({ id: "minimax", preset: "minimax-m-plan-anthropic", model: "MiniMax-M3.1-Flash" });
  const minimaxReply = await new AnthropicProvider(server.url, "minimax-plan-test-key", minimax).complete({
    model: "MiniMax-M3.1-Flash", system: "", messages: [{ role: "user", content: "hello" }], tools: [],
  } as any);
  assert.equal(minimaxReply.text, "minimax response");
  assert.equal(server.requests[1].path, "/v1/messages");
  assert.equal(server.requests[1].headers.authorization, "Bearer minimax-plan-test-key");
  assert.equal(server.requests[1].headers["x-api-key"], undefined);
});
