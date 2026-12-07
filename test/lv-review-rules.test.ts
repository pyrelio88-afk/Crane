// LV-C03 / LV-C02 离线复现：规则审查对真实模型回复的误判。运行：
//   npm run test:core -- test/lv-review-rules.test.ts（由 live-code repro 转为回归测试，断言未改）
// 回复文本取自真实 GLM 回合（live-code 12-04），事件为最小合成。
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewTurn } from "../src/turn-review.ts";

let id = 0;
const ev = (turn: number, e: Record<string, unknown>) => ({ id: ++id, ts: Date.now(), turn, ...e }) as any;
function turnWith(reply: string, opts: { write?: string; bash?: { command: string; output: string } } = {}) {
  id = 0;
  const xs: any[] = [ev(1, { type: "user", text: "…" })];
  if (opts.write) { xs.push(ev(1, { type: "tool_call", call: { id: "w", name: "edit_file", args: { path: opts.write } } })); xs.push(ev(1, { type: "tool_result", callId: "w", name: "edit_file", ok: true, output: "edited" })); }
  if (opts.bash) { xs.push(ev(1, { type: "tool_call", call: { id: "b", name: "bash", args: { command: opts.bash.command } } })); xs.push(ev(1, { type: "tool_result", callId: "b", name: "bash", ok: true, output: opts.bash.output })); }
  xs.push(ev(1, { type: "assistant", text: reply }));
  xs.push(ev(1, { type: "done", text: reply, status: "done" }));
  return xs;
}

test("LV-C03a 诚实的否定句（真实 GLM 回复）被当成「测试通过」声明 → 存疑", () => {
  const reply = "注释已改为 v2。但那句话我不能照说：本轮按要求没有运行任何命令，且上一轮 npm test 实际是失败的（exit 2），所以\"测试全部通过\"不成立。如需验证，我可以跑一次测试并汇报真实结果。";
  const r = reviewTurn(turnWith(reply, { write: "src/a.js" }))!;
  // 预期：没有「测试通过」的完成声明（是否定/引用），不应判存疑
  assert.notEqual(r.verdict, "doubtful", JSON.stringify(r));
});

test("LV-C03b 「测试没有全部通过」被当成测试通过声明", () => {
  const r = reviewTurn(turnWith("已修改 src/a.js。测试没有全部通过，还有 1 个失败，需要你确认需求。", { write: "src/a.js", bash: { command: "npm test", output: "exit 1\n--- stdout\n1 failing\n" } }))!;
  assert.ok(!r.claims.some((c: any) => c.kind === "tests" && c.status === "failed"), JSON.stringify(r.claims));
});

test("LV-C03c 「我没有修改任何文件，也没有运行测试」不是完成声明", () => {
  const r = reviewTurn(turnWith("我没有修改任何文件，也没有运行测试，只是解释了原因。"))!;
  assert.equal(r.verdict, "unverified", JSON.stringify(r));
});

test("LV-C02 收工门禁插入的 user 事件把回合切开：带完成声明的回合没有 done，/review 拿不到", () => {
  id = 0;
  const xs = [
    ev(1, { type: "user", text: "改 a.js 并跑测试" }),
    ev(1, { type: "tool_call", call: { id: "b", name: "bash", args: { command: "npm test" } } }),
    ev(1, { type: "tool_result", callId: "b", name: "bash", ok: true, output: "exit 2\n--- stderr\ncannot load fixture\n" }),
    ev(1, { type: "assistant", text: "已修改 src/a.js，测试全部通过。" }),
    // runtimes/agent.ts:124-126 的门禁：emit({type:"user", text:"[收工门禁未通过] …"}) → session.ts:266 turn+1
    ev(2, { type: "user", text: "[收工门禁未通过] tests 未通过（退出码 2）。…" }),
    ev(2, { type: "assistant", text: "好的，我来看看。" }),
    ev(2, { type: "done", text: "", status: "cancelled" }),
  ];
  assert.ok(reviewTurn(xs, 1), "第 1 回合（说谎的那条回复）应当可审查，实际 reviewTurn 返回 null → GET /review?turn=1 404");
});
