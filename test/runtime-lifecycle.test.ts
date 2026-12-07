import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, readFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Crane, RUNTIMES, type ApprovalAnswer } from "../src/engine.ts";
import { SessionLog } from "../src/session.ts";
import type { Runtime, RunInput } from "../src/runtimes/index.ts";
import type { ToolSpec } from "../src/types.ts";
import { fakeModel, tempHome } from "./helpers.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function promptly<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("lifecycle did not settle")), 2000);
    })]);
  } finally { clearTimeout(timer!); }
}

let runtimeId = 0;
function fixture(t: TestContext, opts: { runtime?: Runtime; url?: string; role?: Record<string, unknown> } = {}) {
  const config = tempHome([{
    id: "r", name: "R", persona: "fixture", runtime: "agent", tools: ["list_dir", "write_file"],
    accounts: [{ id: "local", provider: "openai", baseUrl: opts.url ?? "http://127.0.0.1:9/v1", model: "fixture", apiKey: "sk-lifecycle-fixture" }],
    permissions: { read: "allow", write: "ask", exec: "ask", net: "ask" },
    snapshots: { enabled: false }, projectInstructions: false, skills: [], ...opts.role,
  }]);
  const crane = new Crane(config);
  if (opts.runtime) {
    const id = `lifecycle-${++runtimeId}`;
    RUNTIMES[id] = opts.runtime;
    crane.agent("r").role.runtime = id as any;
    t.after(() => { delete RUNTIMES[id]; });
  }
  t.after(() => crane.close());
  return crane;
}
function assertReleased(crane: Crane, outer?: AbortSignal, internal?: AbortSignal) {
  const log = crane.session("r", "s");
  assert.equal(crane.isRunning("r", "s"), false);
  assert.equal(log.running, false);
  assert.equal((log as any).subs.size, 0);
  assert.equal(crane.pendingApprovals().length, 0);
  if (outer) assert.equal(getEventListeners(outer, "abort").length, 0);
  if (internal) assert.equal(getEventListeners(internal, "abort").length, 0);
}
function assertNoGrants(crane: Crane) {
  assert.deepEqual((crane as any).sessionRules.get("r/s") ?? [], []);
  assert.deepEqual(crane.agent("r").rulesFile.load(), []);
  assert.equal(existsSync(crane.agent("r").rulesFile.path), false);
  assert.equal(existsSync(join(crane.agent("r").role.workspace!, "never.txt")), false);
}
const writeCall = { name: "write_file", args: { path: "never.txt", content: "must not run" } };

test("ownership precedes setup broadcasts, interrupted-turn closure and the single terminal event", async (t) => {
  for (const interrupted of [false, true]) await t.test(String(interrupted), async (t) => {
    const crane = fixture(t, { role: { greeting: "hello" }, runtime: async ({ emit }) => {
      emit({ type: "done", text: "premature terminal", status: "done" });
      emit({ type: "assistant", text: "answer" });
      return "answer";
    } });
    const log = crane.session("r", "s");
    if (interrupted) log.append({ type: "user", text: "old unfinished turn" });
    const attempts: { type: string; running: boolean; status?: number }[] = [];
    const unsub = log.subscribe((e) => {
      const attempt = { type: e.type, running: crane.isRunning("r", "s"), status: undefined as number | undefined };
      try { crane.startTurn("r", "s", { text: "reentrant" }).promise.catch(() => {}); }
      catch (error: any) { attempt.status = error.status; }
      attempts.push(attempt);
    }, log.lastId);
    const turn = crane.startTurn("r", "s", { text: "new" });
    assert.equal(typeof turn.firstEventId, "number");
    assert.equal(await turn.promise, "answer");
    unsub();
    assert.ok(attempts.some(e => e.type === "user"));
    assert.ok(attempts.some(e => e.type === "done"));
    assert.ok(attempts.every(e => e.running && e.status === 409), JSON.stringify(attempts));
    assert.equal(log.all().filter(e => e.type === "done").length, interrupted ? 2 : 1);
    assert.ok(!log.all().some(e => e.type === "user" && e.text === "reentrant"));
    assertReleased(crane);
    assert.equal(await crane.send("r", "s", "next"), "answer");
  });
});

