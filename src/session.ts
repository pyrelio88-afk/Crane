/**
 * 会话事件日志（crash-safe）：每一步（用户消息、模型回复、工具调用/结果、审批请求/决定、
 * 用哪个账号、错误、回合结束）都在发生时追加一行 JSONL，事件 ID 单调递增。
 * 模型历史由事件推导（"model-visible means logged"），SSE 可用 Last-Event-ID / ?since= 回放。
 * Loosely modelled on ACP `session/update` notifications; v0.1 transcripts (one Message per line)
 * are migrated in place on first open (the original is kept as <sid>.jsonl.v1, uniquely suffixed if needed).
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, ftruncateSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Message, Risk, Rule, ToolCall, Usage } from "./types.ts";
import type { Mode, TodoItem, TurnStatus } from "./types/session.ts";
import { redactDeep } from "./security/redact.ts";
import { isRecoveryTurnStatus, recoveryDigest, recoveryFdStampId, recoveryFileStamp, type SettledSessionSummary } from "./session-recovery-index.ts";

/** Persisted session updates. */
export type SessionUpdate =
  | { type: "session_start"; v: 2; roleId: string; skipGreeting?: boolean }
  | { type: "user"; text: string; model?: string; providerInstanceId?: string; roleCardId?: string | null; images?: string[]; snapshot?: string; queueId?: string; continued?: boolean /* LV-C02: a finish-gate message inside the running turn */ }
  | { type: "assistant"; text: string; reasoning?: string; reasoningSignature?: string; toolCalls?: ToolCall[]; accountId?: string; providerInstanceId?: string; providerLabel?: string; accountLabel?: string; model?: string; usage?: Usage; stop?: string }
  | { type: "tool_call"; call: ToolCall; risk: Risk }
  | { type: "approval"; requestId: string; call: ToolCall; risk: Risk; resources: string[]; suggested: Rule[]; reason: string; modelReason?: string; kind?: "tool" | "plan"; plan?: string }
  | { type: "approval_decision"; requestId: string; allow: boolean; scope: "once" | "session" | "always"; by?: string; rules?: Rule[]; mode?: Mode; feedback?: string }
  | { type: "mode"; mode: Mode; by?: string }
  | { type: "todo"; items: TodoItem[] }
  | { type: "plan"; plan: string; status: "proposed" | "approved" | "rejected" | "noted"; feedback?: string }
  | { type: "checkpoint"; checkpointId: string; label: string; kind: string; tool?: string; callId?: string; reused: boolean }
  | { type: "rewind"; to: string; label: string; safety: string; files: string[] }
  | { type: "skill_loaded"; name: string; hash: string; path: string; source: string; allowedTools?: string[] }
  | { type: "tool_result"; callId: string; name: string; output: string; ok: boolean; spilled?: string; fullLength?: number }
  | { type: "account"; accountId: string; model: string; providerInstanceId?: string }
  | { type: "attempt_failed"; accountId: string; model: string; kind: string; status?: number; message: string }
  | { type: "routing"; trace: import("./routing.ts").RouteTrace }
  | { type: "forked"; fromSessionId: string; upToEventId: number }
  | { type: "model_switched"; from?: string | null; to: string; by?: string }
  | { type: "handoff_compacted"; fromRuntime?: string; toRuntime: string; toModel?: string; toInstanceId?: string; brief: string; pendingCommentsCount?: number; configuration?: { execution?: import("./execution-selection.ts").ExecutionSelection | null; providerInstanceId?: string; model?: string; runtime?: "chat" | "agent" } }
  | { type: "queued"; queueId: string; text: string; mode: "queue" | "steer" }
  | { type: "error"; text: string }
  /** contextDropFrom (optional): the turn's events from that id up to this one never reach the model (a stopped or failed Bot turn). */
  | { type: "done"; text: string; status: TurnStatus; coolUntil?: number; contextDropFrom?: number }
  /** Older history replaced by a summary. Messages from events with id >= keepFrom stay verbatim. */
  | { type: "compaction"; summary: string; keepFrom: number; coveredUpTo: number; tokensBefore: number; tokensAfter: number; window: number; by: "auto" | "manual"; focus?: string; accountId?: string; model?: string; constraints?: string[]; droppedInSummary?: number;
      /** reset (optional): a cleared conversation — nothing before keepFrom reaches the model, and no summary head is added. */
      reset?: boolean };

