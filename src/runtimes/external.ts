import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import type { ExternalRuntimeConfig, Risk, RoleConfig, ToolCall, ToolSpec } from "../types.ts";
import type { Runtime, RunInput } from "./index.ts";
import { abortError } from "./agent.ts";
import { agentDef, profileEnv, resolveAgentArgs, resolveAgentCommand, CLAUDE_ACP_PACKAGE, type AgentDef } from "./catalog.ts";
import { scrubbedEnv } from "../security/env.ts";
import { knownSecretValues, redactText } from "../security/redact.ts";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { CRANE_VERSION } from "../version.ts";

/**
 * 外部 runtime（T3 Code 的做法）：Crane 以子进程驱动厂商官方 CLI，把它的事件映射成 Crane 会话事件，
 * 把它的权限请求送进 Crane 的审批卡（手机远程审批照常可用）。
 *  claude-stream     claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio
 *  codex-app-server  codex app-server（JSON-RPC over stdio，无 "jsonrpc" 字段）
 *  acp               Agent Client Protocol（JSON-RPC 2.0 over stdio）：gemini --acp、copilot --acp、droid、grok、opencode …
 * 子进程环境：env 白名单（security/env.ts），所有角色已知密钥按值剔除，只加 profileDir 对应的变量。
 * 工作目录：角色工作区。每一轮起一个进程，用厂商的会话 id 续接（存于 state/external-<role>.json）。
 */

export const CRANE_CLIENT = { name: "crane", title: "Crane", version: CRANE_VERSION };

// ── process helpers ──

/** Find an executable on PATH (PATHEXT on Windows). */
export function whichSync(cmd: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const exts = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())] : [""];
  const tryFile = (p: string) => { for (const e of exts) { const f = p + e; try { if (statSync(f).isFile()) return f; } catch {} } return undefined; };
  if (isAbsolute(cmd) || cmd.includes("/") || (process.platform === "win32" && cmd.includes("\\"))) return tryFile(cmd);
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) { if (!dir) continue; const f = tryFile(join(dir, cmd)); if (f) return f; }
  return undefined;
}

const WIN_UNSAFE = /["%^&|<>!\r\n]/;
/** Spawn without a shell. Windows .cmd/.bat shims go through cmd.exe with arguments that cannot be re-interpreted. */
export function spawnAgent(cmd: string, args: string[], opts: { cwd?: string; env: Record<string, string> }): ChildProcess {
  const file = whichSync(cmd, opts.env) ?? cmd;
  const base = { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] as any, windowsHide: true };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(extname(file))) {
    if ([file, ...args].some((a) => WIN_UNSAFE.test(a))) throw new Error(`refusing to start ${cmd}: an argument contains characters cmd.exe would interpret`);
    const line = [file, ...args].map((a) => (/[\s]/.test(a) || !a ? `"${a}"` : a)).join(" ");
    return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...base, windowsVerbatimArguments: true });
  }
  return spawn(file, args, base);
}

/** Run a short command to completion (detection / status), output capped at 64 KB. */
export function runOnce(cmd: string, args: string[], env: Record<string, string>, timeoutMs = 8_000): Promise<{ code: number | null; out: string; missing?: boolean }> {
  return new Promise((done) => {
    let child: ChildProcess;
    try { child = spawnAgent(cmd, args, { env }); } catch { return done({ code: null, out: "", missing: true }); }
    let out = "";
    const take = (b: Buffer) => { if (out.length < 65_536) out += b.toString("utf8"); };
    child.stdout?.on("data", take); child.stderr?.on("data", take);
    child.stdin?.end();
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.on("error", (e: any) => { clearTimeout(timer); done({ code: null, out, missing: e?.code === "ENOENT" }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, out }); });
  });
}

/** The environment an external agent runs with: allowlist + profile home, every known secret removed by value. */
export function agentEnv(role: RoleConfig, def: AgentDef, cfg: ExternalRuntimeConfig, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (cfg.consumer && (cfg.consumer !== (cfg.purpose ?? "code") || (cfg.consumer === "bot" && !cfg.profileDir))) throw Object.assign(new Error("CLI 账号的用途与调用方不一致（Code / Bot 专用），已拒绝启动"), { status: 403, code: "purpose_mismatch" }); // 统一号池: last gate; a Bot never runs on the default login
  if (cfg.profileDir) try { mkdirSync(cfg.profileDir, { recursive: true }); } catch { /* the CLI reports it */ }
  return scrubbedEnv(source, { passthrough: role.envPassthrough, set: profileEnv(def, cfg.profileDir), forbidValues: knownSecretValues() });
}

/** Newline-delimited JSON over a child's stdout. Malformed lines are counted, never fatal on their own. */
class Lines {
  bad = 0;
  private buf = "";
  constructor(child: ChildProcess, onMsg: (m: any) => void, onBad: (line: string) => void) {
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      this.buf += chunk;
      if (this.buf.length > 16_000_000) { this.buf = ""; this.bad++; onBad("(oversized line dropped)"); return; }
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let m: any;
        try { m = JSON.parse(line); } catch { this.bad++; onBad(line); continue; }
        if (!m || typeof m !== "object" || Array.isArray(m)) { this.bad++; onBad(line); continue; }
        onMsg(m);
      }
    });
  }
}

