import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractConstraints, droppedConstraints, SUMMARY_SYSTEM } from "../src/context.ts";

test("constraints: must / must-not / only / limits are kept word for word, others are not", () => {
  const c = extractConstraints("帮我重构登录页。不要推送到 GitHub。颜色只用 theme.css 的 token！朱砂不超过 25 处。顺便看看性能。\nYou must keep tests green. Thanks.");
  assert.deepEqual(c, ["不要推送到 GitHub。", "颜色只用 theme.css 的 token！", "朱砂不超过 25 处。", "You must keep tests green."]);
  assert.deepEqual(extractConstraints(""), []);
  assert.equal(extractConstraints(Array.from({ length: 40 }, (_, i) => `必须做第${i}项。`).join("")).length, 20);
});

test("constraints ride on the compaction event and are re-injected verbatim after the summary", () => {
  const src = readFileSync(new URL("../src/context.ts", import.meta.url), "utf8");
  assert.match(src, /\.\.\.\(constraints\.length \? \{ constraints, droppedInSummary: droppedConstraints\(summary, constraints\)\.length \} : \{\}\)/);
  assert.match(src, /compaction\.constraints\?\.length \? "\[约束清单 — 用户原话，逐字保留/);
});

test("droppedConstraints: counts constraints whose key words the summary lost", () => {
  const cs = ["不要推送到 GitHub。", "朱砂不超过 25 处。", "You must keep tests green."];
  assert.deepEqual(droppedConstraints("已完成重构；未推送 GitHub；tests green。", cs), ["朱砂不超过 25 处。"]);
  assert.deepEqual(droppedConstraints("", []), []);
});

test("the compaction prompt asks for the four handoff sections", () => {
  for (const h of ["## 进度与关键决策", "## 约束与偏好", "## 未完成与下一步", "## 关键数据"]) assert.ok(SUMMARY_SYSTEM.includes(h), h);
});
