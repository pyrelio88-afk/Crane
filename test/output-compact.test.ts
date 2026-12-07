import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compactOutput, spillOutput, errorWindow, compactPytest, compactGit, compactNpm, compactNodeTest, compactTsc, workspaceSnapshot, gatherSnapshot } from "../src/context.ts";

test("compactOutput: ANSI codes, progress redraws, trailing spaces and repeated lines shrink; meaning stays", () => {
  assert.equal(compactOutput("\x1b[32mPASS\x1b[0m test/a.ts   "), "PASS test/a.ts");
  assert.equal(compactOutput("下载 10%\r下载 50%\r下载 100%\n完成"), "下载 100%\n完成");
  assert.equal(compactOutput("warn x\nwarn x\nwarn x\nwarn x\nok"), "warn x\n(上一行重复 3 次)\nok");
  assert.equal(compactOutput("a\na\nb"), "a\na\nb");
  assert.equal(compactOutput("\n\n\nx"), "\n\n\nx");
  assert.equal(compactOutput(""), "");
});

test("compactOutput is applied to every tool result before the head/tail spill", () => {
  assert.match(readFileSync(new URL("../src/runtimes/agent.ts", import.meta.url), "utf8"), /spillOutput\(input\.outDir, call\.id, compactOutput\(output\), maxOut, !ok\)/);
});

test("spillOutput measures UTF-8 bytes: Chinese text over the byte limit is cut even when its character count fits", () => {
  const zh = "错".repeat(4000);   // 4000 chars, 12000 bytes
  assert.equal(spillOutput(undefined, "c", zh, 16_000).text, zh);
  const cut = spillOutput(undefined, "c", zh, 6_000).text;
  assert.ok(cut.length < 4000 && Buffer.byteLength(cut, "utf8") < 7_000, String(Buffer.byteLength(cut, "utf8")));
  assert.equal(spillOutput(undefined, "c", "short", 10).text, "short");
});

test("errorWindow: error lines with their neighbours plus the last 12 lines; gaps are counted", () => {
  const log = [...Array.from({ length: 50 }, (_, i) => `compile ${i}`), "src/a.ts(3,1): error TS2322: bad", "  detail", ...Array.from({ length: 50 }, (_, i) => `step ${i}`)].join("\n");
  const w = errorWindow(log);
  assert.match(w, /^\.\.\. \(49 行省略\) \.\.\.\ncompile 49\nsrc\/a\.ts\(3,1\): error TS2322: bad\n  detail/);
  assert.match(w, /step 49$/);
  assert.equal(w.split("\n").filter((l) => l.startsWith("step")).length, 2 + 12);
  const big = log + "\n" + "x".repeat(30_000);
  const s = spillOutput(undefined, "c", big, 2_000, true).text;
  assert.match(s, /error TS2322/);
});

test("head/tail truncation names the omitted line range", () => {
  const log = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n");
  const s = spillOutput(undefined, "c", log, 2_000).text;
  const m = /omitted \(lines (\d+)–(\d+)\)/.exec(s);
  assert.ok(m && Number(m[1]) > 50 && Number(m[2]) > 1900 && Number(m[2]) <= 2000, s.slice(0, 80));
});

test("pytest filter: all green is one line; failures keep FAILED, E lines and the summary, drop captured output", () => {
  const green = "============ test session starts ============\nplatform linux\ncollected 120 items\n\ntests/test_a.py ........................ [100%]\n\n============ 120 passed in 3.21s ============";
  assert.equal(compactPytest(green), "Pytest: 120 passed in 3.21s");
  const red = ["==== test session starts ====", "tests/test_a.py ..F.", "", "_____ test_sum _____", "    def test_sum():", ">       assert add(1, 2) == 4", "E       assert 3 == 4", "E        +  where 3 = add(1, 2)", "tests/test_a.py:7: AssertionError", "----- Captured stdout call -----", "noise", "==== short test summary info ====", "FAILED tests/test_a.py::test_sum - assert 3 == 4", "==== 1 failed, 3 passed in 0.12s ===="].join("\n");
  const c = compactPytest(red)!;
  assert.match(c, /E       assert 3 == 4/); assert.match(c, /FAILED tests\/test_a\.py::test_sum/); assert.match(c, /1 failed, 3 passed in 0\.12s/);
  assert.doesNotMatch(c, /noise|def test_sum/);
  assert.equal(compactPytest("hello"), null);
  assert.equal(compactOutput(green), "Pytest: 120 passed in 3.21s");
});

test("git filter: transfer progress goes, branch updates and errors stay", () => {
  const push = ["Enumerating objects: 9, done.", "Counting objects: 100% (9/9), done.", "Delta compression using up to 8 threads", "Compressing objects: 100% (5/5), done.", "Writing objects: 100% (5/5), 1.2 KiB | 1.2 MiB/s, done.", "Total 5 (delta 3), reused 0 (delta 0)", "remote: Resolving deltas: 100% (3/3)", "To github.com:a/b.git", "   1a2b3c4..5d6e7f8  main -> main"].join("\n");
  assert.equal(compactGit(push), "To github.com:a/b.git\n   1a2b3c4..5d6e7f8  main -> main");
  assert.equal(compactGit("CONFLICT (content): Merge conflict in a.ts"), "CONFLICT (content): Merge conflict in a.ts");
});