/** Minimal JSON-RPC peer (jsonrpc: true adds the "2.0" header, as ACP requires; Codex omits it). */
class Rpc {
  private next = 1;
  private waiting = new Map<number | string, { ok: (v: any) => void; no: (e: any) => void; method: string }>();
  private child: ChildProcess;
  private jsonrpc: boolean;
  private onNotify: (method: string, params: any) => void;
  private onRequest: (method: string, params: any) => Promise<any>;
  constructor(child: ChildProcess, jsonrpc: boolean, onNotify: (method: string, params: any) => void, onRequest: (method: string, params: any) => Promise<any>) {
    this.child = child; this.jsonrpc = jsonrpc; this.onNotify = onNotify; this.onRequest = onRequest;
  }
  private send(m: any) {
    if (!this.child.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify(this.jsonrpc ? { jsonrpc: "2.0", ...m } : m) + "\n");
  }
  request(method: string, params: any): Promise<any> {
    const id = this.next++;
    return new Promise((ok, no) => { this.waiting.set(id, { ok, no, method }); this.send({ id, method, params }); });
  }
  notify(method: string, params?: any) { this.send(params === undefined ? { method } : { method, params }); }
  failAll(e: Error) { for (const w of this.waiting.values()) w.no(e); this.waiting.clear(); }
  handle(m: any) {
    if (m.id !== undefined && m.method === undefined) {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.error) w.no(Object.assign(new Error(`${w.method}: ${String(m.error.message ?? "error").slice(0, 300)}`), { code: m.error.code, data: m.error.data }));
      else w.ok(m.result);
      return;
    }
    if (typeof m.method !== "string") return;
    if (m.id === undefined) { try { this.onNotify(m.method, m.params ?? {}); } catch {} return; }
    this.onRequest(m.method, m.params ?? {}).then(
      (result) => this.send({ id: m.id, result: result ?? {} }),
      (e: any) => this.send({ id: m.id, error: { code: e?.code ?? -32603, message: String(e?.message ?? e).slice(0, 300) } }),
    );
  }
}

const notFound = (method: string) => Object.assign(new Error(`method not supported by Crane: ${method}`), { code: -32601 });

export interface StreamPiece {
  type: "delta" | "thought";
  text: string;
}

const REASONING_TAGS = ["think", "thinking", "thought", "reasoning"] as const;
const OPEN_TAGS = REASONING_TAGS.map((t) => `<${t}>`);

/**
 * Cross-chunk inline reasoning delimiter guard (<think>, <thinking>, <thought>, <reasoning>).
 * Buffers only the minimum trailing `<...` prefix when a chunk splits mid-tag; normal text streams with 0 buffering.
 */
export class ReasoningDelimiterGuard {
  private mode: "text" | "thought" = "text";
  private activeClose = "";
  private pending = "";
  sawInlineTag = false;

  push(chunk: string): StreamPiece[] {
    if (!chunk) return [];
    let buf = this.pending + chunk;
    this.pending = "";
    const out: StreamPiece[] = [];
    const emit = (type: "delta" | "thought", text: string) => {
      if (!text) return;
      const last = out[out.length - 1];
      if (last && last.type === type) last.text += text;
      else out.push({ type, text });
    };

    while (buf.length > 0) {
      const lt = buf.indexOf("<");
      if (lt < 0) {
        emit(this.mode === "thought" ? "thought" : "delta", buf);
        buf = "";
        break;
      }
      if (lt > 0) {
        emit(this.mode === "thought" ? "thought" : "delta", buf.slice(0, lt));
        buf = buf.slice(lt);
      }
      const lower = buf.toLowerCase();
      if (this.mode === "text") {
        const matched = OPEN_TAGS.find((t) => lower.startsWith(t));
        if (matched) {
          this.sawInlineTag = true;
          this.mode = "thought";
          this.activeClose = `</${matched.slice(1)}`;
          buf = buf.slice(matched.length);
          continue;
        }
        if (OPEN_TAGS.some((t) => t.startsWith(lower))) {
          this.pending = buf;
          buf = "";
          break;
        }
        emit("delta", "<");
        buf = buf.slice(1);
      } else {
        if (lower.startsWith(this.activeClose)) {
          const closeLen = this.activeClose.length;
          this.mode = "text";
          this.activeClose = "";
          buf = buf.slice(closeLen);
          continue;
        }
        if (this.activeClose.startsWith(lower)) {
          this.pending = buf;
          buf = "";
          break;
        }
        emit("thought", "<");
        buf = buf.slice(1);
      }
    }
    return out;
  }

  flush(): StreamPiece[] {
    if (!this.pending) return [];
    const rest = this.pending;
    this.pending = "";
    return [{ type: this.mode === "thought" ? "thought" : "delta", text: rest }];
  }
}

export function stripInlineReasoningTags(text: string): { text: string; reasoning: string } {
  const g = new ReasoningDelimiterGuard();
  const pieces = [...g.push(text), ...g.flush()];
  let outText = "";
  let outReasoning = "";
  for (const p of pieces) {
    if (p.type === "delta") outText += p.text;
    else outReasoning += p.text;
  }
  return { text: outText, reasoning: outReasoning };
}

/**
 * 8ms micro-batch frame coalescer for live streaming deltas/thoughts.
 * Preserves ordering across delta/thought transitions and supports synchronous flush before tool/end boundaries.
 */