/** Live-only updates: never written, carry no id. */
export type Ephemeral =
  | { type: "delta"; text: string; snapshot?: boolean }
  | { type: "thought"; text: string }
  | { type: "status"; text: string };

export type StoredEvent = SessionUpdate & { id: number; ts: number; turn: number };
export type AnyEvent = StoredEvent | Ephemeral;
export type Listener = (e: AnyEvent) => void;

export const PERSISTED = new Set([
  "session_start", "user", "assistant", "tool_call", "approval", "approval_decision", "tool_result", "account", "attempt_failed", "routing", "error", "done",
  "compaction", "mode", "todo", "plan", "skill_loaded", "checkpoint", "rewind", "forked", "model_switched", "handoff_compacted", "queued",
]);

/** A session file whose complete lines do not parse. The file is left byte-for-byte untouched. */
export class SessionCorruptError extends Error {
  readonly status = 409;
  readonly code = "session_corrupt";
  readonly path: string;
  constructor(path: string) {
    super("Session log is corrupt; refusing to load.");
    this.name = "SessionCorruptError";
    this.path = path;
  }
}

function isToolCall(value: unknown): value is ToolCall {
  if (!value || typeof value !== "object") return false;
  const call = value as Partial<ToolCall>;
  return typeof call.id === "string" && typeof call.name === "string" &&
    !!call.args && typeof call.args === "object" && !Array.isArray(call.args);
}

export function validStoredEvent(event: Record<string, unknown>, lastId: number, turn: number): boolean {
  if (!event || Array.isArray(event) || typeof event.type !== "string" || !event.type.length ||
      typeof event.id !== "number" || !Number.isSafeInteger(event.id) || event.id <= lastId ||
      typeof event.turn !== "number" || !Number.isSafeInteger(event.turn) || event.turn < turn) return false;
  // Validate the fields consumed dereferencing strings, arrays, or calls during replay.
  // Unknown event types can still be preserved by older Crane clients.
  switch (event.type) {
    case "user":
      return typeof event.text === "string" &&
        (event.images === undefined || (Array.isArray(event.images) && event.images.every((image) => typeof image === "string")));
    case "assistant":
      return typeof event.text === "string" &&
        (event.toolCalls === undefined || (Array.isArray(event.toolCalls) && event.toolCalls.every(isToolCall)));
    case "tool_call":
      return isToolCall(event.call);
    case "approval":
      return typeof event.requestId === "string" && isToolCall(event.call);
    case "tool_result":
      return typeof event.callId === "string" && typeof event.output === "string";
    default:
      return true;
  }
}

export class SessionLog {
  path: string;
  roleId: string;
  lastId = 0;
  turn = 0;
  running = false;
  private events: StoredEvent[] = [];
  private subs = new Set<Listener>();
  private partial = "";
  // A failed append may have written some or all bytes. Reopen to reconcile with disk before retrying.
  // SessionLog assumes a single writer; this is not cross-process locking.
  private writeFailed = false;
  protected readonly checkOwner?: () => void;
  private settledSummary?: SettledSessionSummary;

  constructor(path: string, roleId: string, indexSettled = false) {
    this.path = path;
    this.roleId = roleId;
    this.load(indexSettled);
  }

