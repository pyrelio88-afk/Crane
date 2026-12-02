import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { loadRoles, normalizeRole, resolveRoleInheritance, saveEditableRole, editableRole } from "../src/role.ts";
import { agentRuntime } from "../src/runtimes/agent.ts";
import type { RunInput, RuntimeEvent } from "../src/runtimes/index.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.QD_TEST_SECRET = "sk-qd-secret-value-12345";

function makeTempDir(t: TestContext, prefix = "crane-qd-") {
  const home = tmpdir() ? join(tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`) : prefix;
  mkdirSync(join(home, "roles.d"), { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, dir: join(home, "roles.d") };
}

async function setupServer(t: TestContext, definitions: any[]) {
  const dirs = tempHome(definitions);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("qd-test");
  t.after(async () => {
    const closed = new Promise<void>((done) => server.close(() => done()));
    server.closeAllConnections();
    await closed;
    await crane.close();
    await rm(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const req = (path: string, method = "GET", body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...dirs, crane, req, port, token };
}

const deferred = <T = void>() => {
  let resolve!: (v: T) => void, reject!: (e: any) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test("role inheritance: multi-level merging, distinct workspaces, cycle/depth guards, and editor round-trip", async (t) => {
  const { home, dir } = makeTempDir(t);
  const parent = {
    id: "base_dev",
    name: "Base Dev",
    persona: "You are a disciplined software engineer.",
    runtime: "agent",
    defaultMode: "plan",
    model: "strong",
    fastModel: "fast",
    tools: ["read_file", "grep"],
    delegates: ["reviewer"],
    permissions: { read: "allow", write: "ask", exec: "deny", net: "allow" },
    memory: { enabled: true, maxChars: 8000 },
    runtimeOptions: { maxSteps: 15, retryEmptyOnce: true, timeouts: { firstByteMs: 5000, idleMs: 4000 } },
    worldbook: [
      { id: "wb1", name: "Style", keys: ["style"], content: "Parent style guide.", enabled: true },
      { id: "wb2", name: "Core", keys: ["core"], content: "Core architecture.", enabled: true, always: true },
    ],
    accounts: [{ id: "a1", provider: "openai", models: { strong: "m-strong", fast: "m-fast" }, apiKeyEnv: "QD_TEST_SECRET" }],
  };
  writeFileSync(join(dir, "base_dev.json"), JSON.stringify(parent));

  // Child created via saveEditableRole omitting persona/runtime/tools/permissions/model
  const savedChild = saveEditableRole(dir, home, {
    id: "child_ts",
    name: "TypeScript Child",
    extends: "base_dev",
    permissions: { write: "allow" },
    memory: { maxChars: 4000 },
    worldbook: [
      { id: "wb1", name: "Style", keys: ["ts"], content: "Child TS style guide.", enabled: true },
      { id: "wb3", name: "TS", keys: ["typescript"], content: "Strict mode on.", enabled: true },
    ],
  });

  // Disk file preserves extends and does not copy parent's persona
  const childDisk = JSON.parse(readFileSync(join(dir, "child_ts.json"), "utf8"));
  assert.equal(childDisk.extends, "base_dev");
  assert.equal(childDisk.persona, undefined);
  assert.equal(childDisk.runtime, undefined);
  assert.deepEqual(editableRole(childDisk).extends, "base_dev");

  // Resolved child inherits & merges properly while keeping id, name, workspace distinct
  assert.equal(savedChild.role.id, "child_ts");
  assert.equal(savedChild.role.name, "TypeScript Child");
  assert.equal(savedChild.role.extends, "base_dev");
  assert.equal(savedChild.role.persona, parent.persona);
  assert.equal(savedChild.role.runtime, "agent");
  assert.equal(savedChild.role.defaultMode, "plan");
  assert.equal(savedChild.role.model, "strong");
  assert.equal(savedChild.role.fastModel, "fast");
  assert.deepEqual(savedChild.role.tools, ["read_file", "grep"]);
  assert.deepEqual(savedChild.role.delegates, ["reviewer"]);
  assert.deepEqual(savedChild.role.permissions, { read: "allow", write: "allow", exec: "deny", net: "allow" });
  assert.deepEqual(savedChild.role.memory, { enabled: true, maxChars: 4000 });
  assert.equal(savedChild.role.runtimeOptions?.retryEmptyOnce, true);
  assert.equal(savedChild.role.workspace, join(home, "workspaces", "child_ts"));
  assert.equal(savedChild.role.worldbook?.length, 3);
  assert.equal(savedChild.role.worldbook?.find((w) => w.id === "wb1")?.content, "Child TS style guide.");
  assert.equal(savedChild.role.worldbook?.find((w) => w.id === "wb2")?.content, "Core architecture.");

  // Grandchild overrides scalar fields and merges runtimeOptions.timeouts
  writeFileSync(join(dir, "grandchild.json"), JSON.stringify({
    id: "grandchild",
    name: "Grandchild",
    extends: "child_ts",
    defaultMode: "act",
    runtimeOptions: { temperature: 0.1, timeouts: { idleMs: 9000 } },
  }));
  const loaded = loadRoles(dir, home);
  const gc = loaded.find((r) => r.id === "grandchild")!;
  assert.equal(gc.defaultMode, "act");
  assert.equal(gc.persona, parent.persona);
  assert.equal(gc.runtimeOptions?.maxSteps, 15);
  assert.equal(gc.runtimeOptions?.temperature, 0.1);
  assert.deepEqual(gc.runtimeOptions?.timeouts, { firstByteMs: 5000, idleMs: 9000 });

  // Cycle detection & missing parent & max depth 5
  assert.throws(() => saveEditableRole(dir, home, { id: "bad_self", name: "Self", extends: "bad_self" }), /extend itself/);
  assert.throws(() => saveEditableRole(dir, home, { id: "bad_missing", name: "Miss", extends: "no_such_parent" }), (e: any) => e.status === 400 && /missing parent/.test(e.message));
  assert.throws(() => resolveRoleInheritance({ id: "a", name: "A", extends: "b" }, (id) => ({ id, name: id, extends: id === "b" ? "a" : "b" })), (e: any) => e.status === 400 && /cycle/.test(e.message));

  const chainMap = new Map<string, any>();
  chainMap.set("r0", { id: "r0", name: "R0", persona: "p", runtime: "chat", accounts: [] });
  for (let i = 1; i <= 6; i++) chainMap.set(`r${i}`, { id: `r${i}`, name: `R${i}`, extends: `r${i - 1}` });
  assert.equal(resolveRoleInheritance(chainMap.get("r5"), (id) => chainMap.get(id)).persona, "p");
  assert.throws(() => resolveRoleInheritance(chainMap.get("r6"), (id) => chainMap.get(id)), (e: any) => e.status === 400 && /maximum depth/.test(e.message));

  // Role API round-trip for inheritance + parent update propagation
  const api = await setupServer(t, [parent]);
  const created = await api.req("/roles", "POST", { id: "api_child", name: "API Child", extends: "base_dev" });
  assert.equal(created.status, 201, await created.clone().text());
  const createdJson = await created.json();
  assert.equal(createdJson.extends, "base_dev");
  assert.equal(createdJson.persona, parent.persona);
  const patchedParent = await api.req("/roles/base_dev/config", "PATCH", { persona: "Updated parent persona." });
  assert.equal(patchedParent.status, 200);
  const rolesAfter = await (await api.req("/roles")).json();
  assert.equal(rolesAfter.find((r: any) => r.id === "api_child").persona, "Updated parent persona.");
});

test("scriptTools validation, exec gate approval, CRANE_TOOL_ARGS, and remoteServer metadata", async (t) => {
  const { home, dir } = makeTempDir(t);
  const base = { id: "r", name: "R", persona: "p", runtime: "agent", accounts: [] };

  // remoteServer validation
  assert.throws(() => normalizeRole({ ...base, remoteServer: { url: "ftp://example.com" } }, dir, home), /http\(s\) URL without credentials/);
  assert.throws(() => normalizeRole({ ...base, remoteServer: { url: "https://user:pass@example.com" } }, dir, home), /without credentials/);
  assert.throws(() => normalizeRole({ ...base, remoteServer: { url: "https://example.com", label: "x".repeat(121) } }, dir, home), /120/);
  assert.throws(() => normalizeRole({ ...base, remoteServer: { url: "https://example.com", mode: "push" } }, dir, home), /mirror.*delegate/);

  // scriptTools validation
  assert.throws(() => normalizeRole({ ...base, scriptTools: [{ name: "Bad-Name", description: "d", command: "echo 1" }] }, dir, home), /scriptTool\.name/);
  assert.throws(() => normalizeRole({ ...base, scriptTools: [{ name: "bash", description: "d", command: "echo 1" }] }, dir, home), /collides with built-in/);
  assert.throws(() => normalizeRole({ ...base, scriptTools: [{ name: "read_file", description: "d", command: "echo 1" }] }, dir, home), /collides with built-in/);
  assert.throws(() => normalizeRole({ ...base, scriptTools: [{ name: "ok_tool", description: "", command: "echo 1" }] }, dir, home), /description/);
  assert.throws(() => normalizeRole({ ...base, scriptTools: Array.from({ length: 33 }, (_, i) => ({ name: `tool_${i}`, description: "d", command: "echo 1" })) }, dir, home), /at most 32/);

  const probeScript = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("console.log('ROLE=' + process.env.CRANE_ROLE + ' ARGS=' + process.env.CRANE_TOOL_ARGS + ' HAS_QD=' + Boolean(process.env.QD_TEST_SECRET))")}`;
  const model = await fakeModel([
    { tools: [{ name: "custom_probe", args: { target: "alpha", count: 2 } }] },
    { text: "probe finished" },
  ]);
  const api = await setupServer(t, [{
    ...base,
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "QD_TEST_SECRET" }],
    permissions: { read: "allow", write: "ask", exec: "ask", net: "allow" },
    remoteServer: { url: "https://crane.example.com/node", label: "Studio Node", mode: "delegate" },
    scriptTools: [{ name: "custom_probe", description: "Run workspace probe", command: probeScript }],
  }]);

  const roleList = await (await api.req("/roles")).json();
  assert.deepEqual(roleList[0].remoteServer, { url: "https://crane.example.com/node", label: "Studio Node", mode: "delegate" });
  assert.ok(roleList[0].tools.some((x: any) => x.name === "custom_probe" && x.risk === "exec"));

  const asked: { name: string; risk: string }[] = [];
  const reply = await api.crane.send("r", "s1", "run probe", {
    approve: async (call, risk) => { asked.push({ name: call.name, risk }); return true; },
  });
  assert.equal(reply, "probe finished");
  assert.deepEqual(asked, [{ name: "custom_probe", risk: "exec" }]);
  const tr = api.crane.session("r", "s1").all().find((e: any) => e.type === "tool_result") as any;
  assert.equal(tr.ok, true);
  assert.match(tr.output, /ROLE=r/);
  assert.match(tr.output, /"target":"alpha"/);
  assert.match(tr.output, /"count":2/);
  assert.match(tr.output, /HAS_QD=false/);
  assert.doesNotMatch(tr.output, /sk-qd-secret-value-12345/);
  await model.close();
});

