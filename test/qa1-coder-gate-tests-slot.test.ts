// QA1 NT-bench-1（out/repro/bench-report/FINDINGS.md）：coder 收工门禁的 tests 槽要有适用性判断——
// 目录里没有任何测试工程、本回合也没改源码（只写了 .txt）时，不得打回「tests 没有运行」多烧一轮上游与审批；
// 有测试工程或改了源码时照旧要求。本机假上游，合成数据。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.QA1_GATE_KEY = "sk-qa1-gate-synthetic";

async function run(t: any, file: string, setup?: (ws: string) => void) {
  const model = await fakeModel([
    { tools: [{ name: "write_file", args: { path: file, content: "hello\n" } }] },
    { text: "DONE" }, { text: "DONE" }, { text: "DONE" }, { text: "DONE" },
  ]);
  const ws = mkdtempSync(join(tmpdir(), "qa1-gate-ws-"));
  setup?.(ws);
  const { home, rolesDir } = tempHome([{
    id: "coder", name: "C", persona: "c", runtime: "agent", gate: "coder", workspace: ws,
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "QA1_GATE_KEY" }],
    permissions: { write: "allow", exec: "allow" },
  }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); rmSync(home, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); });
  const events: any[] = [];
  await crane.send("coder", "s1", "建一个文本文件", { emit: (e: any) => events.push(e) });
  const gate = events.filter((e) => e.type === "user" && /收工门禁未通过/.test(String(e.text)));
  return { gate, requests: model.requests.length };
}

test("NT-bench-1: only a .txt changed and no test setup → no 'tests 没有运行' bounce", async (t) => {
  const r = await run(t, "a.txt");
  assert.ok(!r.gate.some((e) => /tests 没有运行/.test(e.text)), JSON.stringify(r.gate.map((e) => e.text)));
  assert.equal(r.requests, 2, "write + final answer, no extra gate round");
});

test("NT-bench-1: a project with a test setup still demands the tests slot", async (t) => {
  const r = await run(t, "a.txt", (ws) => { writeFileSync(join(ws, "package.json"), JSON.stringify({ scripts: { test: "node --test" } })); mkdirSync(join(ws, "test")); });
  assert.ok(r.gate.some((e) => /tests 没有运行/.test(e.text)), "tests slot is still required");
});

test("NT-bench-1: a source change still demands the tests slot even without a test setup", async (t) => {
  const r = await run(t, "a.js");
  assert.ok(r.gate.some((e) => /tests 没有运行/.test(e.text)), "tests slot is still required");
});
