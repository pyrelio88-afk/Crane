import { test } from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { readFileSync } from "node:fs";
import { stableTools, sortKeys, tidyText } from "../src/accounts.ts";
import { cacheRate, rankByCache } from "../src/usage.ts";
import { promptCacheKey, wantsCacheKey } from "../src/providers/openai.ts";

test("anthropic prompt cache: tools end, system and the newest user block carry an ephemeral breakpoint", () => {
  const body = AnthropicProvider.withCache({
    system: "你是码匠。",
    tools: [{ name: "read" }, { name: "write" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ],
  });
  assert.deepEqual(body.system, [{ type: "text", text: "你是码匠。", cache_control: { type: "ephemeral" } }]);
  assert.equal(body.tools[0].cache_control, undefined);
  assert.deepEqual(body.tools[1].cache_control, { type: "ephemeral" });
  assert.equal(body.messages[0].content[0].cache_control, undefined);
  assert.deepEqual(body.messages[2].content[0].cache_control, { type: "ephemeral" });
  const marks = JSON.stringify(body).match(/cache_control/g) ?? [];
  assert.ok(marks.length <= 4, "Anthropic allows at most four breakpoints");
});

test("anthropic prompt cache: no tools, no system, no messages is left alone", () => {
  assert.deepEqual(AnthropicProvider.withCache({ system: "", messages: [] }), { system: "", messages: [] });
});

test("openai prompt cache key: same prefix shares a key, another role does not; only sent where it is accepted", () => {
  const a = promptCacheKey("你是码匠。", [{ name: "read" }, { name: "write" }]);
  assert.equal(a, promptCacheKey("你是码匠。", [{ name: "read" }, { name: "write" }]));
  assert.notEqual(a, promptCacheKey("你是画师。", [{ name: "read" }, { name: "write" }]));
  assert.notEqual(a, promptCacheKey("你是码匠。", [{ name: "read" }]));
  assert.match(a, /^crane-[0-9a-f]{24}$/);
  assert.equal(wantsCacheKey("https://api.openai.com/v1"), true);
  assert.equal(wantsCacheKey("https://api.deepseek.com/v1"), false);
  assert.equal(wantsCacheKey("https://api.deepseek.com/v1", { promptCacheKey: true }), true);
  assert.equal(wantsCacheKey("https://api.openai.com/v1", { promptCacheKey: false }), false);
});

test("usage: cache hit rate is cached input over all input, clamped, and zero with no input", () => {
  assert.equal(cacheRate(0, 0), 0);
  assert.equal(cacheRate(750, 1000), 0.75);
  assert.equal(cacheRate(2000, 1000), 1);
  assert.equal(cacheRate(1, 3), 0.333);
});

test("stable tool order: same tools in any order give the same list, duplicates dropped", () => {
  const a = stableTools([{ name: "write" }, { name: "mcp_x" }, { name: "read" }, { name: "read", description: "dup" } as any]);
  assert.deepEqual(a.map((x) => x.name), ["mcp_x", "read", "write"]);
  assert.deepEqual(JSON.stringify(stableTools([{ name: "read" }, { name: "write" }, { name: "mcp_x" }])), JSON.stringify(a));
  assert.deepEqual(stableTools(undefined), []);
});

test("anthropic prompt cache: a system prompt sent as blocks gets the breakpoint on its last block, once", () => {
  const b = AnthropicProvider.withCache({ system: [{ type: "text", text: "a" }, { type: "text", text: "b" }], messages: [] });
  assert.equal(b.system[0].cache_control, undefined);
  assert.deepEqual(b.system[1].cache_control, { type: "ephemeral" });
  const pre = [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }, { type: "text", text: "b" }];
  assert.deepEqual(AnthropicProvider.withCache({ system: pre, messages: [] }).system, pre);
});

test("stable tool schemas: key order inside parameters no longer changes the bytes", () => {
  const a = stableTools([{ name: "read", parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } }, required: ["path", "limit"] } } as any]);
  const b = stableTools([{ name: "read", parameters: { required: ["path", "limit"], properties: { limit: { type: "number" }, path: { type: "string" } }, type: "object" } } as any]);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.deepEqual((a[0] as any).parameters.required, ["path", "limit"]);
  assert.deepEqual(sortKeys([{ b: 1, a: 2 }]), [{ a: 2, b: 1 }]);
});

test("crane usage (CLI): the total line states the cache hit share", () => {
  assert.match(readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8"), /cached \$\{totals\.cacheRead\} \(\$\{Math\.round\(\(totals\.cacheRate \?\? 0\) \* 100\)\}% of input\)/);
});

test("docs: the token-saving page names every measure and how to check it", () => {
  const d = readFileSync(new URL("../docs/token-saving.md", import.meta.url), "utf8");
  for (const k of ["withCache", "promptCacheKey", "stableTools", "tidyText", "spillOutput", "promptTokens", "promptCache: false", "crane usage", "缓存命中", "缓存写入", "固定提示约"]) assert.ok(d.includes(k), k);
});

test("stable tool descriptions: CRLF and trailing spaces normalise, words untouched", () => {
  assert.equal(tidyText("\r\nRead a file.  \r\n  Indented stays\t\n\n"), "Read a file.\n  Indented stays");
  const [a] = stableTools([{ name: "r", description: "x \r\ny" }] as any);
  assert.equal((a as any).description, "x\ny");
});

test("usage summary: every row carries its own cacheRate from the server", () => {
  assert.match(readFileSync(new URL("../src/usage.ts", import.meta.url), "utf8"), /rows: \[\.\.\.rows\.values\(\)\]\.map\(\(r\) => \(\{ \.\.\.r, cacheRate: cacheRate\(r\.cacheRead, r\.input\) \}\)\)/);
});

test("docs: the feature comparison lists what is missing, not only what exists", () => {
  const d = readFileSync(new URL("../docs/feature-gaps.md", import.meta.url), "utf8");
  for (const k of ["权限模式", "worktree", "同一提示发给多个模型", "Issues", "token-saving.md"]) assert.ok(d.includes(k), k);
  assert.ok((d.match(/\| 无 \|/g) ?? []).length >= 2);
});

test("wiring: every pooled request goes through stableTools before a provider sees it", () => {
  const src = readFileSync(new URL("../src/accounts.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async complete(req: Omit<ModelRequest"), src.indexOf("const alias = hooks.model;"));
  assert.match(body, /req = \{ \.\.\.req, tools: stableTools\(req\.tools\) \};/);
});

test("rankByCache: models with a measured higher cache hit come first; thin samples go last", () => {
  const rows = [{ model: "minimax-m3.1-flash", input: 27170, cacheRead: 1280 }, { model: "deepseek-v4-flash", input: 34492, cacheRead: 25344 }, { model: "kimi-k2.6", input: 30130, cacheRead: 29440 }, { model: "new-model", input: 100, cacheRead: 100 }];
  assert.deepEqual(rankByCache(rows), ["kimi-k2.6", "deepseek-v4-flash", "minimax-m3.1-flash", "new-model"]);
});
