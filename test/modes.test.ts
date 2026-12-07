import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { applyTodo } from "../src/tools/session.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.MODE_KEY = "sk-mode";
const role = (url: string, over: any = {}) => ({
  id: "r", name: "R", persona: "p", runtime: "agent",
  accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "MODE_KEY" }],
  permissions: { read: "allow", write: "allow", exec: "allow", net: "allow" }, ...over,
});
const until = async (fn: () => boolean, ms = 12_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};
const results = (crane: Crane, sid = "s") => crane.session("r", sid).all().filter((e: any) => e.type === "tool_result") as any[];

test("plan mode: read-only until the plan is approved from the phone; approval switches to act", async () => {
  const model = await fakeModel([
    { tools: [{ name: "list_dir", args: {} }, { name: "write_file", args: { path: "a.txt", content: "too early" } }] },
    { tools: [{ name: "exit_plan", args: { plan: "1. write a.txt\n2. verify" } }] },
    { tools: [{ name: "write_file", args: { path: "a.txt", content: "planned" } }] },
    { text: "done" },
  ]);
  const { home, rolesDir } = tempHome([role(model.url)]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("phone");
  const H = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/api`;

  const r = await fetch(`${base}/roles/r/sessions/s/mode`, { method: "POST", headers: H, body: JSON.stringify({ mode: "plan" }) });
  assert.deepEqual(await r.json(), { mode: "plan" });
  assert.equal((await fetch(`${base}/roles/r/sessions/s/mode`, { method: "POST", headers: H, body: JSON.stringify({ mode: "yolo" }) })).status, 400);

  const p = crane.send("r", "s", "please write a.txt");
  await until(() => crane.pendingApprovals().length === 1);
  const pending = (await (await fetch(`${base}/approvals`, { headers: H })).json())[0];
  assert.equal(pending.kind, "plan");
  assert.match(pending.plan, /write a\.txt/);
  const ws = crane.agent("r").role.workspace!;
  assert.ok(!existsSync(join(ws, "a.txt")), "nothing written while planning");
  const rs = results(crane);
  assert.equal(rs[0].name, "list_dir"); assert.equal(rs[0].ok, true);
  assert.match(rs[1].output, /plan mode: write_file is not allowed/);
  // the plan system-prompt section was sent
  assert.match(model.requests[0].body.messages[0].content, /Mode: PLAN/);

  const st1 = await (await fetch(`${base}/roles/r/sessions/s/state`, { headers: H })).json();
  assert.equal(st1.mode, "plan"); assert.equal(st1.plan.status, "proposed");

  await fetch(`${base}/approvals/${pending.requestId}`, { method: "POST", headers: H, body: JSON.stringify({ allow: true, mode: "act", feedback: "go" }) });
  assert.equal(await p, "done");
  assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "planned");
  assert.match(results(crane)[2].output, /approved the plan\. Mode is now act\. Their note: go/);
  const modes = crane.session("r", "s").all().filter((e: any) => e.type === "mode").map((e: any) => `${e.mode}:${e.by}`);
  assert.deepEqual(modes, ["plan:user", "act:plan approved"]);
  const st2 = crane.state("r", "s");
  assert.equal(st2.mode, "act"); assert.equal(st2.plan!.status, "approved");
  assert.ok(existsSync(crane.agent("r").memory.sessionPath("s").replace(/\.jsonl$/, ".plan.md")), "plan saved beside the session");
  server.close(); await model.close();
});

test("plan mode: rejecting with feedback keeps planning; the feedback reaches the model", async () => {
  const model = await fakeModel([
    { tools: [{ name: "exit_plan", args: { plan: "delete everything" } }] },
    { text: "ok, revising" },
  ]);
  const { home, rolesDir } = tempHome([role(model.url, { defaultMode: "plan" })]);
  const crane = new Crane({ home, rolesDir });
  assert.equal(crane.mode("r", "s"), "plan", "defaultMode applies to new sessions");
  const out = await crane.send("r", "s", "clean up", {
    approve: async (_c, _r, info) => { assert.equal(info.kind, "plan"); return { allow: false, feedback: "keep the docs folder" }; },
  });
  assert.equal(out, "ok, revising");
  assert.match(results(crane)[0].output, /did not approve[\s\S]*keep the docs folder[\s\S]*Stay in plan mode/);
  assert.equal(crane.mode("r", "s"), "plan");
  assert.equal(crane.state("r", "s").plan!.status, "rejected");
  await model.close();
});

test("ask mode: every tool call asks even when rules allow it; deny rules still win; bookkeeping tools do not ask", async () => {
  const model = await fakeModel([
    { tools: [{ name: "bash", args: { command: "echo hi" } }, { name: "bash", args: { command: "rm -rf x" } }, { name: "todo", args: { items: [{ text: "step one", status: "in_progress" }] } }] },
    { text: "fin" },
  ]);
  const { home, rolesDir } = tempHome([role(model.url, {
    rules: [{ action: "bash", pattern: "echo *", effect: "allow" }, { action: "bash", pattern: "rm *", effect: "deny" }],
  })]);
  const crane = new Crane({ home, rolesDir });
  crane.setMode("r", "s", "ask");
  const asked: string[] = [];
  await crane.send("r", "s", "go", { approve: async (call, _r, info) => { asked.push(`${call.name}:${info.reason}`); return true; } });
  assert.deepEqual(asked, ["bash:ask mode: every tool call is confirmed"]);
  const rs = results(crane);
  assert.match(rs[0].output, /hi/);
  assert.match(rs[1].output, /not allowed[\s\S]*denied by rule/);
  assert.equal(rs[2].ok, true);
  // act mode: the allow rule decides, no question
  crane.setMode("r", "s2", "act");
  const m2 = await fakeModel([{ tools: [{ name: "bash", args: { command: "echo act" } }] }, { text: "ok" }]);
  crane.agent("r").pool.slots[0].cfg.baseUrl = m2.url;
  const asked2: string[] = [];
  await crane.send("r", "s2", "go", { approve: async (c) => { asked2.push(c.name); return true; } });
  assert.deepEqual(asked2, []);
  await model.close(); await m2.close();
});

test("todo tool: full list + updates by id, persisted as events, shown in the prompt and surviving compaction", async () => {
  const model = await fakeModel([
    { tools: [{ name: "todo", args: { items: [{ text: "read code" }, { text: "fix bug", status: "in_progress" }, { text: "run tests" }] } }] },
    { tools: [{ name: "todo", args: { update: [{ id: "1", status: "done" }, { id: "3", status: "blocked", note: "no CI" }] } }] },
    { tools: [{ name: "todo", args: { update: [{ id: "9", status: "done" }] } }] },
    { text: "progress noted" },
    { text: "second turn" },
    { text: "SUMMARY-TODO" },
  ]);
  const { home, rolesDir } = tempHome([role(model.url)]);
  const crane = new Crane({ home, rolesDir });
  await crane.send("r", "s", "work");
  const todo = crane.state("r", "s").todo;
  assert.deepEqual(todo.map((t: any) => `${t.id}:${t.status}`), ["1:done", "2:in_progress", "3:blocked"]);
  assert.equal((todo[2] as any).note, "no CI");
  assert.match(results(crane)[2].output, /no todo item with id 9/);
  assert.match(model.requests[3].body.messages[0].content, /Your todo list[\s\S]*\[✓\] 1\. read code[\s\S]*\[→\] 2\. fix bug/);
  await crane.send("r", "s", "more");
  assert.equal((await crane.compact("r", "s")).compacted, true);
  const msgs = crane.contextFor(crane.agent("r"), "s", crane.session("r", "s"), () => {}).messages();
  assert.match(msgs[0].content, /SUMMARY-TODO[\s\S]*## Todo list[\s\S]*fix bug/);
  // a fresh process sees the same list
  assert.equal(new Crane({ home, rolesDir }).state("r", "s").todo.length, 3);
  assert.throws(() => applyTodo([], { items: [{ text: "x", status: "maybe" }] }), /status must be one of/);
  assert.throws(() => applyTodo([], {}), /give items/);
  await model.close();
});

test("a pending plan approval survives a restart and is asked again", async () => {
  const model = await fakeModel([{ tools: [{ name: "exit_plan", args: { plan: "step A" } }] }, { text: "executing" }]);
  const { home, rolesDir } = tempHome([role(model.url, { defaultMode: "plan" })]);
  const a = new Crane({ home, rolesDir });
  a.send("r", "s", "go").catch(() => {});
  await until(() => a.pendingApprovals().length === 1);
  const b = new Crane({ home, rolesDir });
  assert.deepEqual(b.recover(), [{ roleId: "r", sessionId: "s", reasked: 1, closed: false }]);
  await until(() => b.pendingApprovals().length === 1);
  const p = b.pendingApprovals()[0];
  assert.equal(p.kind, "plan");
  b.decide(p.requestId, { allow: true, mode: "ask" });
  await b.settle("r", "s");
  assert.equal(b.mode("r", "s"), "ask");
  assert.equal((b.session("r", "s").all().at(-1) as any).status, "done");
  a.cancel("r", "s");
  await model.close();
});
