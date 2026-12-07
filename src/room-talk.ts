/**
 * 角色之间的对话：护栏和停因（纯函数，rooms.ts 和测试都用）。
 *
 * - 相似度：去掉空白、标点和 @点名之后，按相邻两字（bigram）算 Dice 系数。中英文都能用，不依赖分词。
 * - 重复：一条回复和这一段里任何更早的回复几乎一样（≥ REPEAT_SIMILARITY）。
 * - 来回打转：最后四条在两位之间交替，且每一位的两条彼此很像（≥ PINGPONG_SIMILARITY）——两人在原地转圈。
 * - 一致：每位成员最近一条都带了同意标记（【同意】/ [agree]）。
 */

import { redactLogText } from "./security/redact.ts";

export type StopReason = "turns" | "tokens" | "cost" | "loop" | "pingpong" | "agree" | "concluded" | "quiet" | "replies" | "user" | "error";

export const REPEAT_SIMILARITY = 0.88;
export const PINGPONG_SIMILARITY = 0.6;

/** What a reply says, without the parts that do not carry meaning (spacing, punctuation, who it names). */
export function normalizeReply(text: string): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/@[^\s@,，。.!！?？:：]+/g, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const cs = [...s];
  if (cs.length === 1) m.set(cs[0], 1);
  for (let i = 0; i + 1 < cs.length; i++) { const g = cs[i] + cs[i + 1]; m.set(g, (m.get(g) ?? 0) + 1); }
  return m;
}