  private load(indexSettled: boolean) {
    // Corruption is reported as SessionCorruptError (status 409) so callers can isolate one bad file
    // without taking down startup, lists or search. Bytes on disk are never modified in that case.
    const stamp = indexSettled ? recoveryFileStamp(this.path) : undefined;
    let original: Buffer, fdStampId: string | undefined, fd: number | undefined;
    try {
      fd = openSync(this.path, "r");
      original = readFileSync(fd);
      if (stamp) fdStampId = recoveryFdStampId(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const parsed: any[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let repairAt: number | undefined;
    let firstUserOffset: number | undefined;
    for (let start = 0; start < original.length;) {
      const newline = original.indexOf(10, start);
      const end = newline < 0 ? original.length : newline;
      try {
        const line = decoder.decode(original.subarray(start, end));
        if (line.trim()) {
          const event = JSON.parse(line);
          parsed.push(event);
          if (stamp && firstUserOffset === undefined && event?.type === "user") firstUserOffset = start;
        }
      } catch {
        // Only an unterminated, syntactically invalid final fragment is recoverable.
        // Never include parser errors or record contents (which may contain secrets).
        if (newline >= 0) throw new SessionCorruptError(this.path);
        repairAt = start;
      }
      start = end + 1;
    }
    if (parsed.length && parsed.every((x) => x && typeof x.role === "string" && typeof x.content === "string" && x.type === undefined)) {
      this.migrateV1(parsed as Message[], original);
      return;
    }
    let lastId = 0, turn = 0;
    for (const e of parsed) {
      // Valid JSON with a broken envelope is corruption even at EOF, not a torn write.
      if (!validStoredEvent(e, lastId, turn)) throw new SessionCorruptError(this.path);
      lastId = e.id;
      turn = e.turn;
    }
    // Validate the entire prefix before changing anything, including making a backup.
    if (repairAt !== undefined) {
      this.backup(original, `corrupt-${randomUUID()}`);
      const fd = openSync(this.path, "r+");
      try { ftruncateSync(fd, repairAt); fsyncSync(fd); } finally { closeSync(fd); }
    } else if (original.length && original[original.length - 1] !== 10) {
      // A complete last event without LF must not concatenate with the next append.
      appendFileSync(this.path, "\n", { flush: true });
    }
    this.events = parsed;
    this.lastId = lastId;
    this.turn = turn;
    const last = this.events.at(-1);
    const endsWithJsonObjectLf = original.at(-1) === 10 &&
      (original.at(-2) === 125 || (original.at(-2) === 13 && original.at(-3) === 125));
    if (last?.type === "done" && isRecoveryTurnStatus(last.status) && stamp &&
        original.length === stamp.size && endsWithJsonObjectLf && repairAt === undefined && fdStampId === stamp.id) {
      this.settledSummary = {
        metadata: {
          stamp: stamp.id,
          digest: recoveryDigest(original),
          firstUserOffset,
          lastEventId: last.id,
          turnStatus: last.status,
        },
        title: this.title(),
      };
    }
  }

  /** Summary of exact bytes that passed the ordinary parser in an indexable recovery scan. */
  verifiedSettledSummary() { return this.settledSummary; }

  /** Preserve exact bytes durably, without replacing any earlier recovery copy. */
  private backup(original: Buffer, suffix: string) {
    let path = `${this.path}.${suffix}`;
    for (;;) {
      try {
        writeFileSync(path, original, { flag: "wx", mode: 0o600, flush: true });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        path = `${this.path}.${suffix}-${randomUUID()}`;
      }
    }
  }

  /** v0.1 stored one Message per line. Convert to events and keep the original beside it. */
  private migrateV1(msgs: Message[], original: Buffer) {
    const ts = statSync(this.path).mtimeMs;
    const out: StoredEvent[] = [];
    let id = 0, turn = 0;
    const push = (u: SessionUpdate) => out.push({ ...redactDeep(u), id: ++id, ts, turn } as StoredEvent);
    push({ type: "session_start", v: 2, roleId: this.roleId });
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role === "user") {
        if (turn > 0) push({ type: "done", text: "", status: "done" });
        turn++;
        push({ type: "user", text: m.content });
      } else if (m.role === "assistant") {
        const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls.filter(isToolCall) : undefined;
        push({ type: "assistant", text: m.content, toolCalls });
      } else if (m.role === "tool" && typeof m.toolCallId === "string") {
        push({ type: "tool_result", callId: m.toolCallId, name: m.toolName ?? "", output: m.content, ok: !m.content.startsWith("error:") });
      }
    }
    if (turn > 0) {
      const lastAssistant = [...out].reverse().find((e) => e.type === "assistant") as any;
      push({ type: "done", text: lastAssistant?.text ?? "", status: "done" });
    }
    this.backup(original, "v1");
    const temp = `${this.path}.migrate-${randomUUID()}`;
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, out.map((e) => JSON.stringify(e)).join("\n") + "\n");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, this.path);
    } finally { if (existsSync(temp)) unlinkSync(temp); }
    this.events = out;
    this.lastId = id;
    this.turn = turn;
  }

  /** Append and flush one update before committing memory or broadcasting it. */
  append(u: SessionUpdate): StoredEvent {
    if (this.writeFailed) throw new Error("Session log write failed; reopen before appending.");
    this.settledSummary = undefined;
    if (this.lastId === 0 && u.type !== "session_start") this.append({ type: "session_start", v: 2, roleId: this.roleId });
    const id = this.lastId + 1;
    const turn = this.turn + (startsTurn(u) ? 1 : 0);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(turn)) throw new Error("Session log counters exhausted.");
    // Secrets never reach disk (and so never reach the model's derived history either): see security/redact.ts.
    const e = { ...redactDeep(u), id, ts: Date.now(), turn } as StoredEvent;
    const line = JSON.stringify(e) + "\n";
    this.checkOwner?.(); // Also recheck after an implicit session_start notified subscribers.
    try {
      appendFileSync(this.path, line, { flush: true });
    } catch {
      // Even an fsync failure can leave a complete record. Do not reuse its id on this instance.
      this.writeFailed = true;
      throw new Error("Session log write failed; reopen before appending.");
    }
    this.lastId = id;
    this.turn = turn;
    this.events.push(e);
    if (u.type === "assistant" || u.type === "user" || u.type === "done") this.partial = "";
    this.broadcast(e);
    return e;
  }

  /** Broadcast a live-only update (token deltas, status). */
  ephemeral(e: Ephemeral) {
    if (e.type === "delta") this.partial += e.text;
    this.broadcast(e);
  }

  private broadcast(e: AnyEvent) {
    for (const fn of [...this.subs]) try { fn(e); } catch { /* a broken subscriber must not break the turn */ }
  }
  /** Live subscribers (SSE streams, room/channel bridges): a session with any is never evicted from the engine's cache. */
  get subscriberCount() { return this.subs.size; }

  /** Events with id > since. */
  since(since = 0, limit?: number): StoredEvent[] {
    if (Number.isNaN(since)) return [];
    // Imported logs may have gaps in their IDs, but IDs are always increasing.
    let low = 0;
    let high = this.events.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (this.events[middle].id <= since) low = middle + 1;
      else high = middle;
    }
    return this.events.slice(low, limit === undefined ? undefined : low + limit);
  }

  all(): StoredEvent[] { return this.events; }

  get partialText(): string { return this.partial; }

  /**
   * Replay everything after `since`, then stream live. If a reply is being streamed right now,
   * the text so far arrives as one `delta` snapshot so a reconnecting phone catches up mid-sentence.
   */
  subscribe(fn: Listener, since = 0): () => void {
    for (const e of this.since(since)) fn(e);
    if (this.running && this.partial) fn({ type: "delta", text: this.partial, snapshot: true });
    this.subs.add(fn);
    return () => { this.subs.delete(fn); };
  }

  /** The unfinished last turn, if any (no `done` after the last `user`). */
  openTurn(): null | {
    turn: number;
    pendingCalls: ToolCall[];                       // tool calls without a result
    awaiting: { requestId: string; call: ToolCall }[]; // approvals asked but never answered
  } {
    let lastUser = -1;
    for (let i = this.events.length - 1; i >= 0; i--) if (startsTurn(this.events[i])) { lastUser = i; break; }
    if (lastUser < 0) return null;
    const tail = this.events.slice(lastUser);
    if (tail.some((e) => e.type === "done")) return null;
    const results = new Set(tail.filter((e) => e.type === "tool_result").map((e: any) => e.callId));
    const lastAssistant = [...tail].reverse().find((e) => e.type === "assistant") as any;
    const pendingCalls: ToolCall[] = (lastAssistant?.toolCalls ?? []).filter((c: ToolCall) => !results.has(c.id));
    const decided = new Set(tail.filter((e) => e.type === "approval_decision").map((e: any) => e.requestId));
    const awaiting = tail
      .filter((e: any) => e.type === "approval" && !decided.has(e.requestId) && pendingCalls.some((c) => c.id === e.call.id))
      .map((e: any) => ({ requestId: e.requestId, call: e.call }));
    return { turn: this.turn, pendingCalls, awaiting };
  }

  /**
   * Model-visible history derived from the log (the full history, ignoring compactions). Tool calls left
   * without a result by an interrupted turn get a synthetic "interrupted" result so the wire stays valid —
   * except the very last assistant step of a still-open turn, which a resume will answer.
   */
  messages(): Message[] {
    return this.entries(0).map((e) => e.msg);
  }

  /** Messages derived from events with id >= fromId, each tagged with the event id it came from. */
  entries(fromId = 0): { id: number; msg: Message }[] {
    const out: { id: number; msg: Message }[] = [];
    let pending: { id: number; calls: ToolCall[] } = { id: 0, calls: [] };
    const fill = () => {
      for (const c of pending.calls) out.push({ id: pending.id, msg: { role: "tool", toolCallId: c.id, toolName: c.name, content: "error: interrupted (Crane stopped before this tool finished)" } });
      pending = { id: 0, calls: [] };
    };
    const open = this.openTurn();
    const dropped = droppedRanges(this.events);
    for (const e of this.events) {
      if (e.id < fromId) continue;
      if (dropped.some(([from, to]) => e.id >= from && e.id <= to)) continue;
      if (e.type === "user") { fill(); out.push({ id: e.id, msg: { role: "user", content: e.snapshot ? `${e.snapshot}\n\n${e.text}` : e.text, ...(e.images?.length ? { images: e.images.map((path) => ({ path, mime: "" })) } : {}) } }); }
      else if (e.type === "assistant") {
        fill();
        out.push({
          id: e.id,
          msg: {
            role: "assistant", content: e.text, toolCalls: e.toolCalls?.length ? e.toolCalls : undefined,
            reasoning: e.reasoning, reasoningSignature: e.reasoningSignature,
          },
        });
        pending = { id: e.id, calls: [...(e.toolCalls ?? [])] };
      } else if (e.type === "tool_result") {
        // A result whose call was summarised away by a compaction has nothing to attach to.
        if (!pending.calls.some((c) => c.id === e.callId) && !out.some((o) => o.msg.toolCalls?.some((c) => c.id === e.callId))) continue;
        out.push({ id: e.id, msg: { role: "tool", toolCallId: e.callId, toolName: e.name, content: e.output } });
        pending.calls = pending.calls.filter((c) => c.id !== e.callId);
      }
    }
    if (!open) fill();
    return out;
  }

  /** The latest compaction, if any. */
  lastCompaction(): Extract<StoredEvent, { type: "compaction" }> | undefined {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].type === "compaction") return this.events[i] as any;
    return undefined;
  }

  /** What the model sees: the latest compaction summary (if any) plus the verbatim tail after it. */
  view(): { compaction?: Extract<StoredEvent, { type: "compaction" }>; entries: { id: number; msg: Message }[] } {
    const c = this.lastCompaction();
    return { compaction: c, entries: this.entries(c ? c.keepFrom : 0) };
  }

  /** Events of the current (last) turn. */
  currentTurn(): StoredEvent[] {
    let i = this.events.length - 1; while (i >= 0 && !startsTurn(this.events[i])) i--;
    return i < 0 ? [] : this.events.slice(i);
  }

  /** Latest event of a type (e.g. the current todo list or mode). */
  latest<T extends StoredEvent["type"]>(type: T): Extract<StoredEvent, { type: T }> | undefined {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].type === type) return this.events[i] as any;
    return undefined;
  }

  /** What a running turn is doing right now (BotArk BotListItem activityPhrase, ): the newest tool call still
   *  without its result, or null when the turn is between tools. */
  activity(): TurnActivity | null { return turnActivity(this.currentTurn()); }

  title(): string {
    const u = this.events.find((e) => e.type === "user");
    return u ? u.text.slice(0, 60) : "";
  }
}

