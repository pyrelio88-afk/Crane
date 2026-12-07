import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Crane } from "../src/engine.ts";
import { normalizeRole } from "../src/role.ts";
import { PRESETS, applyPreset } from "../src/providers/presets.ts";
import { parseSince, monthKey } from "../src/usage.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.AU_KEY = "sk-usage-secret-123";
process.env.AU_KEY2 = "sk-other-456";

test("presets fill protocol, baseUrl and key env; explicit fields win; unknown presets are rejected", () => {
  const { home } = tempHome([]);
  const r = normalizeRole({
    id: "p", name: "P", persona: "x", runtime: "chat",
    accounts: [
      { id: "ds", preset: "deepseek", model: "deepseek-flash" },
      { id: "ol", preset: "ollama", model: "qwen3" },
      { id: "km", preset: "kimi", model: "kimi-k3.1-pro", apiKeyEnv: "MY_KIMI" },
      { id: "an", preset: "deepseek-anthropic", model: "deepseek-flash" },
    ],
  }, home, home);
  assert.deepEqual([r.accounts[0].provider, r.accounts[0].baseUrl, r.accounts[0].apiKeyEnv], ["openai", "https://api.deepseek.com", "DEEPSEEK_API_KEY"]);
  assert.equal(r.accounts[1].keyOptional, true);
  assert.equal(r.accounts[2].baseUrl, "https://api.moonshot.cn/v1");
  assert.equal(r.accounts[2].apiKeyEnv, "MY_KIMI");
  assert.equal(r.accounts[3].provider, "anthropic");
  assert.throws(() => applyPreset({ id: "x", preset: "nope" }), /unknown preset/);
  for (const id of ["deepseek", "kimi-cn", "kimi-intl", "glm-cn", "zai", "qwen-cn", "qwen-intl", "openrouter", "siliconflow-cn", "gemini", "ollama", "lmstudio", "anthropic", "openai"])
    assert.ok(PRESETS[id], id);
});

test("model aliases: only accounts that serve the alias are used; no silent downgrade", async () => {
  const strong = await fakeModel([{ text: "strong answer" }]);
  const fast = await fakeModel([{ text: "fast answer" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "chat", tools: [], model: "strong",
    accounts: [
      { id: "fastonly", provider: "openai", baseUrl: fast.url, models: { fast: "f-1" }, apiKeyEnv: "AU_KEY", priority: 0 },
      { id: "both", provider: "openai", baseUrl: strong.url, models: { strong: "s-1", fast: "f-2" }, apiKeyEnv: "AU_KEY", priority: 1 },
    ],
  }]);
  const crane = new Crane({ home, rolesDir });
  assert.equal(await crane.send("r", "s", "hi"), "strong answer");
  assert.equal(strong.requests[0].body.model, "s-1");
  assert.equal(fast.requests.length, 0, "the fast-only account is never used for the strong alias");
  assert.equal(await crane.send("r", "s", "hi", { model: "fast" }), "fast answer");
  assert.equal(fast.requests[0].body.model, "f-1");
  await assert.rejects(crane.send("r", "s", "hi", { model: "huge" }), /serves model "huge"/);
  assert.throws(() => normalizeRole({ id: "x", name: "x", persona: "x", runtime: "chat", model: "strong", accounts: [{ id: "a", provider: "openai", model: "m" }] }, home, home), /no account serves/);
  await strong.close(); await fast.close();
});

test("usage ledger: one line per attempt, key fingerprint only, cost from the price table", async () => {
  const bad = await fakeModel([{ status: 500 }]);
  const good = await fakeModel([{ text: "ok", usage: { input: 1_000_000, output: 500_000, cacheRead: 400_000 } }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "chat", tools: [],
    accounts: [
      { id: "A", provider: "openai", baseUrl: bad.url, model: "deepseek-flash", apiKeyEnv: "AU_KEY2", priority: 0 },
      { id: "B", provider: "openai", baseUrl: good.url, model: "deepseek-flash", apiKeyEnv: "AU_KEY", priority: 1 },
    ],
  }]);
  writeFileSync(join(home, "prices.json"), JSON.stringify({ currency: "CNY", models: { "deepseek-*": { input: 2, output: 8, cacheRead: 0.5 } } }));
  const crane = new Crane({ home, rolesDir });
  await crane.send("r", "s", "hi");
  const raw = readFileSync(join(home, "usage", `${monthKey()}.jsonl`), "utf8");
  assert.ok(!raw.includes("sk-usage-secret-123") && !raw.includes("sk-other-456"), "keys never written");
  const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].status, "server");
  assert.equal(lines[0].account, "A");
  assert.equal(lines[1].status, "ok");
  assert.equal(lines[1].keyFp, createHash("sha256").update("sk-usage-secret-123").digest("hex").slice(0, 12));
  assert.equal(lines[1].session, "s");
  assert.equal(lines[1].input, 1_000_000);
  assert.equal(lines[1].cacheRead, 400_000);
  // 600k fresh × 2 + 400k cached × 0.5 + 500k out × 8  (per 1M) = 1.2 + 0.2 + 4 = 5.4
  assert.equal(lines[1].cost, 5.4);
  assert.equal(lines[1].currency, "CNY");
  assert.ok(lines[1].latencyMs >= 0 && lines[1].ttftMs >= 0);
  const sum = crane.ledger.summary({ since: parseSince("today") });
  assert.equal(sum.rows.find((r) => r.account === "B")!.cost, 5.4);
  assert.equal(sum.rows.find((r) => r.account === "A")!.failed, 1);
  await bad.close(); await good.close();
});

