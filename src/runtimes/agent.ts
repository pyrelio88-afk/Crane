import { createHash } from "node:crypto";
import type { ToolCall } from "../types.ts";
import { driftScore } from "../roles/drift.ts";
import { writerGate } from "../roles/research.ts";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { stopGate, classifyCheck, exitOf, shouldRetryFix, testOnlyChange, segmentExits, gateRetryText, type CheckRun } from "../roles/coder.ts";
import { spillOutput, compactOutput, estimateMessages, estimateTokens, estimateTools } from "../context.ts";
import { VideoStudio } from "../video.ts";

const videoStudio = new VideoStudio();
import type { RunInput, Runtime } from "./index.ts";
import { extractToolReason, injectToolReason, systemPrompt, toolContext } from "./index.ts";

/**
 * Agent runtime, modelled on the Claude Code loop:
 *   while the model asks for tools → permission gate → run tools → feed results back
 * until the model answers with no tool calls (or maxSteps is reached).
 * Every step is emitted as a session update the moment it happens (the engine writes it to disk).
 */
export const agentRuntime: Runtime = async (input) => {
  const { role, pool, memory, tools: rawTools, context, emit, gate, signal } = input;
  const reasonEnabled = input.toolReason ?? role.runtimeOptions?.toolReason ?? false;
  const { tools, injectedFor } = reasonEnabled ? injectToolReason(rawTools) : { tools: rawTools, injectedFor: undefined };
  const byName = new Map(tools.map((t) => [t.name, t]));
  const maxSteps = role.runtimeOptions?.maxSteps ?? 30;
  const maxOut = role.context?.toolOutputMaxChars;
  // Same-turn only: retain a digest (including the outcome class) and a consecutive streak.
  // shell checks seen this turn (lint / types / tests) and the finish-gate attempts, for roles with gate: "coder"
  const checkRuns: CheckRun[] = [], gateErrors: string[] = [], changedFiles = new Set<string>();
  let testOnlyWarned = false;
  let readmeInputs: string | undefined;
  const failedIds = new Set<string>(); let claimsFailed = false;   // writer gate inputs
  let previousFingerprint: string | undefined;
  let streak = 0;
  let externalInputTainted = Boolean(
    (input.context as { d?: { log?: { currentTurn?: () => Array<{ type?: string; name?: string }> } } })
      ?.d?.log?.currentTurn?.()?.some((e) => e.type === "tool_result" && isUntrustedExternalTool(e.name)),
  );

  // Resume: answer tool calls an interrupted turn left open (approvals are asked again).
  for (const call of input.pendingCalls ?? []) await runOne(call, true);

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) throw abortError();
    if (step > 1) {
      const steered = (input as { drainSteer?: () => string[] }).drainSteer?.() ?? [];
      for (const text of steered) {
        if (text.trim()) emit({ type: "user", text });
      }
      if (signal?.aborted) throw abortError();
    }
    emit({ type: "status", text: `step ${step}` });
    // Everything is re-derived from disk each step: persona, memory, mode, todo, the (compacted) history.
    // Status events are live-only; also give the model the warning on its next request.
    const system = systemPrompt(role, memory, tools, [...(input.sections?.() ?? []), stallWarning()]);
    await context.maybeCompact(system, tools, signal);
    if (signal?.aborted) throw abortError();
    let accountId: string | undefined, model: string | undefined;
    const messages = context.messages();
    const requestModel = () => pool.complete(
      {
        system,
        messages,
        tools,
        temperature: role.runtimeOptions?.temperature,
        maxTokens: role.runtimeOptions?.maxTokens,
        timeouts: role.runtimeOptions?.timeouts,
        signal,
      },
      {
        model: input.model ?? role.model,
        execution: input.execution,
        session: input.sessionId,
        turn: input.turn,
        context: { tokens: estimateTokens(system) + estimateTools(tools) + estimateMessages(messages) }, // LV-C12: the tool schemas are part of the request
        onTrace: (trace) => emit({ type: "routing", trace }),
        onPick: (a, m) => { accountId = a; model = m; emit({ type: "account", accountId: a, model: m }); },
        onDelta: (d) => emit(d.type === "text" ? { type: "delta", text: d.text } : { type: "thought", text: d.text }),
        onAttemptFailed: (a) => emit({ type: "attempt_failed", accountId: a.accountId, model: a.model, kind: a.kind ?? "server", status: a.status, message: (a.message ?? "").slice(0, 300) }),
      },
    );
    let reply = await requestModel();
    if (signal?.aborted) throw abortError();
    if (role.runtimeOptions?.retryEmptyOnce === true && reply.text.trim() === "" && reply.toolCalls.length === 0) {
      emit({ type: "status", text: "retrying empty model response" });
      if (signal?.aborted) throw abortError();
      reply = await requestModel();
      if (signal?.aborted) throw abortError();
    }

    if (signal?.aborted) throw abortError();
    // BL-12: no text and no tool call is not an answer. Fail the turn with a readable error instead of ending it "done".
    if (reply.stop !== "max_tokens" && reply.text.trim() === "" && reply.toolCalls.length === 0) throw new EmptyReplyError(reply.reasoning);
    const normalizedCalls = reply.toolCalls.map((c) => (reasonEnabled ? extractToolReason(c, injectedFor) : c));
    const toolCalls = reply.stop !== "max_tokens" && normalizedCalls.length ? normalizedCalls : undefined;
    emit({
      type: "assistant", text: reply.text, toolCalls, reasoning: reply.reasoning, reasoningSignature: reply.reasoningSignature,
      accountId, model: reply.servedModel ?? model, usage: reply.usage, stop: reply.stop,
    });

    if (reply.stop === "max_tokens") throw new TurnLimitError("模型输出达到上限，回复尚未完成；未执行截断响应中的工具调用。");
    if (!toolCalls) {
      if (role.gate === "writer") {
        const docs = [...changedFiles].filter((f) => /\.(md|markdown|txt)$/i.test(f) && !isAbsolute(f) && role.workspace).flatMap((f) => {
          try { return [{ path: f, text: readFileSync(join(role.workspace!, f), "utf8") }]; } catch { return []; }
        });
        const problems = writerGate(docs, [...failedIds], claimsFailed);
        const next = shouldRetryFix([...gateErrors, problems.join("；")]);
        if (problems.length && next.retry) {
          gateErrors.push(problems.join("；"));
          emit({ type: "status", text: "finish gate: " + problems.join("; ") });
          emit({ type: "user", text: `[收工门禁未通过] ${problems.join("；")}。已查证过的文献不必重查，直接用 edit_file 改稿，改完再结束。`, continued: true });
          continue;
        }
        if (problems.length) emit({ type: "status", text: `finish gate not met, handed to the user: ${next.reason}` });
      }
      if (role.gate === "coder") {
        const problems = stopGate(checkRuns);
        const readmeChecked = Boolean(readmeInputs && readmeInputs === readmeStamp(role.workspace) &&
          !system.includes("## Project instructions (") && onlyReadmeTest(input, checkRuns));
        pruneInapplicableCoderSlots(problems, role.workspace, changedFiles, readmeChecked);
        const needCoderGate = changedFiles.size > 0 || checkRuns.some((r) => r.exitCode !== 0);
        const next = shouldRetryFix([...gateErrors, problems.join("；")]);
        if (needCoderGate && problems.length && next.retry) {
          gateErrors.push(problems.join("；"));
          const text = gateRetryText(problems);
          emit({ type: "status", text: "finish gate: " + problems.join("; ") });
          // LV-C02: a gate continuation stays in the turn it continues (same turn number, one done, reviewable as that turn)
          emit({ type: "user", text, continued: true });
          continue;
        }
        if (needCoderGate && problems.length) emit({ type: "status", text: `finish gate not met, handed to the user: ${next.reason}` });
        // say it out loud when the gate is met, so the session shows what was verified
        if (!problems.length && checkRuns.length) emit({ type: "status", text: `finish gate met: ${[...new Set(checkRuns.map((r) => r.slot))].join(", ")} passed after the last change` });
        // green, but every file this turn changed is a test or snapshot — ask once for the source fix
        if (!problems.length && !testOnlyWarned && testOnlyChange([...changedFiles])) {
          testOnlyWarned = true;
          emit({ type: "user", text: "[收工门禁] 本轮只改了测试或快照文件、源码没动就变绿了。请说明为什么不需要改源码，或者修源码而不是改测试。", continued: true });
          continue;
        }
      }
      // identity drift probe on every final answer (deterministic rules; recorded, never blocks the reply)
      const drift = driftScore(reply.text, Array.isArray(role.identity) && role.identity.length ? role.identity : undefined);
      if (reply.text.trim() && drift.score < 1) emit({ type: "status", text: `identity drift ${drift.score}: ${drift.failed.join(", ")}` });
      return reply.text;
    }
    // Fingerprint the full ordered request before tools can mutate arguments. Fresh ids do not matter.
    const batch = createHash("sha256").update(canonicalJson(toolCalls.map(({ name, args }) => ({ name, args }))));
    let failed = false;
    for (const call of toolCalls) {
      const { output, ok } = await runOne(call);
      // an edit makes earlier check results stale — lint / types / tests must pass again after the last change
      if ((call.name === "write_file" || call.name === "edit_file") && ok) { const pth = (call.args as { path?: unknown }).path; if (typeof pth === "string") changedFiles.add(pth); checkRuns.length = 0; }
      if (call.name === "research_lookup" && /^失败/.test(String(output))) { const a = call.args as { doi?: unknown; arxiv?: unknown }; for (const v of [a.doi, a.arxiv]) if (typeof v === "string" && v) failedIds.add(v); }
      if (call.name === "research_claims") claimsFailed = /未通过/.test(String(output));
      if (call.name === "bash") {
        const cmd = String((call.args as { command?: unknown }).command ?? ""), code = exitOf(output);
        // a project-wide review script ("npm run review", "make check") covers lint, types and tests in one run
        const parts = segmentExits(output);   // a compound command reports each part's own exit code
        const record = (c: string, e: number) => {
          if (/\bnpm run (review|check|ci)\b|\bmake (check|ci)\b/.test(c)) for (const slot of ["lint", "types", "tests"] as const) checkRuns.push({ slot, command: c, exitCode: e });
          else { const slot = classifyCheck(c); if (slot) checkRuns.push({ slot, command: c, exitCode: e }); }
        };
        if (parts.length) { for (const p of parts) if (p.exitCode !== null) record(p.command, p.exitCode); }
        else record(cmd, code);
      }
      batch.update(JSON.stringify([ok, output])); // full output, not the spilled/truncated model view
      failed ||= !ok;
    }
    if (signal?.aborted) throw abortError();
    const fingerprint = `${failed ? "failed" : "ok"}:${batch.digest("hex")}`;
    streak = fingerprint === previousFingerprint ? streak + 1 : 1;
    previousFingerprint = fingerprint;
    const threshold = failed ? 3 : 4;
    // Only stop after every tool call in the assistant message has its result.
    if (streak >= threshold)
      throw new TurnLimitError(`Stopped incomplete: no progress after ${streak} identical ${failed ? "failed" : "successful"} tool batches.`);
    const warning = stallWarning();
    if (warning) emit({ type: "status", text: warning });
  }

  const msg = `Stopped after ${maxSteps} steps without finishing.`;
  emit({ type: "assistant", text: msg, stop: "max_steps" });
  throw new TurnLimitError(msg);

  function stallWarning(): string {
    return streak === (previousFingerprint?.startsWith("failed:") ? 2 : 3)
      ? "Warning: no progress from identical tool batches. Change approach; the next identical batch will stop this turn as incomplete."
      : "";
  }

  async function runOne(call: ToolCall, resumed = false): Promise<{ output: string; ok: boolean }> {
    const tool = byName.get(call.name);
    const result = (output: string, ok: boolean) => {
      // Long outputs: head + tail for the model, full text saved under the session dir.
      const s = spillOutput(input.outDir, call.id, compactOutput(output), maxOut, !ok);
      emit({ type: "tool_result", callId: call.id, name: call.name, output: s.text, ok, ...(s.path ? { spilled: s.path, fullLength: output.length } : {}) } as any);
      return { output, ok };
    };
    if (signal?.aborted) throw abortError();
    if (!tool) return result(`error: unknown tool "${call.name}"`, false);

    const effectiveTool = externalInputTainted && tool.name === "remember"
      ? { ...tool, risk: "write" as const }
      : tool;
    if (!resumed) emit({ type: "tool_call", call, risk: effectiveTool.risk });
    const g = await gate(call, effectiveTool);
    if (signal?.aborted) throw abortError();
    if (!g.allow) return result(`error: ${g.reason ?? "not allowed"}`, false);

    try {
      await input.beforeTool?.(call, effectiveTool);
      if (signal?.aborted) throw abortError();
      if (isUntrustedExternalTool(call.name, tool)) externalInputTainted = true;
      if (role.gate === "coder" && !tool.mcp && call.name === "bash" && call.args.command === "npm test" &&
          changedFiles.size === 1 && changedFiles.has("README.md")) readmeInputs = readmeStamp(role.workspace);
      const out = await tool.run(call.args, toolContext(role, memory, signal, input.outDir, {
        callId: call.id, session: input.hooks, skills: input.skills, ego: input.ego, delegate: input.delegateTask, askRole: input.askRole,
        ...(input.memoryOrigin ? { memoryOrigin: input.memoryOrigin } : {}),
        ...(input.memoryWriteBlockedReason ? { memoryWriteBlockedReason: input.memoryWriteBlockedReason } : {}),
        ...(input.sessionId && input.turn
          ? { memorySource: { sessionId: input.sessionId, turn: input.turn, ...(input.memoryOrigin ? { origin: input.memoryOrigin } : {}) } }
          : {}),
        videoStudio: { execute: (name, args, actionSignal, net) => videoStudio.execute(name as any, args, { roleId: role.id, workspace: role.workspace!, pool, signal: actionSignal, net }) },
      }));
      if (signal?.aborted) throw abortError();
      return result(out, true);
    } catch (e: any) {
      if (signal?.aborted) throw abortError();
      return result(`error: ${e?.message ?? e}`, false);
    }
  }
};