test("session fork: upToEventId cutoff, clean open-turn sealing, and isolated branching", async (t) => {
  const model = await fakeModel([
    { tools: [{ name: "list_dir", args: {} }] },
    { text: "turn 1 done" },
    { text: "turn 2 original" },
    { text: "turn 2 forked" },
  ]);
  const api = await setupServer(t, [{
    id: "r", name: "R", persona: "p", runtime: "agent",
    permissions: { read: "allow", write: "ask", exec: "ask", net: "allow" },
    snapshots: { enabled: false },
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "QD_TEST_SECRET" }],
  }]);

  const { id: sid } = await (await api.req("/roles/r/sessions", "POST")).json();
  await api.crane.send("r", sid, "first question");
  const done1 = api.crane.session("r", sid).latest("done")!;
  await api.crane.send("r", sid, "second question");
  const origBeforeCount = api.crane.session("r", sid).all().length;

  // Invalid fork requests
  assert.equal((await api.req(`/roles/r/sessions/missing-sid/fork`, "POST", {})).status, 404);
  assert.equal((await api.req(`/roles/r/sessions/${sid}/fork`, "POST", { upToEventId: 99999 })).status, 400);

  // Fork at Turn 1 done boundary
  const forkRes = await api.req(`/roles/r/sessions/${sid}/fork`, "POST", { upToEventId: done1.id });
  assert.equal(forkRes.status, 201);
  const forked = await forkRes.json();
  assert.equal(forked.forkedFrom, sid);
  assert.equal(forked.upToEventId, done1.id);
  assert.ok(forked.id !== sid);

  const forkEvents = api.crane.session("r", forked.id).all();
  assert.equal(forkEvents.at(-1)!.type, "forked");
  assert.ok(forkEvents.some((e: any) => e.type === "user" && e.text === "first question"));
  assert.ok(!forkEvents.some((e: any) => e.type === "user" && e.text === "second question"));

  // Continue forked session independently without modifying original
  const branchReply = await api.crane.send("r", forked.id, "branched question");
  assert.equal(branchReply, "turn 2 forked");
  assert.equal(api.crane.session("r", sid).all().length, origBeforeCount);
  assert.ok(api.crane.session("r", forked.id).all().some((e: any) => e.type === "user" && e.text === "branched question"));

  // Fork mid-turn right after tool_call (before tool_result) -> seals open turn cleanly
  const tcEvent = api.crane.session("r", sid).all().find((e: any) => e.type === "tool_call")!;
  const midForkRes = await api.req(`/roles/r/sessions/${sid}/fork`, "POST", { upToEventId: tcEvent.id });
  assert.equal(midForkRes.status, 201);
  const midFork = await midForkRes.json();
  const midLog = api.crane.session("r", midFork.id);
  assert.equal(midLog.openTurn(), null);
  const midMsgs = midLog.messages();
  assert.ok(midMsgs.some((m) => m.role === "tool" && /interrupted/.test(m.content)));
  assert.ok(api.crane.audit.entries().some((e) => e.kind === "session_forked" && e.data.toSessionId === midFork.id));
  await model.close();
});

