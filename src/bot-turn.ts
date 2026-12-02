/**
 * 原生 Bot 回合的终态与模型上下文（RB2：BL-01 / BU-09 / BL-02，ADR-0010）。
 *
 * Bot 的模型上下文来自 bot-memory 下的会话日志（SessionLog），界面转写来自 bots/<id>.json。两份记录只在
 * 「已确认」的回合上保持一致：
 * - 成功：会话日志写 done(status=done)；转写写 user + assistant。
 * - 停止 / 失败：会话日志写 done(status=cancelled|error, contextDropFrom=本回合 user 的事件 id)，
 *   这一回合从此不进模型上下文；停止时转写写 user + 已流出部分（两行都标 status=cancelled），失败时转写不写。
 *   失败只有在本回合还没有工具调用 / 结果时才算「可重试」（评审 S-1），否则维持待确认。
 * - 崩溃留下的未结束回合：下一回合开始前补一个 done(status=interrupted)；没有最终回复的回合同样剔出上下文。
 * - 清空对话：会话日志追加一条 compaction(reset=true, keepFrom=下一事件)，不删文件；旧数据格式只多了可选字段。
 */
import { existsSync } from "node:fs";
import { SessionLog, type StoredEvent } from "./session.ts";

/** The session-log id of a Bot conversation (scope / UI session), the same everywhere it is derived. */
export function botSessionId(botId: string, scope?: string, sessionId?: string): string {
  return (sessionId || (scope ? `bot-${botId}-${scope.replace(/[^\w-]/g, "-")}` : `bot-${botId}`)).replace(/[^\w-]/g, "-");
}

/**
 * A turn the log still holds open (Crane stopped mid-turn) is closed before the next one starts.
 * A turn that already has a final answer (older logs never wrote `done` for Bot turns) stays in the context;
 * one without a final answer is dropped from it.
 */
export function closeOpenBotTurn(log: SessionLog): void {
  if (!log.openTurn()) return;
  const turn = log.currentTurn();
  const user = turn[0];
  const lastAssistant = [...turn].reverse().find((e) => e.type === "assistant") as Extract<StoredEvent, { type: "assistant" }> | undefined;
  const answered = turn.at(-1)?.type === "assistant" && lastAssistant && !lastAssistant.toolCalls?.length;
  log.append(answered
    ? { type: "done", text: lastAssistant.text, status: "done" }
    : { type: "done", text: "", status: "interrupted", ...(user ? { contextDropFrom: user.id } : {}) });
}

/** Close a Bot turn in the session log. A stopped or failed turn is taken out of the model context. */
export function settleBotTurn(log: SessionLog, userEventId: number, status: "done" | "cancelled" | "error", text: string): void {
  log.append(status === "done"
    ? { type: "done", text, status }
    : { type: "done", text, status, contextDropFrom: userEventId });
}

/** Clear a Bot conversation's model context without deleting the log (a truncation marker). */
export function resetBotContext(path: string, roleId: string): boolean {
  if (!existsSync(path)) return false;
  const log = new SessionLog(path, roleId);
  if (!log.all().length) return false;
  closeOpenBotTurn(log);
  const coveredUpTo = log.lastId;
  log.append({
    type: "compaction", summary: "", keepFrom: coveredUpTo + 1, coveredUpTo,
    tokensBefore: 0, tokensAfter: 0, window: 0, by: "manual", reset: true,
  });
  return true;
}

/** The error a stopped Bot turn ends with: the partial reply rides along so the caller can show and store it. */
/** QA1 NT-UI-02: the model hit its output limit; the streamed part is a real (truncated) reply, not a failed send. */
export function botTruncatedError(partial: string, cause?: unknown): Error {
  return Object.assign(new Error(String((cause as any)?.message ?? "truncated")), { truncated: true, partial, cause });
}

export function botCancelledError(partial: string, cause?: unknown): Error {
  return Object.assign(new Error("cancelled"), { name: "AbortError", cancelled: true, partial, cause });
}

/**
 * RB2 review S-1: whether the turn that began at `userEventId` already asked for or ran a tool. Such a turn is not
 * retryable as-is (SPEC §9 idempotent retry): a resend would run the same tool steps again.
 */
export function botTurnRanTools(log: SessionLog, userEventId: number): boolean {
  return log.since(userEventId).some((e) => e.type === "tool_call" || e.type === "tool_result"
    || (e.type === "assistant" && Boolean(e.toolCalls?.length)));
}

/**
 * RB2 快审 S-1′: a turn that already ran a tool has committed side effects, so whatever the upstream says next
 * (429/503/400, a dropped socket…) it must never be judged "definitely not accepted" — a retry would replay the tool.
 */
export function botTurnAccepted(error: unknown): unknown {
  const err = error && typeof error === "object" ? error : new Error(String(error ?? "bot turn failed"));
  return Object.assign(err, { accepted: true });
}

/** Mark a failed turn as never committed: Crane owns the whole conversation, so a retry cannot double-deliver. */
export function botNotCommitted(error: unknown): unknown {
  if (error && typeof error === "object") Object.assign(error, { notAccepted: true });
  return error;
}
