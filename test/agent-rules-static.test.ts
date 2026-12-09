// Hard rules that used to live only as prose in AGENTS.md / NEXT_AGENT_PROMPT*.md, checked on the syntax tree
// of every shipped source file (agent-text audit step 2). Each test names the sentence it replaces.
// test/agent-rules-static-fixtures.test.ts feeds each checker a violating snippet so a broken checker cannot pass silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { checkFailClosed, checkSecretLogging, checkUserAgent, shippedSources } from "./support/agent-rules.ts";

const ROOT = join(import.meta.dirname, "..");
const files = shippedSources(ROOT);

test("shipped sources are found (src, desktop, bin)", () => {
  assert.ok(files.some((f) => f.rel === "src/providers/sse.ts"));
  assert.ok(files.some((f) => f.rel === "desktop/tauri/src-tauri/src/crane-desktop.js"));
  assert.ok(files.some((f) => f.rel === "bin/crane.js"));
});

// was: 「不伪装 User-Agent」
test("User-Agent: every user-agent header is CRANE_USER_AGENT; no browser UA strings; no UA overrides", () => {
  assert.deepEqual(files.flatMap((f) => checkUserAgent(f.rel, f.text)), []);
});

// was: 「代理隔离」「代理挂了…不直连」（NEXT_AGENT_PROMPT_0.10.1 §2.8，src/net/proxied-fetch.ts fail-closed）
test("proxy fail-closed: no code path falls back to a direct fetch after a proxied request fails", () => {
  assert.deepEqual(files.flatMap((f) => checkFailClosed(f.rel, f.text)), []);
});

// was: 「账号数据是敏感信息，不得写入日志」
test("logging: console / stdout / stderr calls never take a secret-named value", () => {
  assert.deepEqual(files.flatMap((f) => checkSecretLogging(f.rel, f.text)), []);
});