/** 0 … 1; two empty replies are not "similar" (an empty reply is a pass, handled elsewhere). */
export function similarity(a: string, b: string): number {
  const x = normalizeReply(a), y = normalizeReply(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = bigrams(x), B = bigrams(y);
  let both = 0, na = 0, nb = 0;
  for (const v of A.values()) na += v;
  for (const v of B.values()) nb += v;
  for (const [g, v] of A) both += Math.min(v, B.get(g) ?? 0);
  return na + nb ? (2 * both) / (na + nb) : 0;
}

export type Spoken = { from: string; text: string };

/** Loop check after a new reply (the last item of `said`): "loop", "pingpong" or null. */
export function loopCheck(said: Spoken[]): "loop" | "pingpong" | null {
  const last = said[said.length - 1];
  if (!last || !normalizeReply(last.text)) return null;
  // Short replies ("好的", "ok") repeat naturally between people; they only count when the same member says them again.
  const short = [...normalizeReply(last.text)].length < 6;
  for (let i = said.length - 2; i >= 0; i--) {
    if (short && said[i].from !== last.from) continue;
    if (similarity(said[i].text, last.text) >= REPEAT_SIMILARITY) return "loop";
  }
  if (said.length >= 4) {
    const [a1, b1, a2, b2] = said.slice(-4);
    if (a1.from === a2.from && b1.from === b2.from && a1.from !== b1.from
      && similarity(a1.text, a2.text) >= PINGPONG_SIMILARITY && similarity(b1.text, b2.text) >= PINGPONG_SIMILARITY) return "pingpong";
  }
  return null;
}

const AGREE = /(【\s*同意\s*】|\[\s*agree\s*\]|［\s*同意\s*］)/i;
export function saysAgree(text: string): boolean { return AGREE.test(text ?? ""); }
const CONCLUDE = /(【\s*结论\s*】|\[\s*conclusion\s*\])/i;
/** A reply that wraps the discussion up (【结论】…). */
export function saysConclusion(text: string): boolean { return CONCLUDE.test(text ?? ""); }
/** Every member's latest reply carries the agree mark. */
export function allAgree(members: string[], said: Spoken[]): boolean {
  if (members.length < 2) return false;
  return members.every((m) => { const last = [...said].reverse().find((s) => s.from === m); return !!last && saysAgree(last.text); });
}

/** Tokens and (when the price table knows the model) cost of the assistant events of one member turn. */
export function turnSpend(events: any[], price: (e: any) => number | null): { tokens: number; cost: number } {
  let tokens = 0, cost = 0;
  for (const e of events) if (e?.type === "assistant" && e.usage) {
    tokens += (e.usage.input ?? 0) + (e.usage.output ?? 0);
    const c = price(e); if (typeof c === "number") cost += c;
  }
  return { tokens, cost };
}

/** One short line per stop reason, Chinese first (the UI has its own copy; channels and the transcript use these). */
export function stopLine(reason: StopReason, d: { maxTurns?: number; tokenCap?: number; costCap?: number; by?: string; maxReplies?: number; skipped?: string[] } = {}): string {
  switch (reason) {
    case "turns": return `到了轮数上限（${d.maxTurns ?? "?"} 轮），讨论停下。`;
    case "tokens": return `用量到了上限（${d.tokenCap ?? "?"} tokens），讨论停下。`;
    case "cost": return `花费到了上限（${d.costCap ?? "?"}），讨论停下。`;
    case "loop": return `${d.by ? d.by + "的" : ""}内容在重复，没有新进展，已停下。`;
    case "pingpong": return "两位在来回打转，没有新进展，已停下。";
    case "agree": return "大家都表示同意，讨论结束。";
    case "concluded": return `${d.by ? d.by + "给出了结论" : "有了结论"}，讨论结束。`;
    case "quiet": return "一整轮没人有新的补充，讨论结束。";
    case "replies": return d.skipped?.length
      ? `已到每轮回复上限（${d.maxReplies ?? "?"} 次），未发言：${d.skipped.join("、")}。`
      : "这一轮回复数到了上限，先停在这里。";
    case "user": return "你停止了讨论。";
    default: return "出错了，讨论停下。";
  }
}

/** Why a member Bot could not answer, in a form the UI can act on: which Bot, and what it is missing. */
export type RoomMemberIssue = { botId: string; missing: "model" | "api-key" | "credential" | "archived" };

type IssueBot = { id: string; name: string; archivedAt?: number; runtimeBinding?: { credentialSource?: string } };

/**
 * A member Bot's failed turn → the line the room shows (naming the Bot) and, when the user can fix it, the issue.
 * `bot_configuration_required` is what the Bot runner throws when no model, endpoint or dedicated API Key is set;
 * 401/403 is a login or Key the provider refused. Anything else keeps its own (redacted) message.
 */
export function memberFailure(bot: IssueBot, error?: unknown): { text: string; issue?: RoomMemberIssue } {
  const name = `「${bot.name}」`;
  const issue = (missing: RoomMemberIssue["missing"]): RoomMemberIssue => ({ botId: bot.id, missing });
  if (bot.archivedAt) return { text: `${name}已归档，恢复后可以继续参与群聊。`, issue: issue("archived") };
  const e = (error ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  if (e.code === "bot_configuration_required") {
    return bot.runtimeBinding?.credentialSource === "bot-api"
      ? { text: `${name}还没有绑定专用 API Key，这次没有回复。`, issue: issue("api-key") }
      : { text: `${name}还没有配置模型或连接端点，这次没有回复。`, issue: issue("model") };
  }
  if (e.status === 401 || e.status === 403) return { text: `${name}的账号登录或 API Key 已失效，这次没有回复。`, issue: issue("credential") };
  return { text: redactLogText(String(e.message ?? error)) };
}

/** The `[FINAL]` deliverable in a reply: its title (first line, without a 「标题：」 label) and the content after it (LV-R11). */
export function parseFinalDeliverable(text: string): { title: string; content: string } | null {
  const m = /(?:^|\n)\s*(?:\[FINAL\]|【FINAL】)[:：\s-]*(.*)$/is.exec(text ?? "");
  if (!m) return null;
  const body = m[1].trim() || (text ?? "").replace(/(?:\[FINAL\]|【FINAL】)/gi, "").trim();
  // LV-R11: "[FINAL] 标题：X" names the title X (no 「标题：」 in it), and the content is what follows the title line,
  // not the title again.
  const label = /^(?:\*\*)?\s*(?:标题|题目|title)\s*(?:\*\*)?\s*[:：]\s*/i;
  const lines = body.split(/\r?\n/);
  const firstLine = (lines[0] ?? "").replace(/^#+\s*/, "").replace(label, "").replace(/^\*\*(.*)\*\*$/, "$1").trim();
  const title = firstLine || "最终共识交付物";
  let rest = lines.slice(1);
  while (rest.length && (!rest[0].trim() || rest[0].replace(/^#+\s*/, "").replace(label, "").trim() === firstLine)) rest = rest.slice(1);
  const content = rest.join("\n").replace(/^\s*(?:\*\*)?\s*(?:正文|内容|content)\s*(?:\*\*)?\s*[:：]\s*/i, "").trim();
  return { title: title.slice(0, 80), content: content || firstLine || "共识已达成" };
}
