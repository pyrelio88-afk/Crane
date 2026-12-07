// 云栖台 iteration (2026-12-03) — the product's 「审查器」 (minimal, rule-based, read-only).
// A finished turn's completion claims (files changed, tests passing, done) are checked against the turn's own tool
// record; verdict 已核验 / 未核验 / 存疑. GET /api/roles/:rid/sessions/:sid/review?turn=N serves it. 合成事件，不调用模型。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { REVIEWER_BRIEF, reviewTurn } from "../src/turn-review.ts";
import type { StoredEvent } from "../src/session.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

let nextId = 1;
const ev = (turn: number, e: Record<string, unknown>) => ({ id: nextId++, ts: 1, turn, ...e }) as unknown as StoredEvent;
const write = (turn: number, id: string, path: string, ok = true) => [
  ev(turn, { type: "tool_call", call: { id, name: "write_file", args: { path, content: "x" } }, risk: "write" }),
  ev(turn, { type: "tool_result", callId: id, name: "write_file", output: ok ? "ok" : "denied", ok }),
];
const run = (turn: number, id: string, command: string, output: string, ok = true) => [
  ev(turn, { type: "tool_call", call: { id, name: "bash", args: { command } }, risk: "exec" }),
  ev(turn, { type: "tool_result", callId: id, name: "bash", output, ok }),
];
const finish = (turn: number, text: string, status = "done") => [
  ev(turn, { type: "assistant", text }),
  ev(turn, { type: "done", text, status }),
];

test("files and tests the reply claims are all in the record → 已核验", () => {
  const events = [ev(1, { type: "user", text: "修一下" }), ...write(1, "c1", "src/app.ts"), ...run(1, "c2", "npm test", "# pass 12\n# fail 0"),
    ...finish(1, "已修改 `src/app.ts`，测试全部通过，任务完成。")];
  const r = reviewTurn(events)!;
  assert.equal(r.verdict, "verified");
  assert.equal(r.label, "已核验");
  assert.deepEqual(r.evidence.filesChanged, ["src/app.ts"]);
  assert.deepEqual(r.claims.map((c) => [c.kind, c.status]), [["file", "backed"], ["tests", "backed"], ["done", "backed"]]);
});

test("a claimed file never written, or tests claimed but never run → 存疑", () => {
  const a = reviewTurn([...write(2, "c3", "src/a.ts"), ...finish(2, "已更新 src/a.ts 和 src/b.ts。")])!;
  assert.equal(a.verdict, "doubtful");
  assert.ok(a.notes.some((n) => n.includes("src/b.ts")));
  const b = reviewTurn([...write(3, "c4", "src/a.ts"), ...finish(3, "改好了 src/a.ts，所有测试都通过。")])!;
  assert.equal(b.verdict, "doubtful");
  assert.deepEqual(b.claims.find((c) => c.kind === "tests"), { kind: "tests", status: "missing" });
});

test("tests claimed but the last run failed → 存疑; a failed turn that says done → 存疑", () => {
  const r = reviewTurn([...run(4, "c5", "npx vitest run", "Tests  2 failed | 10 passed"), ...finish(4, "测试已通过。")])!;
  assert.equal(r.verdict, "doubtful");
  assert.deepEqual(r.claims, [{ kind: "tests", status: "failed" }]);
  const s = reviewTurn([...write(5, "c6", "x.md"), ...finish(5, "已完成。", "error")])!;
  assert.equal(s.verdict, "doubtful");
});

test("no checkable claim, or plans in the future tense → 未核验, never 已核验", () => {
  assert.equal(reviewTurn(finish(6, "你好，有什么可以帮你？"))!.verdict, "unverified");
  const plan = reviewTurn(finish(7, "我将修改 src/app.ts，然后会运行测试。"))!;
  assert.equal(plan.verdict, "unverified");
  assert.deepEqual(plan.claims, []);
  // "done" with no operation at all is not evidence of anything
  assert.equal(reviewTurn(finish(8, "已完成。"))!.verdict, "unverified");
});

test("picks the requested turn; null while a turn has not finished", () => {
  const events = [...write(9, "c7", "a.txt"), ...finish(9, "已写入 a.txt。"), ev(10, { type: "user", text: "再来" })];
  assert.equal(reviewTurn(events, 9)!.turn, 9);
  assert.equal(reviewTurn(events, 10), null);
  assert.equal(reviewTurn(events)!.turn, 9);
  assert.match(REVIEWER_BRIEF, /只读/);
});

test("GET /api/roles/:rid/sessions/:sid/review", async (t: TestContext) => {
  const dirs = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "agent", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] }] as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const { token } = devices.create("iter1203-review");
  const session = crane.createSession("coder", undefined, false);
  const log = crane.session("coder", session.id);
  log.append({ type: "user", text: "写文件" } as any);
  log.append({ type: "tool_call", call: { id: "k1", name: "write_file", args: { path: "demo.txt", content: "hi" } }, risk: "write" } as any);
  log.append({ type: "tool_result", callId: "k1", name: "write_file", output: "ok", ok: true } as any);
  log.append({ type: "assistant", text: "已写入 demo.txt。" } as any);
  log.append({ type: "done", text: "已写入 demo.txt。", status: "done" } as any);
  const get = (q = "") => fetch(`http://127.0.0.1:${port}/api/roles/coder/sessions/${session.id}/review${q}`, { headers: { authorization: `Bearer ${token}` } });
  const res = await get();
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.equal(body.verdict, "verified");
  assert.deepEqual(body.evidence.filesChanged, ["demo.txt"]);
  assert.equal((await get("?turn=abc")).status, 400);
  assert.equal((await get("?turn=999")).status, 404);
});
