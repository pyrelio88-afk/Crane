import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentRuntime, TurnLimitError } from "../src/runtimes/agent.ts";
import type { RunInput, RuntimeEvent } from "../src/runtimes/index.ts";
import type { Message, ModelReply, ModelRequest, ToolCall, ToolSpec } from "../src/types.ts";
import { Crane } from "../src/engine.ts";
import { tempHome } from "./helpers.ts";

type Batch = Omit<ToolCall, "id">[];
const probe: Batch = [{ name: "probe", args: {} }];
const noProgress = /no progress/i;

/** In-memory provider and tools only; every model reply gets fresh call ids. */
function harness(batch: (step: number) => Batch | undefined = () => probe, run: ToolSpec["run"] = async () => "unchanged") {
  const events: RuntimeEvent[] = [], messages: Message[] = [];
  const requests: Omit<ModelRequest, "model">[] = [];
  const executions: string[] = [], approvals: string[] = [];
  const input: RunInput = {
    role: { id: "stall", name: "Stall", persona: "fixture", runtime: "agent", accounts: [], memory: { enabled: false }, runtimeOptions: { maxSteps: 50 } },
    memory: {} as RunInput["memory"],
    pool: {
      complete: async (request: Omit<ModelRequest, "model">): Promise<ModelReply> => {
        requests.push(request);
        const step = requests.length;
        const toolCalls = (batch(step) ?? []).map((call, i) => ({ ...call, id: `call-${step}-${i}` }));
        return { text: toolCalls.length ? `attempt ${step}` : "done", toolCalls, stop: toolCalls.length ? "tool_use" : "end" };
      },
    } as RunInput["pool"],
    context: { maybeCompact: async () => false, messages: () => [...messages] } as unknown as RunInput["context"],
    tools: ["probe", "other"].map((name): ToolSpec => ({
      name, description: "fake tool", risk: "read", parameters: {},
      run: async (args, ctx) => { executions.push(ctx.callId!); return run(args, ctx); },
    })),
    gate: async (call) => { approvals.push(call.id); return { allow: true }; },
    emit: (event) => {
      events.push(event);
      if (event.type === "assistant") messages.push({ role: "assistant", content: event.text, toolCalls: event.toolCalls });
      if (event.type === "tool_result") messages.push({ role: "tool", content: event.output, toolCallId: event.callId, toolName: event.name });
    },
  };
  return { input, events, requests, executions, approvals };
}