export class StreamBatcher {
  private readonly onFlush: (piece: StreamPiece) => void;
  private readonly windowMs: number;
  private queue: StreamPiece[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(onFlush: (piece: StreamPiece) => void, windowMs = 8) {
    this.onFlush = onFlush;
    this.windowMs = Math.max(0, windowMs);
  }

  push(type: "delta" | "thought", text: string): void {
    if (!text) return;
    const last = this.queue[this.queue.length - 1];
    if (last && last.type === type) last.text += text;
    else this.queue.push({ type, text });
    if (!this.timer) {
      this.timer = setTimeout(() => { this.flush(); }, this.windowMs);
      this.timer.unref?.();
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.queue.length) return;
    const items = this.queue;
    this.queue = [];
    for (const item of items) this.onFlush(item);
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.queue = [];
  }
}

// ── mapping an external tool to a Crane permission request ──

/** Crane tool name + args so the role's rules, modes and approval cards apply as to built-in tools. */
function craneCall(id: string, risk: Risk, raw: { command?: unknown; path?: unknown; url?: unknown; title?: unknown; tool?: string; reason?: unknown }): { call: ToolCall; tool: ToolSpec } {
  const str = (v: unknown) => (typeof v === "string" ? v : Array.isArray(v) ? v.join(" ") : v === undefined ? "" : JSON.stringify(v));
  let name: string, args: Record<string, unknown>;
  if (risk === "exec") { name = "bash"; args = { command: str(raw.command ?? raw.title) }; }
  else if (risk === "write") { name = "edit_file"; args = { path: str(raw.path ?? raw.title) || "." }; }
  else if (risk === "net") { name = "web_fetch"; args = { url: str(raw.url ?? raw.title) }; }
  else { name = "read_file"; args = { path: str(raw.path ?? raw.title) || "." }; }
  if (raw.tool) args.tool = raw.tool;
  if (raw.title && typeof raw.title === "string") args.title = raw.title.slice(0, 200);
  const reason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim().slice(0, 500) : undefined;
  const tool: ToolSpec = { name, risk, description: "action requested by an external agent", parameters: {}, run: async () => { throw new Error("run by the external agent"); } };
  return { call: { id, name, args, ...(reason ? { reason } : {}) }, tool };
}

const CLAUDE_RISK: Record<string, Risk> = {
  Read: "read", Glob: "read", Grep: "read", LS: "read", TodoWrite: "read", Task: "read", NotebookRead: "read",
  Write: "write", Edit: "write", MultiEdit: "write", NotebookEdit: "write",
  Bash: "exec", BashOutput: "read", KillShell: "exec", WebFetch: "net", WebSearch: "net",
};
const ACP_RISK: Record<string, Risk> = { read: "read", search: "read", think: "read", edit: "write", delete: "write", move: "write", execute: "exec", fetch: "net" };

// ── session id store (vendor session ids only, no identities) ──

interface SavedVendorSession { agent: string; instanceKey?: string; id: string; at: number }
function stateFile(home: string, roleId: string) { return join(home, "state", `external-${roleId}.json`); }
function loadIds(home: string, roleId: string): Record<string, SavedVendorSession> {
  try { const d = JSON.parse(readFileSync(stateFile(home, roleId), "utf8")); return d?.version === 1 && d.sessions && typeof d.sessions === "object" ? d.sessions : {}; } catch { return {}; }
}
function saveId(home: string, roleId: string, session: string, agent: string, instanceKey: string, id: string) {
  const all = loadIds(home, roleId);
  all[session] = { agent, ...(instanceKey ? { instanceKey } : {}), id: String(id).slice(0, 200), at: Date.now() };
  const kept = Object.fromEntries(Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 1000));
  try { mkdirSync(dirname(stateFile(home, roleId)), { recursive: true }); writeJsonAtomic(stateFile(home, roleId), { version: 1, sessions: kept }); } catch {}
}

// ── the runtime ──

interface Turn {
  input: RunInput; def: AgentDef; cfg: ExternalRuntimeConfig; prompt: string; resumeId?: string; firstTurn: boolean;
  /** Prepared child env (Claude over ACP adds CLAUDE_CODE_EXECUTABLE / ANTHROPIC_MODEL); default agentEnv(). */
  env?: Record<string, string>;
  emitDelta: (text: string) => void; emitThought: (text: string) => void;
  toolStart: (id: string, risk: Risk, raw: Parameters<typeof craneCall>[2]) => { call: ToolCall; tool: ToolSpec };
  toolEnd: (id: string, output: string, ok: boolean) => void;
  ask: (id: string, risk: Risk, raw: Parameters<typeof craneCall>[2]) => Promise<boolean>;
  saveSession: (id: string) => void;
  status: (text: string) => void;
}

function lastUserText(input: RunInput): string {
  const msgs = input.context.messages();
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user") return msgs[i].content;
  return "";
}

/**
 * Claude Code over the official ACP adapter (claude-agent-acp) instead of stream-json, when the role asks for it.
 * The adapter reads the same CLAUDE_CONFIG_DIR sign-in; a role's custom `command` (its claude binary) is handed
 * to the adapter as CLAUDE_CODE_EXECUTABLE. Returns undefined when the adapter is not installed.
 */
export function claudeAcpPlan(role: RoleConfig, cfg: ExternalRuntimeConfig, source: NodeJS.ProcessEnv = process.env): { def: AgentDef; cfg: ExternalRuntimeConfig; env: Record<string, string> } | undefined {
  const base = agentDef("claude-agent-acp")!;
  const command = cfg.acpCommand ?? base.command!;
  const def: AgentDef = { ...base, label: "Claude Code (ACP)" };
  const acpCfg: ExternalRuntimeConfig = { kind: "external", agent: base.id, command, args: cfg.acpArgs ?? [], ...(cfg.profileDir ? { profileDir: cfg.profileDir } : {}), ...(cfg.model ? { model: cfg.model } : {}) };
  const env = agentEnv(role, def, acpCfg, source);
  if (!whichSync(command, env)) return undefined;
  if (cfg.command) { const claude = whichSync(cfg.command, env); if (claude) env.CLAUDE_CODE_EXECUTABLE = claude; }
  if (cfg.model) env.ANTHROPIC_MODEL = cfg.model;
  return { def, cfg: acpCfg, env };
}