function isUntrustedExternalTool(name: string | undefined, tool?: { mcp?: unknown }): boolean {
  if (!name) return Boolean(tool?.mcp);
  return name === "web_fetch" || name === "browser" || name.startsWith("browser_") || name.startsWith("mcp_") || Boolean(tool?.mcp);
}

// JSON object key order is irrelevant, including nested objects inside ordered arrays.
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
    : v);
}

// Only for a README edit followed by npm test. Reject aliases if the document or
// package changed while checking it. No workspace scan, cross-turn cache or file contents.
function readmeStamp(workspace?: string): string | undefined {
  if (!workspace) return;
  try {
    const files = ["README.md", "package.json"].map(name => lstatSync(join(workspace, name), { bigint: true }));
    if (files.some(f => !f.isFile() || f.nlink !== 1n || (f.mode & 0o111n))) return;
    return files.map(f => [f.dev, f.ino, f.size, f.mtimeNs, f.ctimeNs].join(":")).join("/");
  } catch { return; }
}

// Never infer a low-impact task from the filename alone. Unknown actions, explicit
// check requests and interrupted turns keep the original gate.
function onlyReadmeTest(input: RunInput, runs: CheckRun[]): boolean {
  if (input.pendingCalls?.length || runs.length !== 1 || runs[0].slot !== "tests" ||
      runs[0].exitCode !== 0 || runs[0].command !== "npm test") return false;
  const turn = input.context.d?.log?.currentTurn?.();
  if (!turn?.length) return false;
  const requests = turn.filter(e => e.type === "user");
  if (requests.length !== 1 || !/README/i.test(requests[0].text) ||
      /lint|types?|tsc|check|review|\bci\b|build|release|deploy|\ball\b|检查|类型|全量|全部|审查|构建|发布|部署|验收|门禁/i.test(requests[0].text)) return false;
  let commands = 0;
  for (const e of turn) {
    if (e.type === "tool_result" && !e.ok) return false;
    if (e.type !== "tool_call") continue;
    if (e.call.name === "bash" && e.call.args.command === "npm test") commands++;
    else if (!["edit_file", "read_file", "list_dir", "grep"].includes(e.call.name)) return false;
  }
  return commands === 1;
}