function results(events: RuntimeEvent[]) { return events.filter(e => e.type === "tool_result"); }
function warnings(events: RuntimeEvent[]) { return events.filter(e => e.type === "status" && noProgress.test(e.text)); }
function assertPaired(events: RuntimeEvent[]) {
  const calls = events.flatMap(e => e.type === "assistant" ? e.toolCalls ?? [] : []);
  assert.deepEqual(results(events).map(e => e.callId), calls.map(c => c.id));
  assert.equal(new Set(results(events).map(e => e.callId)).size, calls.length);
}
function isStall(error: unknown): boolean {
  assert.ok(error instanceof TurnLimitError);
  assert.match(error.message, /incomplete.*no progress/i);
  assert.doesNotMatch(error.message, /undo|revert|private-detail/i);
  return true;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

for (const failed of [true, false]) {
  const threshold = failed ? 3 : 4;
  test(`${failed ? "failed" : "successful"} batches stop at ${threshold}, ignoring fresh ids and canonical key order`, async () => {
    const h = harness(step => [{
      name: "probe",
      args: step % 2
        ? { z: null, a: { b: 2, a: 1 }, list: [{ y: false, x: "private-detail" }, 3] }
        : { list: [{ x: "private-detail", y: false }, 3], a: { a: 1, b: 2 }, z: null },
    }, { name: "other", args: {} }], async (args) => {
      if (failed && "list" in args) throw new Error("private-detail");
      return "private-detail";
    });
    await assert.rejects(agentRuntime(h.input), isStall);
    assert.equal(h.requests.length, threshold, "no model calls after the threshold");
    assert.equal(h.executions.length, threshold * 2, "finish the entire batch, but never rerun it");
    assert.equal(h.approvals.length, threshold * 2);
    assertPaired(h.events);
    assert.equal(warnings(h.events).length, 1);
    const warningIndex = h.events.findIndex(e => e.type === "status" && noProgress.test(e.text));
    assert.equal(results(h.events.slice(0, warningIndex)).length, (threshold - 1) * 2);
    assert.ok(h.requests.slice(0, -1).every(r => !noProgress.test(r.system)));
    assert.match(h.requests.at(-1)!.system, /no progress.*Change approach/);
    assert.doesNotMatch(h.requests.at(-1)!.system, /private-detail/);
    assert.equal(h.events.at(-1)?.type, "tool_result", "limit is not an ordinary assistant success");
  });

  test(`changed complete ${failed ? "error" : "success"} outputs reset the consecutive streak even when truncated views match`, async () => {
    const block = threshold - 1, count = block * 3;
    let runs = 0;
    const h = harness(step => step <= count ? probe : undefined, async () => {
      const middle = Math.floor(runs++ / block) === 1 ? "B" : "A";
      const output = "H".repeat(200) + middle + "T".repeat(200);
      if (failed) throw new Error(output);
      return output;
    });
    h.input.role.context = { toolOutputMaxChars: 50 };
    assert.equal(await agentRuntime(h.input), "done");
    assert.equal(h.requests.length, count + 1);
    assert.equal(new Set(results(h.events).map(e => e.output)).size, 1, "only the omitted middle changed");
    assert.equal(warnings(h.events).length, 3, "A/B/A starts a fresh streak each time");
    assert.doesNotMatch(h.requests[threshold].system, noProgress, "the warning clears after progress");
    assertPaired(h.events);
  });

  test(`changed arguments reset ${failed ? "failed" : "successful"} streaks`, async () => {
    const block = threshold - 1, count = block * 3;
    const h = harness(step => step <= count ? [{ name: "probe", args: { path: Math.floor((step - 1) / block) === 1 ? "b" : "a" } }] : undefined,
      async () => { if (failed) throw new Error("same"); return "same"; });
    assert.equal(await agentRuntime(h.input), "done");
    assert.equal(h.executions.length, count);
    assert.equal(warnings(h.events).length, 3);
    assertPaired(h.events);
  });

  test(`pending resume calls are approved and paired but do not seed ${failed ? "failed" : "successful"} streaks`, async () => {
    const h = harness(step => step < threshold ? probe : undefined, async () => {
      if (failed) throw new Error("same");
      return "same";
    });
    h.input.pendingCalls = Array.from({ length: 5 }, (_, i) => ({ ...probe[0], id: `pending-${i}` }));
    h.input.emit({ type: "assistant", text: "interrupted", toolCalls: h.input.pendingCalls });
    assert.equal(await agentRuntime(h.input), "done");
    assert.equal(h.requests.length, threshold);
    assert.equal(h.executions.length, 5 + threshold - 1);
    assert.deepEqual(h.approvals.slice(0, 5), h.input.pendingCalls.map(c => c.id));
    assert.ok(h.events.filter(e => e.type === "tool_call").every(e => !e.call.id.startsWith("pending-")));
    assert.equal(warnings(h.events).length, 1);
    assertPaired(h.events);
  });

  test(`a new invocation starts clean after a ${failed ? "failed" : "successful"} stall`, async () => {
    const h = harness(step => step < threshold * 2 ? probe : undefined, async () => {
      if (failed) throw new Error("same");
      return "same";
    });
    await assert.rejects(agentRuntime(h.input), isStall);
    assert.equal(await agentRuntime(h.input), "done");
    assert.equal(h.requests.length, threshold * 2);
    assert.doesNotMatch(h.requests[threshold].system, noProgress);
    assertPaired(h.events);
  });
}

test("unknown, denied and beforeTool failures use the failed threshold without bypassing approvals", async (t) => {
  for (const kind of ["unknown", "denied", "beforeTool"] as const) await t.test(kind, async () => {
    const h = harness(() => [{ name: kind === "unknown" ? "missing" : "probe", args: {} }]);
    let gates = 0, checkpoints = 0;
    h.input.gate = async () => { gates++; return { allow: kind !== "denied", reason: "private-detail" }; };
    h.input.beforeTool = async () => { checkpoints++; throw new Error("private-detail"); };
    await assert.rejects(agentRuntime(h.input), isStall);
    assert.equal(h.requests.length, 3);
    assert.equal(gates, kind === "unknown" ? 0 : 3);
    assert.equal(checkpoints, kind === "beforeTool" ? 3 : 0);
    assert.equal(h.executions.length, 0);
    assert.ok(results(h.events).every(e => !e.ok));
    assertPaired(h.events);
  });
});

test("batch names, order, membership and argument array order are significant", async (t) => {
  const a = { name: "probe", args: { items: [1, 2] } }, b = { name: "other", args: {} };
  for (const [label, first, second] of [
    ["name", [a], [{ ...a, name: "other" }]],
    ["order", [a, b], [b, a]],
    ["membership", [a], [a, b]],
    ["array order", [a], [{ ...a, args: { items: [2, 1] } }]],
  ] as [string, Batch, Batch][]) await t.test(label, async () => {
    const h = harness(step => step <= 9 ? (Math.floor((step - 1) / 3) === 1 ? second : first) : undefined);
    assert.equal(await agentRuntime(h.input), "done");
    assert.equal(h.requests.length, 10);
    assert.equal(warnings(h.events).length, 3);
    assertPaired(h.events);
  });
});

test("progress in any member of an otherwise identical batch resets the streak", async () => {
  let changing = 0;
  const h = harness(step => step <= 12 ? [...probe, { name: "other", args: { changing: true } }] : undefined,
    async (args) => args.changing ? String(++changing) : "unchanged");
  assert.equal(await agentRuntime(h.input), "done");
  assert.equal(h.executions.length, 24);
  assert.equal(warnings(h.events).length, 0);
  assertPaired(h.events);
});

test("ok flags reset the streak even when complete result strings are identical", async () => {
  let runs = 0;
  const h = harness(step => step <= 7 ? probe : undefined, async () => {
    if (++runs <= 2 || runs > 5) throw new Error("same");
    return "error: same";
  });
  assert.equal(await agentRuntime(h.input), "done");
  assert.deepEqual(results(h.events).map(e => e.ok), [false, false, true, true, true, false, false]);
  assert.equal(new Set(results(h.events).map(e => e.output)).size, 1);
  assertPaired(h.events);
});

test("identical full outputs stall despite different spilled paths and fresh call ids", async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), "crane-stall-output-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const h = harness(() => probe, async () => "unchanged".repeat(1000));
  h.input.outDir = outDir;
  h.input.role.context = { toolOutputMaxChars: 100 };
  await assert.rejects(agentRuntime(h.input), isStall);
  assert.equal(h.requests.length, 4);
  assert.equal(new Set(results(h.events).map(e => e.spilled)).size, 4);
  assert.equal(new Set(results(h.events).map(e => e.output)).size, 4);
  assert.ok(results(h.events).every(e => e.fullLength === 9000));
  assertPaired(h.events);
});

