import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { normalizeRole } from "../src/role.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.CRANE_DELEGATION_PARENT_KEY = "test-parent-key";
process.env.CRANE_DELEGATION_CHILD_KEY = "test-child-key";

const account = (env: string, baseUrl: string) => ({ id: env, provider: "openai", model: "test-model", apiKeyEnv: env, baseUrl });
const role = (id: string, baseUrl: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, persona: `PERSONA-${id}`, runtime: "agent",
  accounts: [account(id === "builder" ? "CRANE_DELEGATION_PARENT_KEY" : "CRANE_DELEGATION_CHILD_KEY", baseUrl)],
  tools: [], permissions: { exec: "allow" }, ...extra,
});

test("task delegates into a clean target-role session and returns only its final answer", async () => {
  const model = await fakeModel([
    { tools: [{ name: "task", args: { role: "researcher", prompt: "Find and summarize the key issue." } }] },
    { text: "The independent finding is that retries must stop after the first emitted token." },
    { text: "I used the researcher's report and finished." },
  ]);
  const { home, rolesDir } = tempHome([
    role("builder", model.url, { tools: ["task"], delegates: ["researcher"] }),
    role("researcher", model.url, { description: "Careful independent reviewer", tools: [] }),
  ]);
  const crane = new Crane({ home, rolesDir });
  const results: any[] = [];
  const final = await crane.send("builder", "parent-session", "Review retry behavior", {
    emit: (event) => { if (event.type === "tool_result") results.push(event); },
  });

  assert.equal(final, "I used the researcher's report and finished.");
  assert.deepEqual(model.requests.map((r) => r.headers.authorization), [
    "Bearer test-parent-key", "Bearer test-child-key", "Bearer test-parent-key",
  ], "each role selects credentials from its own account pool");
  assert.match(model.requests[1].body.messages[0].content, /PERSONA-researcher/);
  assert.match(model.requests[1].body.messages.at(-1).content, /Find and summarize the key issue/);
  const childSession = crane.sessions("researcher")[0];
  assert.ok(childSession, "the child's conversation is stored separately");
  assert.notEqual(childSession.id, "parent-session");
  assert.equal(crane.agent("builder").memory.sessionIds().length, 1);
  assert.equal(crane.agent("researcher").memory.sessionIds().length, 1);
  assert.match(results[0].output, new RegExp(`independent session ${childSession.id}`));
  assert.match(results[0].output, /independent finding/);
  assert.ok(!results[0].output.includes("PERSONA-researcher"), "the parent gets the report, not the child's system prompt");
  await model.close();
});

test("delegation enforces the parent's explicit target allowlist", async () => {
  const model = await fakeModel([
    { tools: [{ name: "task", args: { role: "researcher", prompt: "Try an unauthorized target." } }] },
    { text: "The request was refused." },
  ]);
  const { home, rolesDir } = tempHome([
    role("builder", model.url, { tools: ["task"], delegates: ["writer"] }),
    role("researcher", model.url),
    role("writer", model.url),
  ]);
  const crane = new Crane({ home, rolesDir });
  const results: any[] = [];
  await crane.send("builder", "parent", "Delegate", { emit: (event) => { if (event.type === "tool_result") results.push(event); } });
  assert.match(results[0].output, /not allowed to delegate to researcher/);
  assert.equal(crane.sessions("researcher").length, 0);
  assert.equal(model.requests.length, 2, "no model request was made on behalf of the unauthorized role");
  await model.close();
});

test("delegation refuses cycles and keeps nested work in the target role's own session", async () => {
  const model = await fakeModel([
    { tools: [{ name: "task", args: { role: "worker", prompt: "Ask the worker to report back." } }] },
    { tools: [{ name: "task", args: { role: "builder", prompt: "Try to return to the ancestor." } }] },
    { text: "The cycle was blocked." },
    { text: "Completed without a recursive run." },
  ]);
  const { home, rolesDir } = tempHome([
    role("builder", model.url, { tools: ["task"], delegates: ["worker"] }),
    role("worker", model.url, { tools: ["task"], delegates: ["builder"] }),
  ]);
  const crane = new Crane({ home, rolesDir });
  const final = await crane.send("builder", "parent", "Start a nested task");
  assert.equal(final, "Completed without a recursive run.");
  assert.equal(model.requests.length, 4, "the ancestor role is never started recursively");
  assert.equal(crane.sessions("builder").length, 1);
  assert.equal(crane.sessions("worker").length, 1);
  const workerSession = crane.session("worker", crane.sessions("worker")[0].id);
  assert.ok(workerSession.all().some((e: any) => e.type === "tool_result" && /delegation cycle refused/.test(e.output)));
  await model.close();
});

test("the shared task-tree budget prevents fan-out from multiplying at nested roles", async () => {
  const script: any[] = [];
  for (let i = 1; i <= 8; i++) {
    script.push({ tools: [{ name: "task", args: { role: "worker", prompt: `task ${i}` } }] });
    script.push({ text: `child ${i} done` });
  }
  script.push({ tools: [{ name: "task", args: { role: "worker", prompt: "task 9 must not start" } }] });
  script.push({ text: "Stopped after reaching the tree budget." });
  const model = await fakeModel(script);
  const { home, rolesDir } = tempHome([
    role("builder", model.url, { tools: ["task"], delegates: ["worker"] }),
    role("worker", model.url),
  ]);
  const crane = new Crane({ home, rolesDir });
  const results: any[] = [];
  await crane.send("builder", "parent", "Run several independent tasks", {
    emit: (event) => { if (event.type === "tool_result") results.push(event); },
  });
  assert.equal(crane.sessions("worker").length, 8);
  assert.equal(results.length, 9);
  assert.match(results[8].output, /delegation limit reached \(8 child tasks in this task tree\)/);
  assert.equal(model.requests.length, 18, "the ninth child never consumes a model request");
  await model.close();
});

test("delegates role configuration validates ids, duplicates, wildcard and self-delegation", () => {
  const base = { id: "builder", name: "Builder", persona: "Builder", runtime: "agent", accounts: [] };
  assert.throws(() => normalizeRole({ ...base, delegates: ["bad id"] }, ".", "/tmp/crane-delegation-role-test"), /valid role ids/);
  assert.throws(() => normalizeRole({ ...base, delegates: ["worker", "WORKER"] }, ".", "/tmp/crane-delegation-role-test"), /duplicate role ids/);
  assert.throws(() => normalizeRole({ ...base, delegates: ["builder"] }, ".", "/tmp/crane-delegation-role-test"), /cannot delegate to itself/);
  assert.throws(() => normalizeRole({ ...base, delegates: ["*", "worker"] }, ".", "/tmp/crane-delegation-role-test"), /cannot be combined/);
});
