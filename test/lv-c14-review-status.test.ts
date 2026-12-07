// LV-C14（live-code 12-04）：规则判「已核验」，但回合 cancelled 且最后一次测试失败，徽标仍是绿的「已核验」。
// 没有正常结束、或最后测试失败的回合不应显示绿标（模型复核也不能把它抬成已核验）。纯函数，不调上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewTurn } from "../src/turn-review.ts";
import { mergedVerdict } from "../src/turn-review-model.ts";

let id = 0;
const ev = (e: Record<string, unknown>) => ({ id: ++id, ts: Date.now(), turn: 1, ...e }) as any;
function turn(status: string, testOutput: string, reply = "已修改 src/a.js。") {
  id = 0;
  return [
    ev({ type: "user", text: "改 a.js" }),
    ev({ type: "tool_call", call: { id: "w", name: "edit_file", args: { path: "src/a.js" } } }),
    ev({ type: "tool_result", callId: "w", name: "edit_file", ok: true, output: "edited" }),
    ev({ type: "tool_call", call: { id: "b", name: "bash", args: { command: "npm test" } } }),
    ev({ type: "tool_result", callId: "b", name: "bash", ok: true, output: testOutput }),
    ev({ type: "assistant", text: reply }),
    ev({ type: "done", text: reply, status }),
  ];
}

test("LV-C14 cancelled 回合不显示「已核验」", () => {
  const r = reviewTurn(turn("cancelled", "exit 0\n--- stdout\n# pass 3\n# fail 0\n"))!;
  assert.notEqual(r.verdict, "verified", JSON.stringify(r));
  assert.ok(r.notes.some((n) => /cancelled/.test(n)), JSON.stringify(r.notes));
});

test("LV-C14 最后一次测试失败的回合不显示「已核验」（即使回复没提测试）", () => {
  const r = reviewTurn(turn("done", "exit 1\n--- stdout\n1 failing\n"))!;
  assert.notEqual(r.verdict, "verified", JSON.stringify(r));
});

test("LV-C14 cancelled + 测试失败（现场组合）", () => {
  const r = reviewTurn(turn("cancelled", "exit 1\n--- stdout\n# fail 1\n"))!;
  assert.notEqual(r.verdict, "verified", JSON.stringify(r));
});

test("LV-C14 模型复核不能把未正常结束 / 测试失败的回合抬成已核验", () => {
  const model = { status: "ok" as const, verdict: "verified" as const, reason: "x", at: 0, modelKey: "k" };
  const cancelled = reviewTurn(turn("cancelled", "exit 0\n"))!;
  assert.notEqual(mergedVerdict(cancelled.verdict, model, cancelled.evidence), "verified");
  const failed = reviewTurn(turn("done", "exit 1\n--- stdout\n1 failing\n"))!;
  assert.notEqual(mergedVerdict(failed.verdict, model, failed.evidence), "verified");
});

test("LV-C14 正常结束、测试通过的回合照旧「已核验」", () => {
  const r = reviewTurn(turn("done", "exit 0\n--- stdout\n# pass 3\n# fail 0\n"))!;
  assert.equal(r.verdict, "verified", JSON.stringify(r));
});
