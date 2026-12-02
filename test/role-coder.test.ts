import { test } from "node:test";
import assert from "node:assert/strict";
import { stopGate, testOnlyChange, shouldRetryFix, classifyCheck, exitOf, splitTopLevel, instrumentChecks, annotateSegments, segmentExits } from "../src/roles/coder.ts";

test("coder stop gate: all three slots must have run and passed with an honest exit code", () => {
  assert.deepEqual(stopGate([{ slot: "lint", command: "eslint .", exitCode: 0 }, { slot: "types", command: "tsc", exitCode: 0 }, { slot: "tests", command: "npm test", exitCode: 0 }]), []);
  const p = stopGate([{ slot: "lint", command: "eslint .", exitCode: 1 }, { slot: "tests", command: "npm test || true", exitCode: 0 }]);
  assert.deepEqual(p, ["lint 未通过（退出码 1）", "types 没有运行", "tests 的命令吞掉了退出码：npm test || true"]);
  assert.deepEqual(stopGate([{ slot: "lint", command: "x", exitCode: 1 }, { slot: "lint", command: "x", exitCode: 0 }, { slot: "types", command: "t", exitCode: 0 }, { slot: "tests", command: "n", exitCode: 0 }]), []);
});

test("coder: a fix that only touched tests or snapshots is flagged; a source change is not", () => {
  assert.equal(testOnlyChange(["test/a.test.ts", "src/__snapshots__/b.snap", "tests/test_x.py"]), true);
  assert.equal(testOnlyChange(["test/a.test.ts", "src/a.ts"]), false);
  assert.equal(testOnlyChange([]), false);
});

test("coder fix loop: retry up to 3 rounds, stop early when the error repeats verbatim", () => {
  assert.equal(shouldRetryFix(["TS2322 a.ts"]).retry, true);
  assert.equal(shouldRetryFix(["TS2322 a.ts", "TS2322 a.ts"]).retry, false);
  assert.equal(shouldRetryFix(["e1", "e2", "e3"]).retry, false);
  assert.equal(shouldRetryFix([]).reason, "已通过");
});

test("coder: shell commands are classified into lint / types / tests; bash output yields its exit code", () => {
  assert.equal(classifyCheck("npx eslint src"), "lint");
  assert.equal(classifyCheck("npx tsc -p tsconfig.json"), "types");
  assert.equal(classifyCheck("node --experimental-strip-types --test test/a.test.ts"), "tests");
  assert.equal(classifyCheck("pytest -q"), "tests");
  assert.equal(classifyCheck("ls -la"), null);
  assert.equal(exitOf("exit 0\n--- stdout\nok"), 0);
  assert.equal(exitOf("exit 2\n--- stdout"), 2);
  assert.equal(exitOf("exit null\n--- stdout"), 1);
});

test("compound commands: split at top-level ; && || only; each check part gets its own exit code", async () => {
  assert.deepEqual(splitTopLevel("npm test; npm run lint && npm run typecheck"), { segments: ["npm test", "npm run lint", "npm run typecheck"], ops: [";", "&&"] });
  assert.deepEqual(splitTopLevel("echo 'a;b' && grep \"x||y\" f"), { segments: ["echo 'a;b'", "grep \"x||y\" f"], ops: ["&&"] });
  assert.equal(splitTopLevel("sleep 9 & npm test"), null);
  assert.equal(splitTopLevel("cat <<EOF\nx\nEOF"), null);
  assert.equal(instrumentChecks("npm test"), null);
  assert.equal(instrumentChecks("cd src && ls"), null);
  const inst = instrumentChecks("npm test; npm run lint && npm run typecheck")!;
  const { execFileSync } = await import("node:child_process");
  const shBin = process.platform === "win32" ? "sh" : "/bin/sh";
  const run = (cmd: string) => { try { return { out: execFileSync(shBin, ["-c", cmd], { encoding: "utf8" }), code: 0 }; } catch (e: any) { return { out: String(e.stdout), code: e.status }; } };
  // real shell: test passes, lint fails, typecheck is skipped by && — exit code semantics unchanged (1)
  const fake = instrumentChecks("true; false && echo never")
    ?? { script: "{ { true ; } ; __crane_c=$? ; printf '\\n@@crane-exit 0 %s\\n' \"$__crane_c\" ; ( exit $__crane_c ) ; } ; { { false ; } ; __crane_c=$? ; printf '\\n@@crane-exit 1 %s\\n' \"$__crane_c\" ; ( exit $__crane_c ) ; } && { { echo never ; } ; __crane_c=$? ; printf '\\n@@crane-exit 2 %s\\n' \"$__crane_c\" ; ( exit $__crane_c ) ; }", segments: ["true", "false", "echo never"] };
  const r = run(fake.script);
  assert.equal(r.code, 1);
  const ann = annotateSegments(`exit ${r.code}\n--- stdout\n${r.out}`, fake.segments);
  assert.match(ann, /\[分项退出码\] true → 0 · false → 1 · echo never → 未运行$/);
  assert.doesNotMatch(ann, /@@crane-exit|never\n/);
  assert.deepEqual(segmentExits(ann), [{ command: "true", exitCode: 0 }, { command: "false", exitCode: 1 }, { command: "echo never", exitCode: null }]);
  assert.match(inst.script, /\{ \{ npm test ; \} ;.*\} ; \{ \{ npm run lint ; \}.*\} && \{ \{ npm run typecheck ; \}/);
});