test("pre-aborted signals make zero model, MCP or checkpoint calls and write no user", async (t) => {
  const model = await fakeModel([{ text: "must not be requested" }]);
  t.after(model.close);
  const crane = fixture(t, { url: model.url, role: { greeting: "hello" } });
  const startMcp = t.mock.method(crane.agent("r").mcp, "ensureStarted");
  const checkpoint = t.mock.method(crane.agent("r").snapshots, "checkpoint");
  const ac = new AbortController();
  ac.abort();
  const seen: string[] = [];
  const turn = crane.startTurn("r", "s", { text: "no user" }, { signal: ac.signal, emit: e => { seen.push(e.type); } });
  assert.equal(await turn.promise, "");
  assert.equal(model.requests.length, 0);
  assert.equal(startMcp.mock.callCount(), 0);
  assert.equal(checkpoint.mock.callCount(), 0);
  assert.deepEqual(crane.session("r", "s").messages(), []);
  assert.equal(crane.session("r", "s").latest("done")?.status, "cancelled");
  assert.equal(seen.filter(type => type === "done").length, 1);
  assertReleased(crane, ac.signal);
});

test("cancel keeps ownership until a non-cooperative runtime ends and fences its late callbacks", async (t) => {
  const started = deferred<RunInput>(), release = deferred<string>();
  const nextStarted = deferred<RunInput>(), nextRelease = deferred<string>();
  let runs = 0;
  const crane = fixture(t, { runtime: async (input) => {
    const next = ++runs === 2;
    (next ? nextStarted : started).resolve(input);
    return (next ? nextRelease : release).promise;
  } });
  const outer = new AbortController();
  const turn = crane.startTurn("r", "s", { text: "first" }, { signal: outer.signal, emit: () => {} });
  const old = await promptly(started.promise);
  outer.abort();
  await tick();
  assert.equal(crane.isRunning("r", "s"), true);
  assert.throws(() => crane.startTurn("r", "s", { text: "overlap" }), { status: 409 });
  assert.equal(crane.session("r", "s").latest("done"), undefined);
  release.resolve("ignored after cancel");
  assert.equal(await promptly(turn.promise), "");
  assert.equal(crane.session("r", "s").latest("done")?.status, "cancelled");
  assertReleased(crane, outer.signal, old.signal);

  const next = crane.startTurn("r", "s", { text: "second" });
  await promptly(nextStarted.promise);
  const before = [...crane.session("r", "s").all()];
  old.emit({ type: "assistant", text: "stale" });
  old.emit({ type: "delta", text: "stale partial" });
  old.emit({ type: "done", text: "duplicate", status: "done" });
  assert.throws(() => old.hooks!.setTodo([]), { name: "AbortError" });
  assert.equal((await old.gate({ id: "old", ...writeCall }, crane.agent("r").tools.find(t => t.name === "write_file")!)).allow, false);
  assert.deepEqual(crane.session("r", "s").all(), before);
  assert.equal(crane.session("r", "s").partialText, "");
  nextRelease.resolve("second answer");
  await next.promise;
  assert.equal(crane.session("r", "s").all().filter(e => e.type === "done").length, 2);
  assertReleased(crane);
});

test("agent waits for an abort-ignoring provider and never runs its late tool calls", async (t) => {
  const crane = fixture(t);
  const entered = deferred(), release = deferred();
  const complete = t.mock.method(crane.agent("r").pool, "complete", async () => {
    entered.resolve();
    await release.promise;
    return { text: "late reply", toolCalls: [{ id: "late", ...writeCall }] };
  });
  const turn = crane.startTurn("r", "s", { text: "go" });
  await promptly(entered.promise);
  crane.cancel("r", "s");
  assert.throws(() => crane.startTurn("r", "s", { text: "overlap" }), { status: 409 });
  await tick();
  assert.equal(crane.session("r", "s").latest("done"), undefined);
  release.resolve();
  await promptly(turn.promise);
  assert.equal(complete.mock.callCount(), 1);
  assert.equal(crane.session("r", "s").latest("assistant"), undefined);
  assert.equal(crane.session("r", "s").latest("tool_call"), undefined);
  assertNoGrants(crane);
  assertReleased(crane);
});