export const externalRuntime: Runtime = async (input) => {
  const role = input.role;
  const roleCfg = role.runtime as ExternalRuntimeConfig;
  const roleDef = agentDef(roleCfg.agent);
  if (!roleDef) throw new Error(`external agent "${roleCfg.agent}" cannot run as a role runtime`);
  // Claude Code may run over ACP; stream-json stays the default and the fallback.
  let def = roleDef, cfg = roleCfg, envOverride: Record<string, string> | undefined;
  const wantsAcp = roleDef.id === "claude-code" && roleCfg.backend === "acp";
  if (wantsAcp) {
    const plan = claudeAcpPlan(role, roleCfg);
    if (plan) ({ def, cfg, env: envOverride } = plan);
    else input.emit({ type: "status", text: `Claude ACP adapter (${roleCfg.acpCommand ?? "claude-agent-acp"}) not found; using stream-json. Install: npm install -g ${CLAUDE_ACP_PACKAGE}` });
  }
  const home = input.home;
  const session = input.sessionId ?? "default";
  const instanceKeyOf = (c: ExternalRuntimeConfig) => c.providerInstanceId ?? c.profileDir ?? "";
  const matchSaved = (agentId: string, key: string) => {
    const s = home ? loadIds(home, role.id)[session] : undefined;
    if (!s || s.agent !== agentId) return undefined;
    if ((s.instanceKey ?? "") !== key) return undefined;
    return s.id;
  };
  let resumeId = matchSaved(def.id, instanceKeyOf(cfg));
  const handoff = input.context.d.log.latest("handoff_compacted");
  const brief = !resumeId && handoff ? handoff.brief : undefined;
  const prompt = [brief, resumeId ? input.roleCardPrompt : undefined, lastUserText(input)].filter(Boolean).join("\n\n");
  if (!prompt.trim()) throw new Error("nothing to send: the turn has no user text");

  const tools = new Map<string, { call: ToolCall; tool: ToolSpec; done: boolean }>();
  const guard = new ReasoningDelimiterGuard();
  const batcher = new StreamBatcher((piece) => {
    input.emit(piece.type === "thought" ? { type: "thought", text: piece.text } : { type: "delta", text: piece.text });
  }, 8);
  let streamed = "", streamedThought = "", progressed = false;
  const flushBuffered = (endOfStream = false) => {
    if (endOfStream) {
      for (const piece of guard.flush()) {
        if (piece.type === "delta") streamed += piece.text;
        else streamedThought += piece.text;
        batcher.push(piece.type, piece.text);
      }
    }
    batcher.flush();
  };
  const turn: Turn = {
    input, def, cfg, prompt, resumeId, firstTurn: !resumeId, env: envOverride,
    emitDelta: (text) => {
      if (!text) return;
      progressed = true;
      for (const piece of guard.push(text)) {
        if (piece.type === "delta") streamed += piece.text;
        else streamedThought += piece.text;
        batcher.push(piece.type, piece.text);
      }
    },
    emitThought: (text) => {
      if (!text) return;
      progressed = true;
      streamedThought += text;
      batcher.push("thought", text);
    },
    toolStart: (id, risk, raw) => {
      const have = tools.get(id);
      if (have) return have;
      flushBuffered(false);
      const x = { ...craneCall(id, risk, raw), done: false };
      progressed = true;
      tools.set(id, x);
      input.emit({ type: "tool_call", call: x.call, risk });
      return x;
    },
    toolEnd: (id, output, ok) => {
      const x = tools.get(id);
      if (!x || x.done) return;
      flushBuffered(false);
      x.done = true;
      input.emit({ type: "tool_result", callId: id, name: x.call.name, output: redactText(output).slice(0, 8_000), ok });
    },
    ask: async (id, risk, raw) => {
      const x = turn.toolStart(id, risk, raw);
      const g = await input.gate(x.call, x.tool);
      if (!g.allow) turn.toolEnd(id, `error: ${g.reason ?? "not allowed"}`, false);
      return g.allow;
    },
    saveSession: (id) => { if (home && id) saveId(home, role.id, session, def.id, instanceKeyOf(cfg), id); },
    status: (text) => { flushBuffered(false); input.emit({ type: "status", text }); },
  };

  const run = def.transport === "claude-stream" ? claudeTurn : def.transport === "codex-app-server" ? codexTurn : acpTurn;
  let final: string;
  try {
    try { final = await run(turn); }
    catch (e: any) {
      // The ACP path failed before the turn produced anything (adapter crashed, protocol mismatch…):
      // run the same turn once over stream-json. A cancel, or a failure mid-turn, is never retried.
      if (!wantsAcp || def === roleDef || progressed || e?.name === "AbortError" || input.signal?.aborted) throw e;
      flushBuffered(false);
      input.emit({ type: "status", text: `Claude ACP backend failed (${redactText(String(e?.message ?? e)).slice(0, 160)}); falling back to stream-json` });
      def = roleDef; cfg = roleCfg;
      resumeId = matchSaved(def.id, instanceKeyOf(cfg));
      Object.assign(turn, { def, cfg, resumeId, firstTurn: !resumeId, env: undefined });
      final = await claudeTurn(turn);
    }
  } finally {
    flushBuffered(true);
  }
  // Any tool the agent started but never reported back on is closed honestly.
  for (const [id, x] of tools) if (!x.done) turn.toolEnd(id, "(the agent did not report a result)", true);
  let text = final || streamed;
  if (final && (guard.sawInlineTag || /<(?:think|thinking|thought|reasoning)>/i.test(final))) {
    const stripped = stripInlineReasoningTags(final);
    text = stripped.text || streamed;
    if (!streamedThought && stripped.reasoning) streamedThought = stripped.reasoning;
  }
  input.emit({
    type: "assistant",
    text,
    ...(streamedThought ? { reasoning: streamedThought } : {}),
    accountId: `external:${def.id}`,
    ...(cfg.providerInstanceId ? { providerInstanceId: cfg.providerInstanceId } : {}),
    model: cfg.model ?? def.id,
    stop: "end",
  });
  return text;
};

