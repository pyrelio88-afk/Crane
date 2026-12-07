/**
 * RB3 / BL-16：号池渠道与 Bot 专用 Key 可设置上下文窗口（只增可选字段 contextWindow / botApiContextWindow），
 * 优先于按模型名猜测；压缩后仍超出配置窗口时不静默发出，回合以明确错误结束。全部本机合成上游。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fakeModel, tempHome } from "./helpers.ts";
import { ProviderVault } from "../src/vault.ts";
import { AccountPool } from "../src/accounts.ts";
import { smallestWindow } from "../src/context.ts";
import { Crane } from "../src/engine.ts";
import { validateBotRuntimeBinding } from "../src/bot-compute.ts";

process.env.RB3_BL16_KEY = "sk-rb3-bl16-synthetic-0001";

function vaultFixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "crane-rb3-bl16-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const vault = new ProviderVault(home);
  let secrets: Record<string, string> = {};
  t.mock.method(vault as any, "secrets", () => ({ ...secrets }));
  t.mock.method(vault as any, "writeSecrets", (v: Record<string, string>) => { secrets = { ...v }; });
  return vault;
}

test("BL-16: a pool channel stores an optional contextWindow, validates it, and the role's pool prefers it over the name guess", (t) => {
  const vault = vaultFixture(t);
  assert.throws(() => vault.add({ name: "bad", baseUrl: "https://x.example.test/v1", key: "k", contextWindow: 12.5 } as any), /contextWindow/);
  assert.throws(() => vault.add({ name: "bad", baseUrl: "https://x.example.test/v1", key: "k", contextWindow: 10 } as any), /contextWindow/);
  const p = vault.add({ name: "glm", baseUrl: "https://glm.example.test/v4", key: "sk-glm-aaaaaaaaaaaa", defaultModel: "glm-4.6", contextWindow: 200_000 } as any);
  assert.equal(vault.get(p.id)!.contextWindow, 200_000);
  assert.equal((vault.view(vault.get(p.id)!) as any).contextWindow, 200_000);
  const slots = vault.expand({ id: "a", use: p.id });
  assert.equal(slots[0].contextWindow, 200_000);
  const pool = new AccountPool(slots as any);
  assert.equal(smallestWindow({ id: "r", name: "R", persona: "", runtime: "agent", accounts: [] } as any, pool, "glm-4.6"), 200_000, "not the 128k guess for glm");
  // a role account that sets its own window keeps it
  assert.equal(vault.expand({ id: "a", use: p.id, contextWindow: 64_000 })[0].contextWindow, 64_000);
  // update: set, clear with null, reject invalid
  vault.update(p.id, { contextWindow: 300_000 } as any);
  assert.equal(vault.get(p.id)!.contextWindow, 300_000);
  assert.throws(() => vault.update(p.id, { contextWindow: -1 } as any), /contextWindow/);
  vault.update(p.id, { contextWindow: null } as any);
  assert.equal(vault.get(p.id)!.contextWindow, undefined);
  assert.equal(vault.expand({ id: "a", use: p.id })[0].contextWindow, undefined);
});

test("BL-16: a Bot API binding accepts an optional botApiContextWindow and rejects invalid values", () => {
  const ok = validateBotRuntimeBinding({ mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiContextWindow: 256_000 });
  assert.equal(ok.botApiContextWindow, 256_000);
  assert.equal(validateBotRuntimeBinding({ mode: "chat", credentialSource: "bot-api" }).botApiContextWindow, undefined);
  assert.throws(() => validateBotRuntimeBinding({ mode: "chat", credentialSource: "bot-api", botApiContextWindow: "big" }), /botApiContextWindow/);
});

test("BL-16: a request still larger than the configured window after compaction is not sent; the turn ends with a readable error", async () => {
  const model = await fakeModel([{ text: "should not be reached" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "You are R.", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "RB3_BL16_KEY", contextWindow: 2_000 }],
  }]);
  const crane = new Crane({ home, rolesDir });
  const events: any[] = [];
  const huge = "x".repeat(40_000); // ~11k tokens in one message: nothing to compact
  await assert.rejects(crane.send("r", "s", huge, { emit: (e) => events.push(e) }), /超过该模型的上下文窗口 2000/);
  assert.equal(model.requests.length, 0, "nothing is sent upstream");
  assert.equal(events.find((e) => e.type === "done")?.status, "error");
  assert.ok(events.some((e) => e.type === "error" && /超过该模型的上下文窗口/.test(e.text)));
  await model.close();
});

test("BL-16: over a window only guessed from the model name, the request is sent but the overflow is said out loud", async () => {
  const model = await fakeModel([{ text: "fine" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "You are R.", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "unknown-model-x", apiKeyEnv: "RB3_BL16_KEY" }],
  }]);
  const crane = new Crane({ home, rolesDir });
  const events: any[] = [];
  const out = await crane.send("r", "s", "y".repeat(140_000), { emit: (e) => events.push(e) }); // ~40k tokens > 32k guess
  assert.equal(out, "fine");
  assert.equal(model.requests.length, 1);
  assert.ok(events.some((e) => e.type === "status" && /按模型名估计的上下文窗口 32000/.test(e.text)), "an overflow notice instead of silence");
  await model.close();
});

test("BL-16: a Bot API key's botApiContextWindow reaches its pool: a request over it is not sent", async (t) => {
  const model = await fakeModel([{ text: "should not be reached" }]);
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  t.after(async () => { await crane.close(); await model.close(); });
  const bot = crane.bots.create({
    kind: "api", name: "Window Bot", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: model.url, botApiContextWindow: 2_000 },
    hasBotApiKey: true,
  } as any);
  crane.botRuntimeCredentials.setApiKey(bot.id, "bot-only-fixture-key");
  await assert.rejects(crane.runStandaloneBotTurn(bot.id, "z".repeat(40_000)), /上下文窗口 2000/);
  assert.equal(model.requests.length, 0);
});