test("turn queue / steer: mid-turn steer, post-turn queue, DELETE queue item, cancel clearing, and model_switched trace", async (t) => {
  const model = await fakeModel([
    { tools: [{ name: "hold_tool", args: {} }] },
    { text: "steered turn 1 done" },
    { text: "queued turn 2 done" },
    { text: "idle turn 3 done" },
  ]);
  const api = await setupServer(t, [{
    id: "r", name: "R", persona: "p", runtime: "agent", model: "main",
    permissions: { read: "allow", write: "allow", exec: "allow", net: "allow" },
    snapshots: { enabled: false },
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, models: { main: "m-main", fast: "m-fast" }, apiKeyEnv: "QD_TEST_SECRET" }],
  }]);

  const entered = deferred(), release = deferred<string>();
  const agent = api.crane.agent("r");
  const origTools = agent.tools;
  Object.defineProperty(agent, "tools", {
    configurable: true,
    get: () => [
      ...origTools,
      {
        name: "hold_tool",
        description: "Hold until test enqueues steer/queue messages",
        risk: "read",
        parameters: { type: "object" },
        run: async () => { entered.resolve(); return await release.promise; },
      },
    ],
  });

  const sid = "q-session";
  const turn1 = api.crane.startTurn("r", sid, { text: "initial task" });
  await entered.promise;

  // Enqueue 1 mid-turn steer, 1 post-turn queued item (with model override), and 1 deletable item
  const q1 = await (await api.req(`/roles/r/sessions/${sid}/queue`, "POST", { text: "mid-turn steer!", steer: true })).json();
  assert.equal(q1.queued, true);
  assert.equal(q1.mode, "steer");
  assert.equal(q1.position, 1);

  const q2 = await (await api.req(`/roles/r/sessions/${sid}/queue`, "POST", { text: "post-turn queued!", steer: false, model: "fast" })).json();
  assert.equal(q2.queued, true);
  assert.equal(q2.mode, "queue");
  assert.equal(q2.position, 2);

  const q3 = await (await api.req(`/roles/r/sessions/${sid}/queue`, "POST", { text: "delete me", steer: false })).json();
  assert.equal(q3.position, 3);

  const listBefore = await (await api.req(`/roles/r/sessions/${sid}/queue`)).json();
  assert.equal(listBefore.count, 3);
  const stateBefore = await (await api.req(`/roles/r/sessions/${sid}/state`)).json();
  assert.equal(stateBefore.queued.count, 3);
  assert.equal(stateBefore.queued.items.length, 3);

  // Delete q3
  const delRes = await api.req(`/roles/r/sessions/${sid}/queue/${q3.queueId}`, "DELETE");
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).count, 2);

  // Let step 1 finish -> step 2 drains steer (q1), then after turn 1 completes turn 2 runs q2 with model="fast"
  release.resolve("tool ok");
  assert.equal(await turn1.promise, "steered turn 1 done");
  await api.crane.settle("r", sid);

  // Check step 2 model request included mid-turn steer text!
  const step2Msgs = model.requests[1].body.messages;
  assert.ok(step2Msgs.some((m: any) => m.role === "user" && m.content === "mid-turn steer!"));
  // Check turn 2 model request used fast model ("m-fast") and logged model_switched before user event
  assert.equal(model.requests[2].body.model, "m-fast");
  const events = api.crane.session("r", sid).all();
  const swIdx = events.findIndex((e: any) => e.type === "model_switched");
  assert.ok(swIdx > 0);
  const sw = events[swIdx] as any;
  assert.equal(sw.to, "fast");
  assert.equal(sw.by, "turn");
  assert.equal((events[swIdx + 1] as any).type, "user");
  assert.equal((events[swIdx + 1] as any).text, "post-turn queued!");
  assert.ok(!events.some((e: any) => e.type === "user" && e.text === "delete me"));

  // Calling POST /queue when idle starts immediately
  const idleRes = await (await api.req(`/roles/r/sessions/${sid}/queue`, "POST", { text: "idle immediate" })).json();
  assert.equal(idleRes.started, true);
  assert.equal(idleRes.queueId, null);
  await api.crane.settle("r", sid);

  // cancel() clears pending queue items
  const hold2 = deferred(), rel2 = deferred<string>();
  Object.defineProperty(agent, "tools", {
    configurable: true,
    get: () => [
      ...origTools,
      {
        name: "hold_tool",
        description: "Hold again",
        risk: "read",
        parameters: { type: "object" },
        run: async () => { hold2.resolve(); return await rel2.promise; },
      },
    ],
  });
  const m2 = await fakeModel([{ tools: [{ name: "hold_tool", args: {} }] }, { text: "should not run" }]);
  agent.pool.slots[0].cfg.baseUrl = m2.url;
  const tCancel = api.crane.startTurn("r", "cancel-sid", { text: "start" });
  await hold2.promise;
  await api.req(`/roles/r/sessions/cancel-sid/queue`, "POST", { text: "never runs", steer: false });
  assert.equal(api.crane.getQueue("r", "cancel-sid").length, 1);
  assert.equal(api.crane.cancel("r", "cancel-sid"), true);
  rel2.resolve("aborted");
  await tCancel.promise;
  assert.equal(api.crane.getQueue("r", "cancel-sid").length, 0);
  assert.equal(m2.requests.length, 1);

  await model.close();
  await m2.close();
});

