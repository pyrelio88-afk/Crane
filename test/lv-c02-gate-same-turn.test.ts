// LV-C02（live-code 12-04）：收工门禁以 user 事件插入「[收工门禁未通过]…」，SessionLog 把它算成新回合（turn+1），
// 原回合没有 done，GET /review?turn=n 404；门禁恰在测试失败 / 没跑测试时触发，「谎称测试通过」的回复审不到。
// 门禁续写应留在原回合里，原回合号照样能审查。本机假上游，合成数据。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { reviewTurn, turnReviewReply } from "../src/turn-review.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.LV_C02_KEY = "sk-lv-c02-synthetic";

test("LV-C02 门禁续写不拆回合：同一回合号、有 done、可按原回合号审查（谎称测试通过 → 存疑）", async (t) => {
  const model = await fakeModel([
    { tools: [{ name: "write_file", args: { path: "a.js", content: "module.exports = 1;\n" } }] },
    { text: "已修改 a.js，测试全部通过。" },
    { text: "好的，我没有可运行的测试。" }, { text: "好的，我没有可运行的测试。" }, { text: "DONE" },
  ]);
  const ws = mkdtempSync(join(tmpdir(), "lv-c02-ws-"));
  const { home, rolesDir } = tempHome([{
    id: "coder", name: "C", persona: "c", runtime: "agent", gate: "coder", workspace: ws,
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "LV_C02_KEY" }],
    permissions: { write: "allow", exec: "allow" },
  }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); rmSync(home, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); });
  await crane.send("coder", "s1", "改 a.js 并跑测试", { emit: () => {} });
  const log = crane.session("coder", "s1");
  const events = log.all();
  const gate = events.filter((e: any) => e.type === "user" && /收工门禁未通过/.test(e.text));
  assert.ok(gate.length >= 1, "the gate bounced the turn");
  assert.equal(log.turn, 1, "the gate continuation is not a new turn");
  assert.deepEqual([...new Set(events.filter((e: any) => e.type !== "session_start").map((e: any) => e.turn))], [1]);
  assert.equal(events.filter((e: any) => e.type === "done").length, 1);
  const review = reviewTurn(events, 1);
  assert.ok(review, "turn 1 is reviewable");
  assert.equal(review!.verdict, "doubtful", JSON.stringify(review));
  assert.ok(review!.claims.some((c) => c.kind === "tests" && c.status === "missing"), JSON.stringify(review!.claims));
  assert.equal(turnReviewReply(events, "1").status, 200);
  assert.equal(log.openTurn(), null);
  assert.equal(log.currentTurn()[0]?.type, "user");
  assert.equal((log.currentTurn()[0] as any).text, "改 a.js 并跑测试", "the turn starts at the user's own message, not the gate's");
});

test("LV-C02 旧日志（门禁曾占用新回合号）：按续写回合号或原回合号审查都拿到同一个合并回合", () => {
  let id = 0;
  const ev = (turn: number, e: Record<string, unknown>) => ({ id: ++id, ts: Date.now(), turn, ...e }) as any;
  const xs = [
    ev(1, { type: "user", text: "改 a.js 并跑测试" }),
    ev(1, { type: "tool_call", call: { id: "b", name: "bash", args: { command: "npm test" } } }),
    ev(1, { type: "tool_result", callId: "b", name: "bash", ok: true, output: "exit 2\n--- stderr\ncannot load fixture\n" }),
    ev(1, { type: "assistant", text: "已修改 src/a.js，测试全部通过。" }),
    ev(2, { type: "user", text: "[收工门禁未通过] tests 未通过（退出码 2）。…" }),
    ev(2, { type: "assistant", text: "好的，我来看看。" }),
    ev(2, { type: "done", text: "", status: "done" }),
    ev(3, { type: "user", text: "下一件事" }),
    ev(3, { type: "assistant", text: "好的。" }),
    ev(3, { type: "done", text: "好的。", status: "done" }),
  ];
  const r1 = reviewTurn(xs, 1)!, r2 = reviewTurn(xs, 2)!;
  assert.equal(r1.turn, 1);
  assert.deepEqual(r2, r1);
  assert.equal(r1.verdict, "doubtful");
  assert.ok(r1.claims.some((c) => c.kind === "tests" && c.status === "failed"), JSON.stringify(r1.claims));
  assert.equal(reviewTurn(xs, 3)!.turn, 3, "an ordinary next turn is not merged");
});