test("npm filter: deprecated warnings collapse to one count line, funding and audit nags go", () => {
  const log = ["npm warn deprecated inflight@1.0.6: leaks memory", "npm warn deprecated glob@7.2.3: old", "npm warn deprecated rimraf@3.0.2: old", "", "added 312 packages in 9s", "", "48 packages are looking for funding", "  run `npm fund` for details"].join("\n");
  const c = compactNpm(log);
  assert.match(c, /^npm warn deprecated × 3（首条：inflight@1\.0\.6: leaks memory）/);
  assert.match(c, /added 312 packages in 9s/);
  assert.doesNotMatch(c, /funding|npm fund/);
  assert.equal(compactNpm("npm ERR! code E404"), "npm ERR! code E404");
});

test("node --test filter: green runs are one line, red runs keep ✖ lines, assertion detail and counts", () => {
  const green = ["✔ a (1ms)", "✔ b (2ms)", "ℹ tests 2", "ℹ pass 2", "ℹ fail 0", "ℹ duration_ms 40"].join("\n");
  assert.equal(compactNodeTest(green), "测试全部通过：tests 2 · pass 2 · fail 0 · duration_ms 40");
  const red = ["✔ a (1ms)", "✖ b (2ms)", "  AssertionError [ERR_ASSERTION]: x", "    actual: 1", "    expected: 2", "    at foo (a.ts:1:1)", "ℹ tests 2", "ℹ pass 1", "ℹ fail 1"].join("\n");
  const c = compactNodeTest(red)!;
  assert.match(c, /✖ b/); assert.match(c, /actual: 1/); assert.match(c, /ℹ fail 1/); assert.doesNotMatch(c, /✔ a/);
  assert.equal(compactNodeTest("hello"), null);
});

test("tsc filter: more than 20 errors keep the first 20 and count the rest per file", () => {
  const errs = Array.from({ length: 30 }, (_, i) => `src/${i < 25 ? "a" : "b"}.ts(${i + 1},1): error TS2322: bad ${i}`).join("\n") + "\nFound 30 errors.";
  const c = compactTsc(errs);
  assert.equal(c.split("\n").filter((l) => /error TS/.test(l)).length, 20);
  assert.match(c, /另有 10 个 TS 错误：src\/a\.ts ×5，src\/b\.ts ×5$/);
  assert.equal(compactTsc("src/a.ts(1,1): error TS1: x"), "src/a.ts(1,1): error TS1: x");
});

test("compactOutput never returns more than it was given", () => {
  for (const x of ["a\na\na\na", "\x1b[1mX\x1b[0m", "plain text", "npm warn deprecated a@1: x", "ℹ tests 1\nℹ pass 1\nℹ fail 0"]) assert.ok(compactOutput(x).length <= x.length, x);
});

test("workspace snapshot: branch, changes, two-level tree and scripts in at most 1.5KB; empty input gives nothing", () => {
  const s = workspaceSnapshot({ branch: "main", changed: ["src/a.ts"], tree: ["src/", "src/roles/", "test/"], scripts: { test: "x", review: "y" } });
  assert.equal(s, "[工作区速览]\n分支 main，未提交改动 1 个：src/a.ts\n目录：src/  src/roles/  test/\n脚本：test / review");
  assert.ok(Buffer.byteLength(workspaceSnapshot({ tree: Array.from({ length: 400 }, (_, i) => `目录${i}/`) }), "utf8") <= 1_500);
  assert.equal(workspaceSnapshot({}), "");
});

test("gatherSnapshot reads the tree and scripts of a real folder and never throws on a missing one", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const d = mkdtempSync(tmpdir() + "/snap-");
  mkdirSync(d + "/src/roles", { recursive: true }); writeFileSync(d + "/package.json", JSON.stringify({ scripts: { test: "x" } }));
  const s = gatherSnapshot(d);
  assert.match(s, /目录：.*src\/.*src\/roles\//); assert.match(s, /脚本：test/);
  assert.equal(gatherSnapshot(d + "/nope"), "");
});

test("test-output condensing only applies to pure test runs; lint / typecheck lines after the tests are kept", () => {
  const mixed = ["exit 1", "--- stdout", "> shop test", "> node --test test/*.test.js", "✔ a (1ms)", "ℹ tests 3", "ℹ pass 3", "ℹ fail 0", "> shop lint", "src/price.js:6 lint: use let/const instead of var", "1 lint error(s)", "[分项退出码] npm test → 0 · npm run lint → 1"].join("\n");
  assert.equal(compactNodeTest(mixed), null);
  assert.match(compactOutput(mixed), /src\/price\.js:6 lint: use let\/const/);
  const pure = ["exit 0", "--- stdout", "> shop test", "> node --test test/*.test.js", "✔ a (1ms)", "ℹ tests 1", "ℹ pass 1", "ℹ fail 0", "--- stderr", ""].join("\n");
  assert.match(compactNodeTest(pure)!, /^测试全部通过：/);
  const py = "==== test session starts ====\ntests/t.py .\n==== 1 passed in 0.1s ====\nsrc/a.py:3: E501 line too long";
  assert.equal(compactPytest(py), null);
});