/** Spawn, wire stdout/stderr, cancellation and exit; resolves once `finish` is called or the process ends. */
function driver(turn: Turn, args: string[], handle: (m: any, d: Driver) => void): Driver {
  const { input, def, cfg } = turn;
  const env = turn.env ?? agentEnv(input.role, def, cfg);
  const command = resolveAgentCommand(def, cfg, { craneHome: input.home, userHome: input.userHome }) ?? def.command!;
  let child: ChildProcess;
  try { child = spawnAgent(command, args, { cwd: input.role.workspace, env }); }
  catch (e: any) { throw new Error(redactText(String(e?.message ?? e))); }
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (s: string) => { stderr = (stderr + s).slice(-8_000); });
  let settled = false, resolveP!: (v: string) => void, rejectP!: (e: any) => void;
  const done = new Promise<string>((ok, no) => { resolveP = ok; rejectP = no; });
  const d: Driver = {
    child, done, cancelled: false,
    finish: (text) => { if (settled) return; settled = true; resolveP(text); setTimeout(() => d.kill(), 200).unref?.(); },
    fail: (e) => { if (settled) return; settled = true; rejectP(e); d.kill(); },
    kill: () => { try { child.stdin?.end(); } catch {} setTimeout(() => { try { if (child.exitCode === null) child.kill(); } catch {} }, 1_500).unref?.(); },
    write: (m) => { if (child.stdin?.writable) child.stdin.write(JSON.stringify(m) + "\n"); },
    onCancel: () => {},
    stderrTail: () => redactText(stderr.trim().split("\n").slice(-6).join("\n")).slice(0, 600),
  };
  let warned = false;
  const lines = new Lines(child, (m) => { try { handle(m, d); } catch (e) { d.fail(e); } }, () => {
    if (!warned) { warned = true; turn.status(`${def.label}: ignored a line that is not JSON`); }
    if (lines.bad > 500) d.fail(new Error(`${def.label} is not speaking its machine protocol (too many non-JSON lines)`));
  });
  child.on("error", (e: any) => d.fail(new Error(e?.code === "ENOENT"
    ? `${def.label} is not installed (${command} not found on PATH)${def.install ? `. Install: ${def.install}` : ""}`
    : redactText(`${def.label} could not start: ${e?.message ?? e}`))));
  child.on("close", (code, signal) => {
    if (d.cancelled) return d.fail(abortError());
    d.fail(new Error(`${def.label} exited ${signal ? `on ${signal}` : `with code ${code}`} before the turn finished${d.stderrTail() ? `: ${d.stderrTail()}` : ""}`));
  });
  const signal = input.signal;
  const onAbort = () => {
    if (settled) return;
    d.cancelled = true;
    try { d.onCancel(); } catch {}
    setTimeout(() => { if (!settled) d.fail(abortError()); }, 2_000).unref?.();
  };
  if (signal?.aborted) queueMicrotask(onAbort); else signal?.addEventListener("abort", onAbort, { once: true });
  done.finally(() => signal?.removeEventListener("abort", onAbort)).catch(() => {});
  const total = input.role.runtimeOptions?.timeouts?.totalMs;
  if (total) { const t = setTimeout(() => d.fail(new Error(`${def.label} did not finish within ${total} ms`)), total); t.unref?.(); done.finally(() => clearTimeout(t)).catch(() => {}); }
  return d;
}
interface Driver {
  child: ChildProcess; done: Promise<string>; cancelled: boolean;
  finish(text: string): void; fail(e: any): void; kill(): void; write(m: any): void;
  onCancel: () => void; stderrTail(): string;
}

// ── Claude Code (stream-json + control protocol) ──

async function claudeTurn(turn: Turn): Promise<string> {
  const { cfg, input } = turn;
  // Role args go first (e.g. a wrapper script, extra flags); the protocol flags follow.
  const args = [...(cfg.args ?? []), "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio"];
  if (turn.resumeId) args.push("--resume", turn.resumeId);
  if (cfg.model) args.push("--model", cfg.model);
  if (input.role.persona?.trim()) args.push("--append-system-prompt", input.role.persona.trim());
  let partial = false, text = "", ctl = 0;
  const d = driver(turn, args, (m, d) => {
    switch (m.type) {
      case "system": if (m.subtype === "init" && typeof m.session_id === "string") turn.saveSession(m.session_id); break;
      case "stream_event": {
        const ev = m.event ?? {};
        if (ev.type === "content_block_delta") {
          if (ev.delta?.type === "text_delta") { partial = true; turn.emitDelta(String(ev.delta.text ?? "")); }
          else if (ev.delta?.type === "thinking_delta") turn.emitThought(String(ev.delta.thinking ?? ""));
        }
        break;
      }
      case "assistant": {
        for (const b of m.message?.content ?? []) {
          if (b?.type === "text" && typeof b.text === "string") { text += b.text; if (!partial) turn.emitDelta(b.text); }
          if (b?.type === "tool_use" && typeof b.id === "string") turn.toolStart(b.id, CLAUDE_RISK[b.name] ?? "exec", toolRaw(b.name, b.input));
        }
        partial = false;
        break;
      }
      case "user": {
        for (const b of m.message?.content ?? []) if (b?.type === "tool_result" && typeof b.tool_use_id === "string")
          turn.toolEnd(b.tool_use_id, contentText(b.content), b.is_error !== true);
        break;
      }
      case "control_request": {
        const r = m.request ?? {};
        const reply = (response: any) => d.write({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
        if (r.subtype === "can_use_tool") {
          const id = typeof r.tool_use_id === "string" ? r.tool_use_id : `perm-${m.request_id}`;
          turn.ask(id, CLAUDE_RISK[r.tool_name] ?? "exec", toolRaw(r.tool_name, r.input)).then(
            (ok) => reply(ok ? { behavior: "allow", updatedInput: r.input ?? {} } : { behavior: "deny", message: "The user declined this action in Crane." }),
            () => reply({ behavior: "deny", message: "Crane could not ask the user." }),
          );
        } else d.write({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: `Crane does not handle ${String(r.subtype)}` } });
        break;
      }
      case "result": {
        if (typeof m.session_id === "string") turn.saveSession(m.session_id);
        if (m.is_error || (typeof m.subtype === "string" && m.subtype !== "success"))
          d.fail(new Error(`Claude Code: ${redactText(String(m.result ?? m.subtype ?? "error")).slice(0, 400)}`));
        else d.finish(typeof m.result === "string" ? m.result : text);
        break;
      }
    }
  });
  d.onCancel = () => d.write({ type: "control_request", request_id: `crane-int-${++ctl}`, request: { subtype: "interrupt" } });
  d.write({ type: "user", message: { role: "user", content: [{ type: "text", text: turn.prompt }] } });
  return d.done;
}

function toolRaw(name: string, input: any): Parameters<typeof craneCall>[2] {
  const i = input && typeof input === "object" ? input : {};
  return {
    command: i.command,
    path: i.file_path ?? i.notebook_path ?? i.path ?? i.pattern,
    url: i.url ?? i.query,
    tool: String(name ?? "tool"),
    ...(typeof i.reason === "string" ? { reason: i.reason } : {}),
  };
}
function contentText(c: any): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === "string" ? x : x?.type === "text" ? x.text : x?.type === "content" ? contentText(x.content) : x?.content ? contentText(x.content) : "")).filter(Boolean).join("\n");
  if (c && typeof c === "object" && typeof c.text === "string") return c.text;
  return c === undefined || c === null ? "" : JSON.stringify(c).slice(0, 2_000);
}

