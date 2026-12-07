import { test } from "node:test";
import assert from "node:assert/strict";
import { similarity, normalizeReply, loopCheck, allAgree, saysAgree, turnSpend, stopLine } from "../src/room-talk.ts";

test("room talk: similarity ignores spacing, punctuation and who is named", () => {
  assert.equal(normalizeReply("@文书  你好，世界！"), "你好世界");
  assert.equal(similarity("@文书 我觉得方案 A 更稳妥。", "@码匠 我觉得方案A更稳妥"), 1);
  assert.ok(similarity("我觉得方案 A 更稳妥，因为回滚简单", "我觉得方案 A 更稳妥，因为回滚很简单") > 0.85);
  assert.ok(similarity("先把数据清洗好", "部署脚本已经改完了") < 0.3);
  assert.equal(similarity("", "x"), 0);
});

test("room talk: repeats and ping-pong are caught; short replies only repeat for the same speaker", () => {
  const s = (from: string, text: string) => ({ from, text });
  assert.equal(loopCheck([s("a", "我建议先做数据清洗再建模"), s("b", "同意，但要先确定口径"), s("a", "我建议先做数据清洗再建模。")]), "loop");
  assert.equal(loopCheck([s("a", "好的"), s("b", "好的")]), null, "two people saying ok is not a loop");
  assert.equal(loopCheck([s("a", "好的"), s("b", "嗯"), s("a", "好的")]), "loop");
  assert.equal(loopCheck([
    s("a", "我认为应该先上线再优化性能问题"), s("b", "不行，必须先把性能问题解决掉"),
    s("a", "我还是认为应该先上线再优化性能"), s("b", "不行，一定要先把性能问题解决"),
  ]), "pingpong");
  assert.equal(loopCheck([s("a", "第一版草稿写好了"), s("b", "第二节的论证需要补数据"), s("a", "补了三组对照实验的数据")]), null);
});

test("room talk: agreement, spend and stop lines", () => {
  assert.ok(saysAgree("就这么定了【同意】")); assert.ok(saysAgree("fine [agree]")); assert.ok(!saysAgree("我不同意"));
  assert.ok(allAgree(["a", "b"], [{ from: "a", text: "x【同意】" }, { from: "b", text: "y [agree]" }]));
  assert.ok(!allAgree(["a", "b"], [{ from: "a", text: "x【同意】" }, { from: "b", text: "y" }]));
  assert.ok(!allAgree(["a", "b"], [{ from: "a", text: "x【同意】" }]));
  const sp = turnSpend([{ type: "assistant", usage: { input: 100, output: 20 }, model: "m" }, { type: "delta" }, { type: "assistant", usage: { input: 5, output: 5 } }], (e) => e.model ? 0.5 : null);
  assert.deepEqual(sp, { tokens: 130, cost: 0.5 });
  assert.match(stopLine("turns", { maxTurns: 8 }), /8 轮/);
  assert.match(stopLine("loop", { by: "码匠" }), /^码匠的内容在重复/);
  for (const r of ["tokens", "cost", "pingpong", "agree", "quiet", "replies", "user", "error"] as const) assert.ok(stopLine(r).length > 4);
});
