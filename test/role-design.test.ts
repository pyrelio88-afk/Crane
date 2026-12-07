import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenLint, contrastRatio, contrastOk } from "../src/roles/design.ts";

test("designer token lint: hard-coded colours and px sizes are listed; tokens and hairlines pass", () => {
  const css = [":root { --ink: #2a2723; }", ".a { color: var(--ink); border: 1px solid var(--line); }", ".b { color: #fff; }", ".c { padding: 12px; }", ".d { margin: 0px; }"].join("\n");
  assert.deepEqual(tokenLint(css, "x.css"), ["x.css:3 硬编码颜色：.b { color: #fff; }", "x.css:4 硬编码尺寸：.c { padding: 12px; }"]);
});

test("designer contrast: WCAG ratio and the 4.5 / 3 thresholds; Crane's ink on paper passes", () => {
  assert.equal(contrastRatio("#000", "#fff"), 21);
  assert.equal(contrastOk("#24221E", "#F7F3EA"), true);
  assert.equal(contrastOk("#B0A898", "#F7F3EA"), false);
  assert.equal(contrastOk("#8A806C", "#F7F3EA", true), true);
});