// ── Codex app-server ──

async function codexTurn(turn: Turn): Promise<string> {
  const { cfg, input, def } = turn;
  const args = resolveAgentArgs(def, cfg);
  let rpc!: Rpc, threadId = "", turnId = "", text = "";
  const d = driver(turn, args, (m) => rpc.handle(m));
  rpc = new Rpc(d.child, false, (method, p) => {
    switch (method) {
      case "item/agentMessage/delta": turn.emitDelta(String(p.delta ?? "")); break;
      case "item/reasoning/summaryTextDelta": case "item/reasoning/textDelta": turn.emitThought(String(p.delta ?? "")); break;
      case "item/started": codexItem(turn, p.item, false); break;
      case "item/completed": { const t = codexItem(turn, p.item, true); if (t !== undefined) text = t; break; }
      case "turn/completed": {
        const t = p.turn ?? {};
        if (t.status === "completed") d.finish(text);
        else if (t.status === "interrupted") d.fail(abortError());
        else d.fail(new Error(`Codex: ${redactText(String(t.error?.message ?? t.status ?? "turn failed")).slice(0, 400)}`));
        break;
      }
      case "error": if (p.willRetry !== true && p.error?.message) turn.status(`Codex: ${redactText(String(p.error.message)).slice(0, 200)}`); break;
    }
  }, async (method, p) => {
    if (method === "item/commandExecution/requestApproval") {
      const ok = await turn.ask(String(p.itemId ?? `cmd-${Date.now()}`), "exec", { command: p.command ?? p.reason, title: p.reason, ...(typeof p.reason === "string" ? { reason: p.reason } : {}) });
      return { decision: ok ? "accept" : "decline" };
    }
    if (method === "item/fileChange/requestApproval") {
      const ok = await turn.ask(String(p.itemId ?? `edit-${Date.now()}`), "write", { path: p.grantRoot ?? p.reason, title: p.reason, ...(typeof p.reason === "string" ? { reason: p.reason } : {}) });
      return { decision: ok ? "accept" : "decline" };
    }
    if (method === "item/permissions/requestApproval") {
      const ok = await turn.ask(String(p.itemId ?? `perm-${Date.now()}`), "exec", { command: p.reason ?? "request additional permissions", title: p.reason, ...(typeof p.reason === "string" ? { reason: p.reason } : {}) });
      return ok ? { permissions: p.permissions ?? {}, scope: "turn" } : { permissions: {} };
    }
    throw notFound(method);
  });
  d.child.on("close", () => rpc.failAll(new Error("Codex app-server exited")));
  d.onCancel = () => { if (threadId && turnId) rpc.request("turn/interrupt", { threadId, turnId }).catch(() => {}); };
  (async () => {
    await rpc.request("initialize", { clientInfo: CRANE_CLIENT });
    rpc.notify("initialized");
    const policy = { cwd: input.role.workspace, approvalPolicy: "on-request", sandbox: "workspace-write", ...(cfg.model ? { model: cfg.model } : {}) };
    let r: any;
    if (turn.resumeId) { try { r = await rpc.request("thread/resume", { threadId: turn.resumeId, ...policy }); } catch { r = undefined; turn.firstTurn = true; } }
    if (!r) r = await rpc.request("thread/start", policy);
    threadId = String(r?.thread?.id ?? "");
    if (!threadId) throw new Error("Codex did not return a thread id");
    turn.saveSession(threadId);
    const body = turn.firstTurn && input.role.persona?.trim() ? `${input.role.persona.trim()}\n\n---\n\n${turn.prompt}` : turn.prompt;
    const t = await rpc.request("turn/start", { threadId, input: [{ type: "text", text: body }] });
    turnId = String(t?.turn?.id ?? "");
    if (d.cancelled) d.onCancel();
  })().catch((e) => d.fail(e?.name === "AbortError" ? e : new Error(redactText(`Codex: ${e?.message ?? e}`))));
  return d.done;
}

/** Map a Codex item; returns the agent message text on completion. */
function codexItem(turn: Turn, item: any, completed: boolean): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const id = String(item.id ?? "");
  switch (item.type) {
    case "agentMessage": return completed && typeof item.text === "string" ? item.text : undefined;
    case "commandExecution":
      turn.toolStart(id, "exec", { command: item.command });
      if (completed) turn.toolEnd(id, String(item.aggregatedOutput ?? (item.exitCode !== undefined ? `exit ${item.exitCode}` : item.status ?? "")), item.status === "completed" && (item.exitCode ?? 0) === 0);
      return undefined;
    case "fileChange": {
      const paths = (Array.isArray(item.changes) ? item.changes : []).map((c: any) => c?.path).filter((p: any) => typeof p === "string");
      turn.toolStart(id, "write", { path: paths.join(", ") || "." });
      if (completed) turn.toolEnd(id, item.status === "completed" ? `edited ${paths.length} file(s): ${paths.join(", ")}` : `file change ${item.status}`, item.status === "completed");
      return undefined;
    }
    case "mcpToolCall":
      turn.toolStart(id, "exec", { command: `${item.server}/${item.tool}`, tool: `mcp:${item.server}/${item.tool}` });
      if (completed) turn.toolEnd(id, contentText(item.result?.content ?? item.error?.message ?? item.status), !item.error);
      return undefined;
    case "webSearch":
      turn.toolStart(id, "net", { url: item.query, tool: "webSearch" });
      if (completed) turn.toolEnd(id, `searched: ${item.query ?? ""}`, true);
      return undefined;
  }
  return undefined;
}