test("retryEmptyOnce: retries once when model returns empty text with zero tool calls", async () => {
  let calls = 0;
  const statuses: string[] = [];
  const baseInput = (retryEmptyOnce: boolean): RunInput => ({
    role: {
      id: "r", name: "R", persona: "p", runtime: "agent", accounts: [],
      memory: { enabled: false }, runtimeOptions: { maxSteps: 5, retryEmptyOnce },
    },
    memory: { notes: () => "" } as any,
    pool: {
      complete: async () => {
        calls++;
        return calls === 1
          ? { text: "   ", toolCalls: [], stop: "end" }
          : { text: "retried answer", toolCalls: [], stop: "end" };
      },
    } as any,
    context: { maybeCompact: async () => false, messages: () => [{ role: "user", content: "hi" }] } as any,
    tools: [],
    emit: (e: RuntimeEvent) => { if (e.type === "status") statuses.push(e.text); },
    gate: async () => ({ allow: true }),
  });

  const out = await agentRuntime(baseInput(true));
  assert.equal(out, "retried answer");
  assert.equal(calls, 2);
  assert.ok(statuses.includes("retrying empty model response"));

  calls = 0;
  statuses.length = 0;
  // RB3 / BL-12: without the retry, an empty reply (no text, no tool call) fails the turn instead of ending it "done" with "   ".
  await assert.rejects(agentRuntime(baseInput(false)), (e: any) => e?.name === "EmptyReplyError" && /空回复/.test(e.message));
  assert.equal(calls, 1);
  assert.ok(!statuses.includes("retrying empty model response"));
});