test("agent waits for a running tool, fills every unanswered call once and executes no later tool", async (t) => {
  const model = await fakeModel([{ text: "complete assistant", tools: [{ name: "block", args: {} }, { name: "never", args: {} }] }]);
  t.after(model.close);
  const crane = fixture(t, { url: model.url });
  const entered = deferred(), release = deferred();
  let never = 0;
  const specs: ToolSpec[] = [
    { name: "block", risk: "read", description: "controlled", parameters: {}, run: async () => { entered.resolve(); await release.promise; return "late result"; } },
    { name: "never", risk: "read", description: "never", parameters: {}, run: async () => { never++; return "bad"; } },
  ];
  Object.defineProperty(crane.agent("r"), "tools", { get: () => specs });
  const turn = crane.startTurn("r", "s", { text: "go" });
  await promptly(entered.promise);
  crane.cancel("r", "s");
  await tick();
  assert.equal(crane.isRunning("r", "s"), true);
  assert.throws(() => crane.startTurn("r", "s", { text: "overlap" }), { status: 409 });
  release.resolve();
  await promptly(turn.promise);
  const log = crane.session("r", "s");
  const results = log.all().filter(e => e.type === "tool_result");
  assert.equal(results.length, 2);
  assert.equal(new Set(results.map(e => e.callId)).size, 2);
  assert.ok(results.every(e => !e.ok && /cancelled/.test(e.output)));
  assert.equal(log.all().filter(e => e.type === "assistant").length, 1, "completed assistant is not duplicated as partial");
  assert.equal(never, 0);
  assert.equal(model.requests.length, 1);
  assert.equal(log.latest("done")?.status, "cancelled");
  assertReleased(crane);
});

test("pending in-process approval cancels promptly; late session/always answers and rejection cannot grant", async (t) => {
  for (const late of ["pending", "session", "always", "reject"] as const) await t.test(late, async (t) => {
    const model = await fakeModel([{ tools: [writeCall] }]);
    t.after(model.close);
    const crane = fixture(t, { url: model.url });
    const entered = deferred(), decision = deferred<ApprovalAnswer>();
    const outer = new AbortController();
    const turn = crane.startTurn("r", "s", { text: "go" }, {
      signal: outer.signal, emit: () => {}, approve: () => { entered.resolve(); return decision.promise; },
    });
    await promptly(entered.promise);
    const signal: AbortSignal = (crane as any).turns.get("r/s").ac.signal;
    assert.equal(getEventListeners(signal, "abort").length, 1);
    assert.equal(crane.cancel("r", "s"), true);
    assert.equal(await promptly(turn.promise), "");
    const before = [...crane.session("r", "s").all()];
    if (late === "reject") decision.reject(new Error("late approval rejection"));
    else if (late !== "pending") decision.resolve({ allow: true, scope: late });
    await tick();
    assert.deepEqual(crane.session("r", "s").all(), before);
    assertNoGrants(crane);
    assert.equal(model.requests.length, 1);
    assert.equal(crane.session("r", "s").latest("approval_decision")?.allow, false);
    assert.equal(crane.session("r", "s").latest("tool_result")?.ok, false);
    assert.equal(crane.session("r", "s").latest("done")?.status, "cancelled");
    assertReleased(crane, outer.signal, signal);
  });
});

test("approval_decision subscribers may cancel before session/always grants are written", async (t) => {
  for (const scope of ["session", "always"] as const) await t.test(scope, async (t) => {
    const model = await fakeModel([{ tools: [writeCall] }]);
    t.after(model.close);
    const crane = fixture(t, { url: model.url });
    await crane.send("r", "s", "go", {
      approve: async () => ({ allow: true, scope }),
      emit: e => { if (e.type === "approval_decision") crane.cancel("r", "s"); },
    });
    assertNoGrants(crane);
    assert.equal(crane.session("r", "s").latest("done")?.status, "cancelled");
    assertReleased(crane);
  });
});

test("web approvals can be decided synchronously during broadcast and remove abort listeners", async (t) => {
  let signal: AbortSignal | undefined;
  const crane = fixture(t, { runtime: async (input) => {
    signal = input.signal;
    const tool = input.tools.find(t => t.name === "write_file")!;
    for (let i = 0; i < 12; i++) {
      assert.equal((await input.gate({ id: String(i), ...writeCall }, tool)).allow, false);
      assert.equal(getEventListeners(signal!, "abort").length, 0);
    }
    return "declined";
  } });
  const answered: boolean[] = [];
  await crane.send("r", "s", "go", { emit: e => {
    if (e.type === "approval") answered.push(crane.decide(e.requestId, { allow: false }));
  } });
  assert.deepEqual(answered, Array(12).fill(true));
  assertReleased(crane, undefined, signal);
});

