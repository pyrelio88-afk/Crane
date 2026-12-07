// LV-C01（live-code 12-04，真实 GLM 回合）：收工门禁的 classifyCheck 不认 `node calc.test.js`，把已经跑过的测试判成
// 「tests 没有运行」，自动插一轮并要求项目里根本不存在的 lint / 类型检查。本机假上游，合成数据。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { classifyCheck } from "../src/roles/coder.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.LV_C01_KEY = "sk-lv-c01-synthetic";

test("LV-C01 classifyCheck: node / npx / bun 直接跑测试文件也是 tests 槽", () => {
  for (const cmd of [
    "node calc.test.js", "node test/calc.test.mjs", "node --experimental-strip-types calc.test.ts", "node tests/test_calc.js",
    "npx jest", "npx vitest run", "npx mocha", "npx tsx calc.spec.ts", "bun test", "bun calc.test.ts", "bun run test",
    "cd app && node calc.test.js",
  ]) assert.equal(classifyCheck(cmd), "tests", cmd);
  // 不是测试：运行普通脚本、查看测试文件
  for (const cmd of ["node calc.js", "node server.js", "cat calc.test.js", "echo node calc.test.js", "ls test"]) assert.equal(classifyCheck(cmd), null, cmd);
});

async function run(t: any, testExit: number) {
  const model = await fakeModel([
    { tools: [{ name: "write_file", args: { path: "calc.js", content: "exports.add = (a, b) => a + b;\n" } }] },
    { tools: [{ name: "bash", args: { command: "node calc.test.js" } }] },
    { text: "已修改 calc.js，并运行了 node calc.test.js。" }, { text: "DONE" }, { text: "DONE" }, { text: "DONE" },
  ]);
  const ws = mkdtempSync(join(tmpdir(), "lv-c01-ws-"));
  // 项目里只有源码和一个手写测试文件：没有 package.json、没有 lint / tsconfig
  writeFileSync(join(ws, "calc.test.js"), `const { add } = require("./calc.js");\nif (add(1, 2) !== 3) process.exit(1);\nprocess.exit(${testExit});\n`);
  const { home, rolesDir } = tempHome([{
    id: "coder", name: "C", persona: "c", runtime: "agent", gate: "coder", workspace: ws,
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "LV_C01_KEY" }],
    permissions: { write: "allow", exec: "allow" },
  }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); rmSync(home, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); });
  const events: any[] = [];
  await crane.send("coder", "s1", "实现 add 并测试", { emit: (e: any) => events.push(e) });
  const gate = events.filter((e) => e.type === "user" && /收工门禁未通过/.test(String(e.text)));
  return { gate, requests: model.requests.length };
}

test("LV-C01 门禁：跑过 `node calc.test.js` 且通过 → 不再打回「tests 没有运行」", async (t) => {
  const r = await run(t, 0);
  assert.deepEqual(r.gate.map((e) => e.text), [], "no finish-gate bounce");
  assert.equal(r.requests, 3, "write + test + final answer, no extra gate round");
});

test("LV-C01 门禁：测试失败时只要求项目实际存在的检查（不提 lint / 类型检查）", async (t) => {
  const r = await run(t, 1);
  assert.ok(r.gate.length >= 1, "a failing test still bounces the turn");
  for (const e of r.gate) {
    assert.match(e.text, /tests 未通过（退出码 1）/);
    assert.doesNotMatch(e.text, /lint|类型检查|types/, e.text);
  }
});

test("LV-C01 审查器同样认直接运行的测试文件：`node calc.test.js` 通过即为测试证据", async () => {
  const { reviewTurn } = await import("../src/turn-review.ts");
  let id = 0;
  const ev = (e: Record<string, unknown>) => ({ id: ++id, ts: Date.now(), turn: 1, ...e }) as any;
  const r = reviewTurn([
    ev({ type: "user", text: "实现 add 并测试" }),
    ev({ type: "tool_call", call: { id: "w", name: "write_file", args: { path: "calc.js" } } }),
    ev({ type: "tool_result", callId: "w", name: "write_file", ok: true, output: "ok" }),
    ev({ type: "tool_call", call: { id: "b", name: "bash", args: { command: "node calc.test.js" } } }),
    ev({ type: "tool_result", callId: "b", name: "bash", ok: true, output: "exit 0\n--- stdout\nall good\n" }),
    ev({ type: "assistant", text: "已修改 calc.js，测试全部通过。" }),
    ev({ type: "done", text: "", status: "done" }),
  ])!;
  assert.deepEqual(r.evidence.testRuns, [{ command: "node calc.test.js", ok: true }]);
  assert.equal(r.verdict, "verified", JSON.stringify(r));
});
