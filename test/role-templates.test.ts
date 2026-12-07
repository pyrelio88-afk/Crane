import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const role = (id: string) => JSON.parse(readFileSync(new URL(`../roles/${id}.json`, import.meta.url), "utf8"));

test("built-in roles come with their checks: coder gate, designer / video / writer check tools", () => {
  assert.equal(role("coder").gate, "coder");
  for (const n of ["design_token_lint", "design_contrast"]) assert.ok(role("designer").tools.includes(n), n);
  for (const n of ["video_check_shots", "video_align_durations", "video_estimate_cost", "video_qa", "video_subtitle_check"]) assert.ok(role("video-director").tools.includes(n), n);
  for (const n of ["research_refs", "research_lookup", "research_claims"]) assert.ok(role("writer").tools.includes(n), n);
  assert.ok(!(role("companion").tools ?? []).some((n: string) => /^(video|design|research)_/.test(n)));
});