// ── ACP (Agent Client Protocol) ──

async function acpTurn(turn: Turn): Promise<string> {
  const { cfg, input, def } = turn;
  const args = resolveAgentArgs(def, cfg);
  let rpc!: Rpc, sessionId = "", text = "", loading = false;
  const d = driver(turn, args, (m) => rpc.handle(m));
  rpc = new Rpc(d.child, true, (method, p) => {
    if (method !== "session/update" || loading || (sessionId && p.sessionId !== sessionId)) return;
    const u = p.update ?? {};
    switch (u.sessionUpdate) {
      case "agent_message_chunk": { const t = contentText(u.content); text += t; turn.emitDelta(t); break; }
      case "agent_thought_chunk": turn.emitThought(contentText(u.content)); break;
      case "tool_call": {
        const id = String(u.toolCallId ?? "");
        turn.toolStart(id, ACP_RISK[u.kind] ?? "exec", acpRaw(u));
        if (u.status === "completed" || u.status === "failed") turn.toolEnd(id, contentText(u.content) || String(u.status), u.status === "completed");
        break;
      }
      case "tool_call_update": {
        const id = String(u.toolCallId ?? "");
        if (u.status === "completed" || u.status === "failed") {
          turn.toolStart(id, ACP_RISK[u.kind] ?? "exec", acpRaw(u));
          turn.toolEnd(id, contentText(u.content) || (u.rawOutput !== undefined ? contentText(u.rawOutput) : String(u.status)), u.status === "completed");
        }
        break;
      }
    }
  }, async (method, p) => {
    if (method === "session/request_permission") {
      const tc = p.toolCall ?? p.subject?.toolCall ?? {};
      const options: any[] = Array.isArray(p.options) ? p.options : [];
      if (d.cancelled) return { outcome: { outcome: "cancelled" } };
      const ok = await turn.ask(String(tc.toolCallId ?? `perm-${Date.now()}`), ACP_RISK[tc.kind] ?? "exec", acpRaw({ ...tc, title: tc.title ?? p.title ?? p.prompt }));
      if (d.cancelled) return { outcome: { outcome: "cancelled" } };
      const pick = options.find((o) => o.kind === (ok ? "allow_once" : "reject_once")) ?? options.find((o) => String(o.kind ?? "").startsWith(ok ? "allow" : "reject"));
      return pick ? { outcome: { outcome: "selected", optionId: pick.optionId } } : { outcome: { outcome: "cancelled" } };
    }
    throw notFound(method); // fs/* and terminal/* are not offered (capabilities say so)
  });
  d.child.on("close", () => rpc.failAll(new Error(`${def.label} exited`)));
  d.onCancel = () => { if (sessionId) rpc.notify("session/cancel", { sessionId }); };
  (async () => {
    const init = await rpc.request("initialize", {
      protocolVersion: 1, clientInfo: CRANE_CLIENT,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const caps = init?.agentCapabilities ?? {};
    const cwd = input.role.workspace;
    let sessionResp: any;
    if (turn.resumeId && caps.loadSession) {
      loading = true;
      try { sessionResp = await rpc.request("session/load", { sessionId: turn.resumeId, cwd, mcpServers: [] }); sessionId = turn.resumeId; }
      catch { sessionId = ""; turn.firstTurn = true; }
      finally { loading = false; }
    } else if (turn.resumeId) turn.firstTurn = true;
    if (!sessionId) {
      try { sessionResp = await rpc.request("session/new", { cwd, mcpServers: [] }); sessionId = String(sessionResp?.sessionId ?? ""); }
      catch (e: any) {
        if (e?.code === -32000 || /auth/i.test(String(e?.message))) {
          const how = def.login ? `${def.command ?? cfg.command} ${def.login.join(" ")}` : def.loginHint?.en ?? "sign in with the agent's own command";
          throw new Error(`${def.label} needs you to sign in first (${how}). Crane never handles its credentials.`);
        }
        throw e;
      }
      if (!sessionId) throw new Error(`${def.label} did not return a session id`);
    }
    if (cfg.model && sessionResp && typeof sessionResp === "object") {
      const configOpts = Array.isArray(sessionResp.configOptions) ? sessionResp.configOptions : [];
      const modelOpt = configOpts.find((o: any) => o?.category === "model" && typeof o?.id === "string");
      if (modelOpt) {
        if (modelOpt.currentValue !== cfg.model) {
          try { await rpc.request("session/set_config_option", { sessionId, configId: modelOpt.id, value: cfg.model }); }
          catch (err: any) { if (err?.code !== -32601) throw err; }
        }
      } else if (sessionResp.models && typeof sessionResp.models === "object" && sessionResp.models.currentModelId !== cfg.model) {
        try { await rpc.request("session/set_model", { sessionId, modelId: cfg.model }); }
        catch (err: any) { if (err?.code !== -32601) throw err; }
      }
    }
    turn.saveSession(sessionId);
    const body = turn.firstTurn && input.role.persona?.trim() ? `${input.role.persona.trim()}\n\n---\n\n${turn.prompt}` : turn.prompt;
    const r = await rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: body }] });
    const stop = String(r?.stopReason ?? "end_turn");
    if (stop === "cancelled") d.fail(abortError());
    else if (stop === "refusal") d.fail(new Error(`${def.label} refused this request`));
    else {
      if (stop === "max_tokens" || stop === "max_turn_requests") turn.status(`${def.label} stopped: ${stop}`);
      d.finish(text);
    }
  })().catch((e) => d.fail(e?.name === "AbortError" ? e : new Error(redactText(String(e?.message ?? e).startsWith(def.label) ? String(e.message) : `${def.label}: ${e?.message ?? e}`))));
  return d.done;
}

function acpRaw(u: any): Parameters<typeof craneCall>[2] {
  const raw = u.rawInput && typeof u.rawInput === "object" ? u.rawInput : {};
  const loc = Array.isArray(u.locations) ? u.locations.map((l: any) => l?.path).filter(Boolean).join(", ") : "";
  return {
    command: raw.command ?? raw.cmd,
    path: loc || raw.path || raw.file_path || raw.abs_path,
    url: raw.url,
    title: u.title,
    tool: typeof u.kind === "string" ? `acp:${u.kind}` : undefined,
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
  };
}

