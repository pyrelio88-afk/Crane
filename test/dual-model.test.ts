import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { normalizeRole } from "../src/role.ts";
import { SUMMARY_SYSTEM } from "../src/context.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.DM_KEY = "sk-dm";
const isSummary = (r: any) => r.body.messages[0]?.content === SUMMARY_SYSTEM;
const role = (accounts: any[], over: any = {}) => ({
  id: "r", name: "R", persona: "p", runtime: "agent", tools: ["read_file"], model: "strong", fastModel: "fast", accounts, ...over,
});

test("compaction summaries use the fast model; the conversation keeps the strong model", async () => {
  const big = "Z".repeat(6000);
  const model = await fakeModel([{ text: big }, { text: big }, { text: "FAST-SUMMARY" }, { text: "strong answer" }]);
  const { home, rolesDir } = tempHome([role([{ id: "a", provider: "openai", baseUrl: model.url, apiKeyEnv: "DM_KEY", models: { strong: "S-model", fast: "F-model" }, contextWindow: 4_000 }])]);
  const crane = new Crane({ home, rolesDir });
  assert.deepEqual(crane.agent("r").info().models, { main: "strong", fast: "fast", helper: "fast" });
  await crane.send("r", "s", "one");
  await crane.send("r", "s", "two");
  await crane.send("r", "s", "three");
  const models = model.requests.map((r) => `${isSummary(r) ? "summary" : "turn"}:${r.body.model}`);
  assert.deepEqual(models, ["turn:S-model", "turn:S-model", "summary:F-model", "turn:S-model"]);
  assert.equal(crane.session("r", "s").lastCompaction()!.model, "F-model");
  await model.close();
});

test("if the fast model is unavailable the summary falls back to the main model (an upgrade, never a downgrade)", async () => {
  const fast = await fakeModel([{ status: 500 }]);
  const strong = await fakeModel([{ text: "a" }, { text: "b" }, { text: "MAIN-SUMMARY" }]);
  const { home, rolesDir } = tempHome([role([
    { id: "S", provider: "openai", baseUrl: strong.url, apiKeyEnv: "DM_KEY", models: { strong: "S-model" } },
    { id: "F", provider: "openai", baseUrl: fast.url, apiKeyEnv: "DM_KEY", models: { fast: "F-model" } },
  ])]);
  const crane = new Crane({ home, rolesDir });
  await crane.send("r", "s", "one");
  await crane.send("r", "s", "two");
  const statuses: string[] = [];
  crane.session("r", "s").subscribe((e: any) => { if (e.type === "status") statuses.push(e.text); }, Infinity);
  assert.equal((await crane.compact("r", "s")).compacted, true);
  assert.equal(fast.requests.length, 1, "fast model was tried first");
  assert.ok(isSummary(strong.requests.at(-1)));
  assert.equal(crane.session("r", "s").lastCompaction()!.model, "S-model");
  assert.ok(statuses.some((t) => /fast model unavailable/.test(t)));
  assert.equal(crane.agent("r").helperModel(), "fast", "a resting (cooling) fast account is retried later");
  crane.agent("r").pool.slots[1].st.disabled = { reason: "test", at: Date.now() };
  assert.equal(crane.agent("r").helperModel(), "strong", "with no usable fast account, background work uses the main model");
  await fast.close(); await strong.close();
});

test("no silent downgrade: when the strong model's accounts fail, the turn fails instead of using the fast model", async () => {
  const strong = await fakeModel([{ status: 401, body: JSON.stringify({ error: { message: "invalid api key" } }) }]);
  const fast = await fakeModel([{ text: "should never answer the main turn" }]);
  const { home, rolesDir } = tempHome([role([
    { id: "S", provider: "openai", baseUrl: strong.url, apiKeyEnv: "DM_KEY", models: { strong: "S-model" } },
    { id: "F", provider: "openai", baseUrl: fast.url, apiKeyEnv: "DM_KEY", models: { fast: "F-model" } },
  ])]);
  const crane = new Crane({ home, rolesDir });
  await assert.rejects(crane.send("r", "s", "hello"), /strong|invalid api key|all accounts|no usable/);
  assert.equal(fast.requests.length, 0);
  await strong.close(); await fast.close();
});

test("memory upkeep: tidy uses the fast model, archives the old MEMORY.md, refuses an empty rewrite", async () => {
  const model = await fakeModel([
    { text: "Here you go:\n- 2026-11-10 user prefers pnpm\n- 2026-11-12 deploys go through staging first" },
    { text: "sorry, I cannot" },
  ]);
  const { home, rolesDir } = tempHome([role([{ id: "a", provider: "openai", baseUrl: model.url, apiKeyEnv: "DM_KEY", models: { strong: "S-model", fast: "F-model" } }])]);
  const crane = new Crane({ home, rolesDir });
  const mem = crane.agent("r").memory;
  const original = "- 2026-11-01 user prefers npm\n- 2026-11-10 user prefers pnpm\n- 2026-11-10 user prefers pnpm\n- 2026-11-12 deploys go through staging first\n";
  writeFileSync(mem.notesPath, original);
  const r = await crane.tidyMemory("r");
  assert.equal(r.changed, true);
  assert.equal(r.before, 4); assert.equal(r.after, 2);
  assert.equal(model.requests[0].body.model, "F-model");
  assert.equal(readFileSync(mem.notesPath, "utf8"), "- 2026-11-10 user prefers pnpm\n- 2026-11-12 deploys go through staging first\n");
  assert.ok(existsSync(r.archived!) && readFileSync(r.archived!, "utf8") === original, "old facts archived, not deleted");
  await assert.rejects(crane.tidyMemory("r"), /no memory lines/);
  assert.match(readFileSync(mem.notesPath, "utf8"), /staging/, "unchanged after a bad rewrite");
  await model.close();
});

test("fastModel must be served by some account", () => {
  const { home } = tempHome([]);
  assert.throws(() => normalizeRole(role([{ id: "a", provider: "openai", models: { strong: "S" } }]), home, home), /fastModel "fast"/);
});