test("the model can change approach after the warning and complete normally", async () => {
  const h = harness(step => step <= 3 ? [{ name: "probe", args: { strategy: step === 3 ? "new" : "old" } }] : undefined,
    async (args) => { if (args.strategy === "old") throw new Error("blocked"); return "progress"; });
  assert.equal(await agentRuntime(h.input), "done");
  assert.equal(warnings(h.events).length, 1);
  assert.match(h.requests[2].system, /Change approach/);
  assert.doesNotMatch(h.requests[3].system, noProgress);
  assertPaired(h.events);
});

test("a pending approval at the threshold must settle before the whole batch is paired and limited", { timeout: 2000 }, async () => {
  const entered = deferred<void>(), decision = deferred<{ allow: boolean }>();
  const h = harness(() => [...probe, { name: "other", args: {} }]);
  let gates = 0, settled = false;
  h.input.gate = async () => {
    if (++gates === 6) { entered.resolve(); return decision.promise; }
    return { allow: false };
  };
  const stopped = assert.rejects(agentRuntime(h.input).finally(() => { settled = true; }), isStall);
  await entered.promise;
  assert.equal(settled, false);
  assert.equal(h.requests.length, 3);
  assert.equal(results(h.events).length, 5);
  decision.resolve({ allow: false });
  await stopped;
  assert.equal(gates, 6);
  assert.equal(h.executions.length, 0);
  assert.equal(warnings(h.events).length, 1);
  assertPaired(h.events);
});

