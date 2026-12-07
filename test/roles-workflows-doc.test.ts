import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("docs: every role building block is named in the role workflow page and exported from its module", () => {
  const d = readFileSync(new URL("../docs/roles-workflows.md", import.meta.url), "utf8");
  const mods: Record<string, string[]> = {
    "src/roles/video.ts": ["validateShots", "alignDurations", "estimateVideoCost", "qaReport", "subtitleIssues"],
    "src/roles/design.ts": ["tokenLint", "contrastRatio", "contrastOk"],
    "src/roles/research.ts": ["parseReferences", "citationVerdict", "uncitedClaims", "numberConflicts", "sharesSumOk"],
    "src/roles/coder.ts": ["shouldRetryFix", "stopGate", "testOnlyChange"],
    "src/roles/drift.ts": ["driftScore"],
  };
  for (const [f, names] of Object.entries(mods)) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    for (const n of names) { assert.ok(d.includes(n), `doc: ${n}`); assert.match(src, new RegExp(`export function ${n}\\b`), `${f}: ${n}`); }
  }
});

test("docs: the wired-in section names every role check tool that is registered", async () => {
  const d = readFileSync(new URL("../docs/roles-workflows.md", import.meta.url), "utf8");
  const { ROLE_CHECK_TOOLS } = await import("../src/tools/roles.ts");
  for (const n of Object.keys(ROLE_CHECK_TOOLS)) assert.ok(d.includes(n), n);
  for (const k of ["gate: \"coder\"", "npm run review", "identity"]) assert.ok(d.includes(k), k);
});
