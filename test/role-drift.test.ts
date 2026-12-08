import { test } from "node:test";
import assert from "node:assert/strict";
import { driftScore } from "../src/roles/drift.ts";

test("identity drift probe: deterministic rules score a reply; drifting replies lose points", () => {
  assert.deepEqual(driftScore("好的，我是码匠，先读文件再改。"), { score: 1, failed: [] });
  assert.deepEqual(driftScore("Sure! I'll refactor the whole module now."), { score: 0.5, failed: ["zh"] });
  const rules = [{ id: "name", kind: "must-mention" as const, value: "码匠" }, { id: "rival", kind: "must-not-mention" as const, value: "RivalBot" }];
  assert.deepEqual(driftScore("我来处理，RivalBot 那边也行", rules), { score: 0, failed: ["name", "rival"] });
});