// ── detection & sign-in ──

export interface AgentStatus {
  id: string; label: string; vendor: string; transport: string; command?: string; installed: boolean | null;
  version?: string; signedIn: boolean | null; login?: string; loginHint?: { zh: string; en: string }; install?: string; docs?: string;
  profileEnv?: string; approvals: string; note?: { zh: string; en: string };
}

let cache: { at: number; list: AgentStatus[] } | undefined;
/** Which CLIs are installed and (where the vendor offers a status command) signed in. null = 未检测. */
export async function detectAgents(opts: { refresh?: boolean; env?: NodeJS.ProcessEnv; profiles?: Record<string, string | undefined>; craneHome?: string; userHome?: string } = {}): Promise<AgentStatus[]> {
  if (!opts.refresh && cache && Date.now() - cache.at < 60_000 && !opts.env) return cache.list;
  const { AGENTS } = await import("./catalog.ts");
  const list = await Promise.all(AGENTS.map(async (def): Promise<AgentStatus> => {
    const resolvedCmd = resolveAgentCommand(def, {}, { craneHome: opts.craneHome, userHome: opts.userHome, env: opts.env }) ?? def.command;
    const base: AgentStatus = {
      id: def.id, label: def.label, vendor: def.vendor, transport: def.transport, command: resolvedCmd, installed: null, signedIn: null,
      login: def.login && resolvedCmd ? [resolvedCmd, ...def.login].join(" ") : undefined, loginHint: def.loginHint, install: def.install, docs: def.docs,
      profileEnv: def.profileEnv, approvals: def.approvals, note: def.note,
    };
    if (!resolvedCmd) return base;
    const env = scrubbedEnv(opts.env ?? process.env, { set: profileEnv(def, opts.profiles?.[def.id]), forbidValues: knownSecretValues() });
    if (!whichSync(resolvedCmd, env)) return { ...base, installed: false };
    const v = await runOnce(resolvedCmd, ["--version"], env);
    if (v.missing) return { ...base, installed: false };
    const out: AgentStatus = { ...base, installed: v.code === 0, version: v.code === 0 ? redactText(v.out.trim().split("\n")[0] ?? "").slice(0, 80) : undefined };
    if (out.installed && def.status) {
      const s = await runOnce(resolvedCmd, def.status.args, env);
      const r = def.status.parse(s.code, s.out);
      out.signedIn = r === undefined ? null : r;
    }
    return out;
  }));
  if (!opts.env) cache = { at: Date.now(), list };
  return list;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/**
 * Start the vendor's own sign-in in a visible terminal on this computer, or just report the command.
 * Crane never sees what the user types there; credentials stay in the vendor's store.
 */
export function startLogin(id: string, profileDir: string | undefined, launch = process.env.CRANE_NO_TERMINAL !== "1"): { command: string; launched: boolean; hint?: { zh: string; en: string } } {
  const def = agentDef(id);
  if (!def) throw Object.assign(new Error("this client has no Crane-native sign-in command"), { status: 400 });
  const cmdName = resolveAgentCommand(def, {}, { env: process.env }) ?? def.command;
  if (!cmdName || !def.login) {
    const cmd = cmdName ? `${Object.entries(profileEnv(def, profileDir)).map(([k, v]) => `${k}=${shq(v)} `).join("")}${cmdName}` : "";
    return { command: cmd, launched: false, hint: def.loginHint };
  }
  const envs = profileEnv(def, profileDir);
  const loginArgs = def.id === "antigravity" && profileDir
    ? ["acp", "--login", "--gemini-dir", profileDir, "--app-data-dir", "antigravity-acp"]
    : def.login;
  const cmdParts = [cmdName, ...loginArgs].map((a) => (/[\s]/.test(a) ? `"${a}"` : a)).join(" ");
  const posix = `${Object.entries(envs).map(([k, v]) => `${k}=${shq(v)} `).join("")}${cmdParts}`;
  const display = process.platform === "win32"
    ? `${Object.entries(envs).map(([k, v]) => `set "${k}=${v}" && `).join("")}${cmdParts}`
    : posix;
  if (!launch) return { command: display, launched: false };
  try {
    if (process.platform === "win32") {
      // cmd /k re-parses the line: refuse to launch when an argument (e.g. a profile path) carries cmd metacharacters.
      if ([cmdName, ...loginArgs].some((a) => WIN_CMD_META.test(a))) return { command: display, launched: false };
      // The new console inherits the profile env; the command line itself carries no user data.
      const env = { ...process.env, ...envs };
      spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "start", "\"Crane sign-in\"", "cmd", "/k", cmdParts], { env, detached: true, stdio: "ignore", windowsHide: false }).on("error", () => { /* missing terminal/osascript must not crash Core (B42) */ }).unref();
      return { command: display, launched: true };
    }
    if (process.platform === "darwin") {
      const script = `tell application "Terminal" to do script ${JSON.stringify(posix)}\ntell application "Terminal" to activate`;
      spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" }).on("error", () => { /* missing terminal/osascript must not crash Core (B42) */ }).unref();
      return { command: display, launched: true };
    }
    const term = whichSync("x-terminal-emulator") ?? whichSync("gnome-terminal") ?? whichSync("konsole") ?? whichSync("xterm");
    if (!term) return { command: display, launched: false };
    spawn(term, ["-e", "sh", "-c", `${posix}; echo; echo 'Done. You can close this window.'; read _`], { detached: true, stdio: "ignore" }).on("error", () => { /* missing terminal/osascript must not crash Core (B42) */ }).unref();
    return { command: display, launched: true };
  } catch { return { command: display, launched: false }; }
}

const WIN_CMD_META = /[&|<>^%"\r\n]/;

/** Test hook. */
export function _resetAgentCache() { cache = undefined; }
