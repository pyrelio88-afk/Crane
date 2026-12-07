// LV-C04（live-code 12-04）：审查器模型复核 maxTokens 1024，推理模型（glm-5.3-flash）思考就用完了，只能 fallback 却照样计费；
// 一次复核实测 20.3 秒，超过默认 20 秒超时。预算与默认超时应适配推理模型。不调上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReviewerSettings, runModelReview } from "../src/turn-review-model.ts";

test("LV-C04 复核请求给推理模型留足输出预算（≥ 8192）", async () => {
  let maxTokens = 0;
  const r = await runModelReview("x", async (req) => { maxTokens = req.maxTokens; return { text: '{"verdict":"unverified","reason":"r","claims":[]}' }; }, { modelReview: true, timeoutMs: 5_000 }, "k");
  assert.equal(r.status, "ok");
  assert.ok(maxTokens >= 8_192, `maxTokens=${maxTokens}`);
});

test("LV-C04 默认超时覆盖实测的 20.3 秒推理复核（≥ 60 秒）", () => {
  const home = mkdtempSync(join(tmpdir(), "lv-c04-"));
  try { assert.ok(readReviewerSettings(home).timeoutMs >= 60_000); } finally { rmSync(home, { recursive: true, force: true }); }
});

test("LV-C04 推理把预算用完、没有正文时：fallback 理由说清楚原因", async () => {
  const r = await runModelReview("x", async () => ({ text: "", stop: "max_tokens" } as any), { modelReview: true, timeoutMs: 5_000 }, "k");
  assert.equal(r.status, "fallback");
  assert.match(r.reason, /思考|输出预算|上限/, r.reason);
});