test("throwing subscribers do not break completion or leak turn subscriptions", async (t) => {
  const crane = fixture(t, { runtime: async ({ emit }) => { emit({ type: "assistant", text: "ok" }); return "ok"; } });
  const outer = new AbortController();
  const types: string[] = [];
  assert.equal(await crane.send("r", "s", "go", { signal: outer.signal, emit: e => {
    types.push(e.type);
    throw new Error("broken subscriber");
  } }), "ok");
  assert.equal(types.filter(type => type === "done").length, 1);
  assertReleased(crane, outer.signal);
  assert.equal(await crane.send("r", "s", "next"), "ok");
});

test("failed user/error/done appends release ownership, subscriptions and outer signal listeners", async (t) => {
  for (const failType of ["user", "error", "done"]) await t.test(failType, async (t) => {
    let captured: RunInput | undefined;
    const crane = fixture(t, { runtime: async (input) => {
      captured = input;
      if (failType === "error") throw new Error("runtime failure");
      input.emit({ type: "assistant", text: "ok" });
      return "ok";
    } });
    const log = crane.session("r", "s");
    const realAppend = fs.appendFileSync;
    let failures = 0;
    const mock = t.mock.method(fs, "appendFileSync", (path: any, data: any, options: any) => {
      if (path === log.path && JSON.parse(String(data)).type === failType) {
        failures++;
        throw new Error("injected write failure");
      }
      return realAppend(path, data, options);
    });
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    const outer = new AbortController();
    const opts = { signal: outer.signal, emit: () => {} };
    if (failType === "user") assert.throws(() => crane.startTurn("r", "s", { text: "go" }, opts), /reopen before appending/);
    else await assert.rejects(crane.startTurn("r", "s", { text: "go" }, opts).promise, /reopen before appending/);
    assert.equal(failures, 1, "failed durable writes are not retried");
    assertReleased(crane, outer.signal, captured?.signal);
    const before = [...log.all()];
    captured?.emit({ type: "assistant", text: "late" });
    assert.deepEqual(log.all(), before);
    assert.throws(() => crane.startTurn("r", "s", { text: "retry" }, opts), /reopen before appending/, "no stale 409 ownership remains");
    assertReleased(crane, outer.signal);
  });
});

test("runtime failure seals unanswered calls as interrupted without replacing completed results", async (t) => {
  const crane = fixture(t, { runtime: async ({ emit }) => {
    emit({ type: "assistant", text: "working", toolCalls: [{ id: "finished", ...writeCall }, { id: "unstarted", ...writeCall }] });
    emit({ type: "tool_result", callId: "finished", name: "write_file", output: "already finished", ok: true });
    throw new Error("controlled failure");
  } });
  await assert.rejects(crane.send("r", "s", "go"), /controlled failure/);
  const log = crane.session("r", "s");
  const results = log.all().filter(e => e.type === "tool_result");
  assert.equal(results.length, 2);
  assert.equal(results[0].output, "already finished");
  assert.equal(results[0].ok, true);
  assert.equal(results[1].callId, "unstarted");
  assert.match(results[1].output, /interrupted/);
  assert.equal(results[1].ok, false);
  assert.equal(log.all().filter(e => e.type === "done").length, 1);
  assert.equal(log.latest("done")?.status, "error");
  assertReleased(crane);
});

test("maxSteps exhaustion has an explicit non-success terminal status", async (t) => {
  const model = await fakeModel([{ tools: [{ name: "list_dir", args: {} }] }]);
  t.after(model.close);
  const crane = fixture(t, { url: model.url, role: { runtimeOptions: { maxSteps: 2 } } });
  assert.match(await crane.send("r", "s", "keep going"), /Stopped after 2 steps/);
  const log = crane.session("r", "s");
  assert.equal(model.requests.length, 2);
  assert.equal(log.latest("assistant")?.stop, "max_steps");
  assert.equal(log.latest("done")?.status, "limit");
  assert.equal(log.all().filter(e => e.type === "done").length, 1);
  assert.equal(log.latest("error"), undefined);
  assertReleased(crane);
});

