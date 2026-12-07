import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("finish gate is wired into the agent loop for gate: \"coder\" roles", () => {
  const src = readFileSync(new URL("../src/runtimes/agent.ts", import.meta.url), "utf8");
  assert.match(src, /if \(role\.gate === "coder"\) \{\n\s+const problems = stopGate\(checkRuns\);/);
  // LV-C02: the gate's message continues the same turn (continued: true), it is not a new user turn
  assert.match(src, /emit\(\{ type: "user", text, continued: true \}\);\n\s+continue;/);
  assert.match(src, /if \(call\.name === "bash"\) \{\n\s+const cmd = /);
  assert.match(src, /npm run \(review\|check\|ci\)/);
  assert.match(src, /const parts = segmentExits\(output\);/);
  assert.match(readFileSync(new URL("../src/types.ts", import.meta.url), "utf8"), /gate\?: "coder"(?:\s*\|\s*"writer")?;/);
});

test("identity drift probe runs on each final answer and records a status when a rule fails", () => {
  const src = readFileSync(new URL("../src/runtimes/agent.ts", import.meta.url), "utf8");
  assert.match(src, /const drift = driftScore\(reply\.text, Array\.isArray\(role\.identity\) && role\.identity\.length \? role\.identity : undefined\);\n\s+if \(reply\.text\.trim\(\) && drift\.score < 1\) emit\(\{ type: "status", text: `identity drift/);
});

test("finish gate asks once when the turn went green by changing only tests", () => {
  const src = readFileSync(new URL("../src/runtimes/agent.ts", import.meta.url), "utf8");
  assert.match(src, /if \(!problems\.length && !testOnlyWarned && testOnlyChange\(\[\.\.\.changedFiles\]\)\) \{/);
  assert.match(src, /if \(\(call\.name === "write_file" \|\| call\.name === "edit_file"\) && ok\)/);
});

test("finish gate: any successful edit clears earlier check results, so checks must pass after the last change", () => {
  const src = readFileSync(new URL("../src/runtimes/agent.ts", import.meta.url), "utf8");
  assert.match(src, /changedFiles\.add\(pth\); checkRuns\.length = 0; \}/);
});

test("finish gate records a status naming the checks that passed after the last change", () => {
  const src = readFileSync(new URL("../src/runtimes/agent.ts", import.meta.url), "utf8");
  assert.match(src, /if \(!problems\.length && checkRuns\.length\) emit\(\{ type: "status", text: `finish gate met: /);
});

test("role info() carries the gate", () => {
  assert.match(readFileSync(new URL("../src/engine.ts", import.meta.url), "utf8"), /gate: this\.role\.gate \?\? null,/);
});