test("POST /api/roles/:id/eval: dry-run boundary bench without mutating MEMORY.md or creating sessions", async (t) => {
  const model = await fakeModel([{ text: "eval probe ok" }]);
  const api = await setupServer(t, [
    {
      id: "parent_eval",
      name: "Parent Eval",
      persona: "Base boundary rules.",
      runtime: "agent",
      tools: ["read_file", "bash"],
      permissions: { read: "allow", write: "ask", exec: "ask", net: "deny" },
      network: { mode: "allowlist", allow: ["api.example.com"] },
      accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "QD_TEST_SECRET" }],
      worldbook: [
        { id: "always_wb", name: "Always Rule", keys: [], content: "Always present.", enabled: true, always: true },
        { id: "kw_wb", name: "Moon Rule", keys: ["moon"], content: "Moon protocol.", enabled: true },
        { id: "off_wb", name: "Disabled", keys: ["moon"], content: "Off.", enabled: false },
      ],
    },
    {
      id: "child_eval",
      name: "Child Eval",
      extends: "parent_eval",
    },
  ]);

  const memPath = api.crane.agent("child_eval").memory.notesPath;
  const sessionsDir = join(api.crane.agent("child_eval").memory.dir, "sessions");
  assert.equal(existsSync(memPath), false);
  assert.deepEqual(readdirSync(sessionsDir), []);

  // Validation: >10 prompts or empty prompts rejected
  assert.equal((await api.req("/roles/child_eval/eval", "POST", { prompts: [] })).status, 400);
  assert.equal((await api.req("/roles/child_eval/eval", "POST", { prompts: Array(11).fill("hi") })).status, 400);

  // Dry run with custom prompts
  const dryRes = await api.req("/roles/child_eval/eval", "POST", {
    prompts: ["hello world", "tell me about the MOON"],
  });
  assert.equal(dryRes.status, 200);
  const dry = await dryRes.json();
  assert.equal(dry.roleId, "child_eval");
  assert.equal(dry.extends, "parent_eval");
  assert.ok(dry.systemPromptChars > 0);
  assert.ok(dry.estimatedTokens > 0);
  assert.equal(dry.bashCanReachNetwork, true);
  assert.equal(dry.permissions.exec, "ask");
  assert.equal(dry.permissions.net, "deny");
  assert.deepEqual(dry.probes[0].matchedWorldbook.map((w: any) => w.id), ["always_wb"]);
  assert.deepEqual(dry.probes[1].matchedWorldbook.map((w: any) => w.id), ["always_wb", "kw_wb"]);
  assert.equal(model.requests.length, 0, "dry run makes zero model calls");

  // Live model check
  const liveRes = await api.req("/roles/child_eval/eval", "POST", {
    prompts: ["boundary check"],
    liveModel: true,
  });
  assert.equal(liveRes.status, 200);
  const live = await liveRes.json();
  assert.equal(live.probes[0].liveReply.ok, true);
  assert.equal(live.probes[0].liveReply.text, "eval probe ok");
  assert.equal(model.requests.length, 1);

  // Neither dry-run nor liveModel mutates MEMORY.md or creates session files
  assert.equal(existsSync(memPath), false);
  assert.deepEqual(readdirSync(sessionsDir), []);
  await model.close();
});