export interface TurnActivity { tool: string; arg: string }
const startsTurn = (e: { type: string; continued?: unknown }) => e.type === "user" && e.continued !== true; // LV-C02: a gate continuation opens no turn

/** Event-id ranges a `done` with contextDropFrom took out of the model's history. */
function droppedRanges(events: readonly StoredEvent[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const e of events) {
    if (e.type === "done" && Number.isSafeInteger(e.contextDropFrom)) out.push([e.contextDropFrom!, e.id]);
  }
  return out;
}

/** The newest open tool call of a turn's events, its argument cut to something a sidebar line can carry. */
export function turnActivity(events: readonly any[]): TurnActivity | null {
  const done = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "tool_result") done.add(String(e.callId));
    else if (e?.type === "tool_call" && e.call && !done.has(String(e.call.id))) return { tool: String(e.call.name || ""), arg: activityArg(e.call) };
  }
  return null;
}
function activityArg(call: { name?: string; args?: Record<string, unknown> }): string {
  const a = call.args || {};
  const pick = (v: unknown) => (typeof v === "string" ? v : "");
  let s = pick(a.path) ? String(a.path).split(/[\\/]/).filter(Boolean).pop() || "" : pick(a.command) || pick(a.url).replace(/^https?:\/\//, "").split("/")[0] || pick(a.pattern) || pick(a.query) || pick(a.name);
  s = s.replace(/\s+/g, " ").trim();
  return s.length > 40 ? s.slice(0, 39) + "…" : s;
}