test("cancellation wins at existing boundaries and at warning/final-result boundaries", async (t) => {
  const cases = [
    ["pre", 0, 0, 0], ["compact", 2, 4, 4], ["provider", 3, 4, 4],
    ["gate", 3, 5, 5], ["beforeTool", 3, 5, 5], ["tool", 3, 6, 5],
    ["between calls", 3, 5, 5], ["result", 3, 6, 6], ["warning", 2, 4, 4],
  ] as const;
  for (const [boundary, requests, executions, paired] of cases) await t.test(boundary, async () => {
    const ac = new AbortController();
    const h = harness(() => [...probe, { name: "other", args: {} }], async (_args, ctx) => {
      if (boundary === "tool" && ctx.callId === "call-3-1") ac.abort();
      throw new Error("same");
    });
    h.input.signal = ac.signal;
    if (boundary === "pre") ac.abort();
    let compactions = 0;
    h.input.context.maybeCompact = async () => {
      if (++compactions === 3 && boundary === "compact") ac.abort();
      return false;
    };
    const complete = h.input.pool.complete;
    h.input.pool.complete = async (...args) => {
      const reply = await complete(...args);
      if (boundary === "provider" && h.requests.length === 3) ac.abort();
      return reply;
    };
    h.input.gate = async (call) => {
      if (boundary === "gate" && call.id === "call-3-1") ac.abort();
      return { allow: true };
    };
    h.input.beforeTool = async (call) => {
      if (boundary === "beforeTool" && call.id === "call-3-1") ac.abort();
    };
    const emit = h.input.emit;
    h.input.emit = event => {
      emit(event);
      if (event.type === "tool_result" && (
        (boundary === "result" && event.callId === "call-3-1") ||
        (boundary === "between calls" && event.callId === "call-3-0")
      )) ac.abort();
      if (boundary === "warning" && event.type === "status" && noProgress.test(event.text)) ac.abort();
    };
    await assert.rejects(agentRuntime(h.input), { name: "AbortError" });
    assert.equal(h.requests.length, requests);
    assert.equal(h.executions.length, executions);
    assert.equal(results(h.events).length, paired);
  });
});

test("engine records one limit with all results paired, preserves denied approvals, and accepts the next turn", async (t) => {
  const crane = new Crane(tempHome([{
    id: "r", name: "R", persona: "fixture", runtime: "agent", accounts: [], tools: [],
    permissions: { read: "ask" }, snapshots: { enabled: false }, projectInstructions: false,
    skills: [], context: { auto: false }, memory: { enabled: false },
  }]));
  t.after(() => crane.close());
  const h = harness(step => step <= 5 ? [...probe, { name: "other", args: {} }] : undefined);
  const agent = crane.agent("r");
  agent.pool.complete = h.input.pool.complete;
  Object.defineProperty(agent, "tools", { get: () => h.input.tools });
  let approvals = 0;
  const approve = async () => { approvals++; return false; };
  assert.match(await crane.send("r", "s", "go", { approve }), /incomplete.*no progress/i);
  const log = crane.session("r", "s");
  assert.equal(h.requests.length, 3);
  assert.equal(approvals, 6);
  assert.equal(h.executions.length, 0);
  assert.equal(log.latest("done")?.status, "limit");
  assert.equal(log.all().filter(e => e.type === "done").length, 1);
  assert.equal(log.all().filter(e => e.type === "approval_decision").length, 6);
  assert.ok(log.all().filter(e => e.type === "approval_decision").every(e => !e.allow));
  assert.equal(log.latest("error"), undefined);
  assertPaired(log.all());
  assert.equal(crane.pendingApprovals().length, 0);
  assert.equal(crane.isRunning("r", "s"), false);
  assert.equal(log.running, false);
  assert.equal(await crane.send("r", "s", "next", { approve }), "done");
  assert.equal(h.requests.length, 6);
  assert.equal(approvals, 10);
  assert.equal(log.latest("done")?.status, "done");
  assert.equal(log.all().filter(e => e.type === "done").length, 2);
  assertPaired(log.all());
});