function pruneInapplicableCoderSlots(problems: string[], workspace: string | undefined, changedFiles: Set<string>, readmeChecked: boolean): void {
  if (!workspace || !problems.length) return;
  let scripts: Record<string, string> = {};
  const pkgPath = join(workspace, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pj = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (pj?.scripts && typeof pj.scripts === "object") scripts = pj.scripts;
    } catch {}
  }
  const aggregate = ["check", "review", "ci"].filter((name) => scripts[name]);
  const hasAggregateSetup = aggregate.length > 0 && (
    aggregate.some((name) => scripts[name] !== "npm test" || scripts["pre" + name] || scripts["post" + name]) ||
    !readmeChecked || typeof scripts.test !== "string" || !/^node --test(?: (?!-)[\w@./-]+)*$/.test(scripts.test) ||
    scripts.pretest || scripts.posttest
  );
  const hasLintSetup =
    Boolean(scripts.lint || hasAggregateSetup) ||
    [
      "eslint.config.js",
      "eslint.config.mjs",
      "eslint.config.cjs",
      ".eslintrc",
      ".eslintrc.js",
      ".eslintrc.json",
      "biome.json",
      "biome.jsonc",
      "ruff.toml",
      ".flake8",
      ".golangci.yml",
      "Cargo.toml",
    ].some((f) => existsSync(join(workspace, f)));

  const touchedTsOrTyped = [...changedFiles].some((f) => /\.(tsx?|py|go|rs)$/i.test(f));
  const hasTypesSetup =
    Boolean(scripts.typecheck || scripts.types || hasAggregateSetup) ||
    touchedTsOrTyped ||
    ["tsconfig.json", "pyrightconfig.json", "mypy.ini", "go.mod", "Cargo.toml"].some((f) => existsSync(join(workspace, f)));

  // Tests slot: only demand a test run when the project has a test setup or the turn touched source code.
  const touchedSource = [...changedFiles].some((f) => /\.(c|m)?[jt]sx?$|\.(py|go|rs|java|kt|rb|php|cs|swift)$/i.test(f));
  const hasTestSetup =
    Boolean(scripts.test || scripts.ci) ||
    ["pytest.ini", "tox.ini", "vitest.config.ts", "vitest.config.js", "jest.config.js", "jest.config.ts", "go.mod", "Cargo.toml", "tests", "test"].some((f) => existsSync(join(workspace, f))) ||
    (existsSync(join(workspace, "pyproject.toml")) && /\[tool\.pytest/.test(readFileSync(join(workspace, "pyproject.toml"), "utf8")));

  for (let i = problems.length - 1; i >= 0; i--) {
    if (problems[i] === "lint 没有运行" && !hasLintSetup) problems.splice(i, 1);
    else if (problems[i] === "types 没有运行" && !hasTypesSetup) problems.splice(i, 1);
    else if (problems[i] === "tests 没有运行" && !hasTestSetup && !touchedSource) problems.splice(i, 1);
  }
}

/** The model answered with neither text nor a tool call (BL-12): the turn is an error, never a silent "done". */
export class EmptyReplyError extends Error {
  constructor(reasoning?: string) {
    super(reasoning?.trim()
      ? "模型只返回了思考内容，没有正文也没有工具调用；本轮未完成（可重试，或检查 maxTokens 是否被思考占满）。"
      : "模型返回了空回复（没有正文也没有工具调用）；本轮未完成，可重试或换一个渠道。");
    this.name = "EmptyReplyError";
  }
}

export class TurnLimitError extends Error {
  constructor(message: string) { super(message); this.name = "TurnLimitError"; }
}

export const abortError = () => Object.assign(new Error("cancelled"), { name: "AbortError" });
