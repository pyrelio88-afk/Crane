// Real coder gate, file edits, approvals and local shell. Only model replies are scripted in memory.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { classifyCheck } from "../src/roles/coder.ts";
import { reviewTurn } from "../src/turn-review.ts";
import { tempHome } from "./helpers.ts";

const imported = "node --import=./setup.mjs --test docs/content.mjs";
const testScript = "node --test docs/content.mjs";

type Scenario = {
  scripts?: Record<string, string>;
  command?: string;
  file?: string;
  fail?: boolean;
  deny?: boolean;
  editAgain?: boolean;
  request?: string;
  rewriteDuringCheck?: boolean;
  instructions?: boolean;
  repeat?: boolean;
};
async function run(t: TestContext, options: Scenario = {}) {
  const { home, rolesDir } = tempHome([]);
  const workspace = join(home, "sample");
  const file = options.file ?? "README.md", command = options.command ?? "npm test";
  mkdirSync(join(workspace, "docs"), { recursive: true });
  writeFileSync(join(workspace, file), "Title: Crnae\n");
  if (options.instructions) writeFileSync(join(workspace, "AGENTS.md"), "Run all checks.");
  writeFileSync(join(workspace, "setup.mjs"), "globalThis.loaded = true;\n");
  writeFileSync(join(workspace, "docs/content.mjs"), [
    'import { readFileSync, appendFileSync } from "node:fs";',
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    'test("content", () => {',
    command === imported ? '  assert.equal(globalThis.loaded, true);' : '',
    `  assert.equal(readFileSync(${JSON.stringify(file)}, "utf8"), "Title: Crane\\n");`,
    options.rewriteDuringCheck ? '  appendFileSync("package.json", " ");' : '',
    options.fail ? '  assert.fail("deliberate red");' : '',
    '});',
  ].join("\n"));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ scripts: { test: testScript, ...options.scripts } }));
  writeFileSync(join(rolesDir, "coder.json"), JSON.stringify({
    id: "coder", name: "Coder", persona: "fixture", runtime: "agent", gate: "coder", workspace,
    accounts: [], permissions: { write: "allow", exec: "ask" }, snapshots: { enabled: false },
  }));
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); rmSync(home, { recursive: true, force: true }); });
  let calls = 0, approvals = 0;
  const statuses: string[] = [];
  const edit = { name: "edit_file", args: { path: file, old_string: "Crnae", new_string: "Crane" } };
  const check = { name: "bash", args: { command } };
  const again = { name: "edit_file", args: { path: file, old_string: "Crane", new_string: "Crane!" } };
  // A model that follows the gate literally: repeat the same check once only when asked.
  const steps = [edit, check, ...(options.editAgain ? [again] : []), undefined, ...(options.repeat ? [check, undefined] : [])];
  crane.agent("coder").pool.complete = async () => {
    const tool = steps[calls++];
    return tool ? { text: "", toolCalls: [{ id: "c" + calls, ...tool }], stop: "tool_use" }
      : { text: "已修改内容。", toolCalls: [], stop: "end" };
  };
  await crane.send("coder", "s", options.request ?? "修正 README.md 中的拼写", {
    approve: async () => { approvals++; return !options.deny; },
    emit: (e) => { if (e.type === "status" && e.text.startsWith("finish gate")) statuses.push(e.text); },
  });
  const events = crane.session("coder", "s").all();
  const prompts = events.flatMap(e => e.type === "user" && e.continued ? [e.text] : []);
  const results = events.flatMap(e => e.type === "tool_result" && e.name === "bash" ? [e.output.split("\n")[0]] : []);
  const review = reviewTurn(events, 1)!;
  assert.equal(events.filter(e => e.type === "done").length, 1);
  assert.equal(readFileSync(join(workspace, file), "utf8"), options.editAgain ? "Title: Crane!\n" : "Title: Crane\n");
  return { calls, approvals, prompts, results, statuses, tests: review.evidence.testRuns };
}

test("a real Node test with a preload counts once in the gate and the reviewer", async t => {
  const r = await run(t, { command: imported, repeat: true });
  assert.deepEqual(r.prompts, []);
  assert.deepEqual(r.tests, [{ command: imported, ok: true }]);
  assert.equal(r.results.length, 1);
  assert.equal(r.calls, 3);
  assert.equal(r.approvals, 1);
});

test("a README typo with a passed test need not run the same test again under an alias", async t => {
  const r = await run(t, { scripts: { check: "npm test", ci: "npm test" }, repeat: true });
  assert.deepEqual(r.prompts, []);
  assert.equal(r.results.length, 1);
  assert.equal(r.calls, 3);
  assert.equal(r.approvals, 1);
  assert.deepEqual(r.tests, [{ command: "npm test", ok: true }]);
  assert.deepEqual(r.statuses, ["finish gate met: tests passed after the last change"]);
});

test("classifier accepts actual preload flags, not printed, compound or non-test commands", () => {
  assert.equal(classifyCheck(imported), "tests");
  for (const command of ["echo " + imported, imported + " || true", imported + "; true", "node --import=./setup.mjs docs/content.mjs"]) {
    assert.equal(classifyCheck(command), null, command);
  }
});

test("a real failed preload test is not missing or green, and the repeat limit still holds", async t => {
  const r = await run(t, { command: imported, fail: true, repeat: true });
  assert.equal(r.prompts.length, 1);
  assert.match(r.prompts[0], /tests 未通过（退出码 1）/);
  assert.equal(r.tests.length, 2);
  assert.ok(r.tests.every(test => !test.ok));
  assert.match(r.statuses.at(-1)!, /handed to the user/);
});

test("a denied command never counts; a later edit invalidates a real previous pass", async t => {
  const denied = await run(t, { command: imported, deny: true, repeat: true });
  assert.equal(denied.approvals, 2);
  assert.ok(denied.tests.every(test => !test.ok));
  assert.match(denied.prompts[0], /tests 未通过/);
  const stale = await run(t, { scripts: { ci: "npm test" }, editAgain: true, repeat: true });
  assert.match(stale.prompts[0], /tests 没有运行/);
  assert.deepEqual(stale.tests.map(test => test.ok), [true, false]);
  assert.ok(!stale.statuses.some(s => s.startsWith("finish gate met:")));
});

test("distinct checks and opaque or higher-impact changes retain the original slots", async t => {
  const controls: Scenario[] = [
    { file: "restore.ts" },
    { file: "a.txt" },
    { rewriteDuringCheck: true },
    { instructions: true },
    { scripts: { precheck: "node prepare.js" } },
    { scripts: { check: "npm test && node extra.js" } },
    { scripts: { lint: "eslint src", typecheck: "tsc" } },
    { request: "修正 README.md，再运行 lint 和类型检查" },
  ];
  for (const extra of controls) {
    const r = await run(t, { ...extra, scripts: { check: "npm test", ...extra.scripts } });
    assert.match(r.prompts[0], /lint 没有运行；types 没有运行/, JSON.stringify(extra));
    assert.ok(!r.statuses.some(s => s.startsWith("finish gate met:")));
  }
});