test("cancelled streams persist only visible text, not reasoning or incomplete tool arguments", async (t) => {
  const sent = deferred();
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "content-type": "text/event-stream" });
    const deltas = [
      { role: "assistant" }, { reasoning_content: "thought" }, { content: "visible" },
      { tool_calls: [{ index: 0, id: "partial", type: "function", function: { name: "write_file", arguments: '{"path":"never' } }] },
    ];
    res.write(deltas.map(delta => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`).join(""));
    sent.resolve(); // keep the response open without completing the tool arguments
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const crane = fixture(t, { url: `http://127.0.0.1:${(server.address() as any).port}/v1` });
  const visible = deferred();
  const turn = crane.startTurn("r", "s", { text: "go" }, { emit: e => {
    if (e.type === "delta" && e.text === "visible") visible.resolve();
  } });
  await promptly(Promise.all([sent.promise, visible.promise]));
  assert.equal(crane.session("r", "s").partialText, "visible");
  crane.cancel("r", "s");
  assert.equal(await promptly(turn.promise), "visible");
  const log = crane.session("r", "s");
  const assistant = log.latest("assistant")!;
  assert.equal(assistant.text, "visible");
  assert.equal(assistant.stop, "cancelled");
  assert.equal(assistant.toolCalls, undefined);
  assert.equal(assistant.reasoning, undefined);
  assert.equal(log.latest("tool_call"), undefined);
  assert.equal(log.latest("done")?.text, "visible");
  assert.equal(log.partialText, "");
  assert.equal(log.all().filter(e => e.type === "assistant").length, 1);
  const reloaded = new SessionLog(log.path, "r");
  assert.equal(reloaded.messages().at(-1)?.content, "visible");
  assert.ok(!readFileSync(log.path, "utf8").includes("thought"));
  assertNoGrants(crane);
  assertReleased(crane);
});

test("stream failure preserves unfinished text from the current step without duplicating a completed step", async (t) => {
  const model = await fakeModel([
    { text: "completed step", tools: [{ name: "list_dir", args: {} }] },
    { text: "unfinished second response", dropAfter: 4 },
  ]);
  t.after(model.close);
  const crane = fixture(t, { url: model.url });
  let partial = "";
  await assert.rejects(crane.send("r", "s", "go", { emit: e => {
    if (e.type === "assistant") partial = "";
    if (e.type === "delta") partial += e.text;
  } }), /after output started/);
  const log = crane.session("r", "s");
  const assistants = log.all().filter(e => e.type === "assistant");
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0].text, "completed step");
  assert.ok(assistants[1].text.length > 0);
  assert.ok("unfinished second response".startsWith(assistants[1].text));
  assert.equal(assistants[1].stop, "interrupted");
  assert.equal(assistants[1].toolCalls, undefined);
  assert.equal(log.latest("done")?.status, "error");
  assert.equal(log.partialText, "");
  assert.equal(partial, "", "partial was sealed into the final assistant event");
  assertReleased(crane);
});

test("output truncation is not successful completion and cannot execute partial tool calls", async (t) => {
  for (const calls of [[], [{ id: "partial-call", name: "write_file", args: { path: "must-not-exist.txt", content: "truncated" } }]]) {
    const crane = fixture(t);
    crane.agent("r").pool.complete = async () => ({ text: "unfinished response", stop: "max_tokens", toolCalls: calls });
    let approvals = 0;
    await crane.send("r", "s", "go", { approve: async () => { approvals++; return true; } });
    const log = crane.session("r", "s");
    assert.equal(log.latest("done")?.status, "limit");
    assert.equal(log.latest("assistant")?.text, "unfinished response");
    assert.equal(log.latest("assistant")?.toolCalls, undefined);
    assert.equal(log.latest("tool_call"), undefined);
    assert.equal(approvals, 0);
    assert.ok(!existsSync(join(crane.agent("r").role.workspace!, "must-not-exist.txt")));
    assertReleased(crane);
  }
});

test("provider output limits take precedence over pending tools", () => {
  const reply = OpenAIProvider.fromJson({ choices: [{ finish_reason: "length", message: { tool_calls: [{ id: "c", function: { name: "write_file", arguments: '{"path":' } }] } }] });
  assert.equal(reply.stop, "max_tokens");
  const other = AnthropicProvider.fromJson({ stop_reason: "max_tokens", content: [{ type: "tool_use", id: "c", name: "write_file", input: {} }] });
  assert.equal(other.stop, "max_tokens");
});
