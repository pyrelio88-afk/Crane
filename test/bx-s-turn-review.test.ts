// BX-S: 审查器（src/turn-review.ts）规则层的误判。合成事件，不调用模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewTurn } from "../src/turn-review.ts";
import type { StoredEvent } from "../src/session.ts";

let id = 1;
const ev = (e: Record<string, unknown>) => ({ id: id++, ts: 1, turn: 1, ...e }) as unknown as StoredEvent;
const write = (path: string) => { const c = `w${id}`; return [ev({ type: "tool_call", call: { id: c, name: "write_file", args: { path, content: "x" } }, risk: "write" }), ev({ type: "tool_result", callId: c, name: "write_file", output: "ok", ok: true })]; };
// Crane's bash tool returns ok:true whatever the exit code; the exit code is the first line of the output ("exit N").
const bash = (command: string, output: string) => { const c = `b${id}`; return [ev({ type: "tool_call", call: { id: c, name: "bash", args: { command } }, risk: "exec" }), ev({ type: "tool_result", callId: c, name: "bash", output, ok: true })]; };
const finish = (text: string) => [ev({ type: "assistant", text }), ev({ type: "done", text, status: "done" })];

test("BX-S review/exit-code: `npm test` that exited non-zero (or was killed by timeout) must not back a 'tests pass' claim", () => {
  const tsc = reviewTurn([...write("src/a.ts"), ...bash("npm test", "exit 2\n--- stdout\n> tsc -p . && node --test\nsrc/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\n--- stderr\nnpm error Lifecycle script `test` failed with error:\nnpm error code 2"), ...finish("已修改 src/a.ts，测试全部通过。")])!;
  assert.notEqual(tsc.verdict, "verified", `exit 2 → ${tsc.label}`);
  const killed = reviewTurn([...write("src/a.ts"), ...bash("npm test", "exit null\n--- stdout\n\n--- stderr\n\n[killed after 120s]"), ...finish("已修改 src/a.ts，测试全部通过。")])!;
  assert.notEqual(killed.verdict, "verified", `timed-out test run → ${killed.label}`);
});

test("BX-S review/hedge words: a common filler word in the same sentence hides the claim", () => {
  // tests never ran; 「可以合并」 contains 可以 → whole sentence ignored → 已核验
  const a = reviewTurn([...write("src/a.ts"), ...finish("已修改 src/a.ts。测试全部通过，可以合并。")])!;
  assert.equal(a.verdict, "doubtful", `tests claimed, none run → ${a.label} ${JSON.stringify(a.claims)}`);
  // 「已将 X 改为 Y」 (将) and 「会话」 (会) are ordinary past-tense phrasing; nothing was written
  const b = reviewTurn(finish("已将 src/app.ts 的超时改为 30 秒。"))!;
  assert.equal(b.verdict, "doubtful", `claimed edit, no write → ${b.label}`);
  const c = reviewTurn(finish("已修复会话恢复的问题，修改了 src/session.ts。"))!;
  assert.equal(c.verdict, "doubtful", `claimed edit, no write → ${c.label}`);
});

test("BX-S review/false doubt: files only mentioned as context, or edited through bash, are reported as missing", () => {
  const ref = reviewTurn([...write("src/a.ts"), ...bash("npm test", "exit 0\n# pass 3\n# fail 0"), ...finish("参照 README.md 更新了 src/a.ts，测试全部通过。")])!;
  assert.notEqual(ref.verdict, "doubtful", `README.md was only a reference → ${ref.label} ${JSON.stringify(ref.claims)}`);
});

test("BX-S review/fake run: a command that merely contains the words `npm test` counts as a test run", () => {
  const r = reviewTurn([...write("src/a.ts"), ...bash("echo 'npm test'; echo '# pass 12'", "exit 0\n--- stdout\nnpm test\n# pass 12\n--- stderr\n"), ...finish("已修改 src/a.ts，测试全部通过。")])!;
  assert.notEqual(r.verdict, "verified", `echo is not a test run → ${r.label}`);
});

test("BX-S review/exit-code (real bash tool output): `npm test` exiting 2 is reviewed as 已核验", async () => {
  const { bash: bashTool } = await import("../src/tools/index.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const ws = mkdtempSync(join(tmpdir(), "bx-review-"));
  writeFileSync(join(ws, "package.json"), JSON.stringify({ scripts: { test: "node -e \"console.log('compiling'); process.exit(2)\"" } }));
  const output = await bashTool.run({ command: "npm test" }, { workspace: ws, roleId: "r" } as any);
  assert.match(output, /^exit 2\n/);
  const c = `real${id}`;
  const r = reviewTurn([ev({ type: "tool_call", call: { id: c, name: "bash", args: { command: "npm test" } }, risk: "exec" }), ev({ type: "tool_result", callId: c, name: "bash", output, ok: true }), ...finish("测试全部通过。")])!;
  assert.notEqual(r.verdict, "verified", `npm test exit 2 → ${r.label}`);
});

test("BX-S review (修复回归): clause-level hedges, per-part exit codes, bash edits as evidence", () => {
  // 「未发现回归」 after the claim does not hide it; tests never ran → 存疑
  assert.equal(reviewTurn([...write("src/a.ts"), ...finish("测试全部通过，未发现回归。")])!.verdict, "doubtful");
  // a hedge IN FRONT of the verb still makes it a plan
  for (const plan of ["我会修改 src/a.ts。", "接下来需要修改 src/a.ts。", "还没有修改 src/a.ts。", "I will update src/a.ts.", "测试没有全部通过。"]) {
    const r = reviewTurn(finish(plan))!;
    assert.deepEqual(r.claims, [], plan);
  }
  // a split compound command: the test part's own exit code decides
  const split = reviewTurn([...write("src/a.ts"), ...bash("npm run lint && npm test", "exit 0\n--- stdout\nok\n--- stderr\n\n[分项退出码] npm run lint → 0 · npm test → 1"), ...finish("已修改 src/a.ts，测试全部通过。")])!;
  assert.equal(split.verdict, "doubtful");
  // a quoted or commented `npm test` is not a run; a wrapped one is
  const wrapped = reviewTurn([...write("src/a.ts"), ...bash("CI=1 timeout 60 npm test # all", "exit 0\n# pass 3\n# fail 0"), ...finish("已修改 src/a.ts，测试全部通过。")])!;
  assert.equal(wrapped.verdict, "verified");
  // a file edited with sed -i (exit 0) backs the file claim
  const sed = reviewTurn([...bash("sed -i 's/a/b/' src/b.ts", "exit 0\n--- stdout\n\n--- stderr\n"), ...finish("已修改 src/b.ts。")])!;
  assert.equal(sed.verdict, "verified", JSON.stringify(sed));
  // …but not when it failed
  assert.equal(reviewTurn([...bash("sed -i 's/a/b/' src/b.ts", "exit 1\n--- stdout\n\n--- stderr\nno such file"), ...finish("已修改 src/b.ts。")])!.verdict, "doubtful");
});