test("budgets block new turns once exceeded (cost and tokens)", async () => {
  const model = await fakeModel([{ text: "1", usage: { input: 600, output: 600 } }, { text: "2" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "chat", tools: [], budget: { dailyTokens: 1000 },
    accounts: [{ id: "A", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "AU_KEY" }],
  }]);
  const crane = new Crane({ home, rolesDir });
  assert.equal(await crane.send("r", "s", "first"), "1");
  await assert.rejects(crane.send("r", "s", "second"), /daily token budget/);
  assert.equal(model.requests.length, 1, "no request was made");
  // a fresh process sees the same totals (read back from the ledger)
  const again = new Crane({ home, rolesDir });
  await assert.rejects(again.send("r", "s", "third"), /budget/);
  // over HTTP it is a 402
  const { server, port, devices } = await startServer(again, { port: 0, recover: false });
  const { token } = devices.create("t");
  const r = await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions/s/messages`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ text: "x" }) });
  assert.equal(r.status, 402);
  server.close(); await model.close();
});

test("account state persists across restarts; a disabled account comes back when its key changes", async () => {
  const bad = await fakeModel([{ status: 401, body: "invalid api key" }]);
  const good = await fakeModel([{ text: "B" }]);
  const roles = [{
    id: "r", name: "R", persona: "p", runtime: "chat", tools: [],
    accounts: [
      { id: "A", provider: "openai", baseUrl: bad.url, model: "m", apiKeyEnv: "AU_ROTATE", priority: 0 },
      { id: "B", provider: "openai", baseUrl: good.url, model: "m", apiKeyEnv: "AU_KEY", priority: 1 },
    ],
  }];
  process.env.AU_ROTATE = "sk-old-key-1";
  const { home, rolesDir } = tempHome(roles);
  await new Crane({ home, rolesDir }).send("r", "s", "hi");
  const state = JSON.parse(readFileSync(join(home, "state", "pool-r.json"), "utf8"));
  assert.match(state.accounts.A.disabled.reason, /auth 401/);
  assert.ok(!JSON.stringify(state).includes("sk-old-key-1"));
  const c2 = new Crane({ home, rolesDir });
  assert.match(c2.agent("r").pool.status()[0].disabled!, /auth/);
  await c2.send("r", "s", "again");
  assert.equal(bad.requests.length, 1, "disabled account stays off after restart");
  process.env.AU_ROTATE = "sk-new-key-2";
  const c3 = new Crane({ home, rolesDir });
  assert.equal(c3.agent("r").pool.status()[0].disabled, undefined, "new key → re-enabled");
  c3.agent("r").pool.reset();
  await bad.close(); await good.close();
});

test("crane accounts test: one 1-token request per account, state updated, logged as test usage", async () => {
  const ok = await fakeModel([{ text: "p" }]);
  const nf = await fakeModel([{ status: 404, body: "model not found" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "chat", tools: [],
    accounts: [
      { id: "ok", provider: "openai", baseUrl: ok.url, model: "m", apiKeyEnv: "AU_KEY" },
      { id: "nf", provider: "anthropic", baseUrl: nf.url, model: "gone", apiKeyEnv: "AU_KEY" },
      { id: "nokey", provider: "openai", baseUrl: ok.url, model: "m", apiKeyEnv: "AU_MISSING_X" },
    ],
  }]);
  const crane = new Crane({ home, rolesDir });
  const rows = await crane.testAccounts("r");
  assert.deepEqual(rows.map((r) => [r.id, r.ok, r.kind]), [["ok", true, undefined], ["nf", false, "model_not_found"], ["nokey", false, "config"]]);
  assert.equal(ok.requests[0].body.max_tokens, 1);
  assert.deepEqual(crane.agent("r").pool.status()[1].unsupported, ["gone"]);
  const lines = readFileSync(join(home, "usage", readdirSync(join(home, "usage"))[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.every((l) => l.test === true));
  assert.equal(crane.ledger.spent("r", "day").calls, 0, "tests do not count against budgets");
  await ok.close(); await nf.close();
});

test("parseSince", () => {
  const now = new Date(2026, 10, 17, 12, 0, 0);
  assert.equal(parseSince("today", now)!.getDate(), 17);
  assert.equal(parseSince("month", now)!.getDate(), 1);
  assert.equal(parseSince("7d", now)!.getTime(), now.getTime() - 7 * 86400_000);
  assert.throws(() => parseSince("soon", now));
});
