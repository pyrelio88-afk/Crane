/**
 * Context windows and compaction budgets, moved out of context.ts (LV-C07 / LV-C08): the window a request is checked against
 * (per account, per route group, or — LV-C07 — only the accounts a pinned execution sends to), the window the user configured
 * (BL-16), and the summary request's output budget with its one retry (LV-C08). context.ts re-exports what callers use.
 */
import type { AccountConfig, RoleConfig } from "./types.ts";
import { AccountPool } from "./accounts.ts";
import type { PoolExecutionSelection as PoolExecution } from "./execution-selection.ts";

/**
 * Conservative fallbacks when an account does not declare `contextWindow`. These are deliberately
 * low-ish; set `contextWindow` on the account for the real value of your model.
 */
const WINDOW_GUESSES: [RegExp, number][] = [
  [/claude/i, 200_000],
  [/gemini/i, 128_000],
  [/deepseek/i, 128_000],
  [/kimi|moonshot/i, 128_000],
  [/glm/i, 128_000],
  [/qwen/i, 128_000],
  [/gpt-4o|gpt-4\.1|gpt-5|o[134]-/i, 128_000],
];
const DEFAULT_WINDOW = 32_000;

export function guessWindow(model: string | undefined): number {
  for (const [re, n] of WINDOW_GUESSES) if (model && re.test(model)) return n;
  return DEFAULT_WINDOW;
}

function accountWindow(cfg: AccountConfig, alias?: string): number {
  return cfg.contextWindow ?? guessWindow(AccountPool.modelFor(cfg, alias));
}

/** LV-C07: the accounts a pinned execution (provider / account / model) actually sends to — the pool asks only these. */
function executionSlots(pool: AccountPool, execution: PoolExecution): AccountPool["slots"] {
  return pool.executionAccounts(execution.providerId, execution.accountId).filter((s) => AccountPool.modelFor(s.cfg, execution.model) !== undefined);
}

/**
 * Smallest window among the accounts that may serve `alias` (disabled ones excluded). With a pinned execution (LV-C07)
 * only the accounts of that provider / account count.
 */
export function smallestWindow(role: RoleConfig, pool: AccountPool, alias?: string, execution?: PoolExecution): number {
  if (execution) {
    const all = executionSlots(pool, execution);
    const live = all.filter((s) => !s.st.disabled);
    const list = live.length ? live : all;
    if (list.length) {
      let w = Math.min(...list.map((s) => accountWindow(s.cfg, execution.model)));
      if (role.context?.window) w = Math.min(w, role.context.window);
      return w;
    }
  }
  if (alias?.startsWith("group/")) {
    // A route group: the smallest window among every member it may route to.
    const all = pool.servingSlots(alias);
    const live = all.filter((x) => !x.slot.st.disabled);
    const pick = live.length ? live : all;
    let gw = pick.length ? Math.min(...pick.map((x) => x.slot.cfg.contextWindow ?? guessWindow(x.model))) : DEFAULT_WINDOW;
    if (role.context?.window) gw = Math.min(gw, role.context.window);
    return gw;
  }
  const usable = pool.slots.filter((s) => !s.st.disabled && AccountPool.modelFor(s.cfg, alias) !== undefined);
  const list = usable.length ? usable : pool.slots.filter((s) => AccountPool.modelFor(s.cfg, alias) !== undefined);
  let w = list.length ? Math.min(...list.map((s) => accountWindow(s.cfg, alias))) : DEFAULT_WINDOW;
  if (role.context?.window) w = Math.min(w, role.context.window);
  return w;
}

/**
 * BL-16: the window the user configured for `alias` (account / channel / Bot key `contextWindow`, or the role's
 * `context.window`), or undefined when any serving account only has a guess from its model name.
 */
export function configuredWindow(role: RoleConfig, pool: AccountPool, alias?: string, execution?: PoolExecution): number | undefined {
  // LV-C07: a pinned execution is judged by the accounts it sends to, not by every account of the role
  const pinned = execution ? executionSlots(pool, execution) : [];
  const usable = pinned.length ? pinned.filter((s) => !s.st.disabled) : pool.slots.filter((s) => !s.st.disabled && AccountPool.modelFor(s.cfg, alias) !== undefined);
  const set = usable.length && usable.every((s) => s.cfg.contextWindow !== undefined) ? Math.min(...usable.map((s) => s.cfg.contextWindow!)) : undefined;
  if (role.context?.window) return set === undefined ? role.context.window : Math.min(set, role.context.window);
  return set;
}

/** LV-C08: output budget of a summary request, and of its one retry when thinking left the summary empty or cut off. */
export const SUMMARY_MAX_TOKENS = 8_192;
export const SUMMARY_RETRY_MAX_TOKENS = 16_384;
export const summaryUsable = (reply: { text: string; stop?: string }) => Boolean(reply.text.trim()) && reply.stop !== "max_tokens";

/** LV-C08: the model gave no complete summary; nothing was written and the history it would have replaced is kept. */
export class CompactionFailedError extends Error {
  status = 502;
  constructor(why: string) {
    super(`压缩失败：${why}（模型的思考占满了输出预算），未写入摘要，原有历史完整保留。可稍后重试，或换一个不带深度思考的模型来压缩。`);
    this.name = "CompactionFailedError";
  }
}

/** BL-16: the request is larger than the configured context window even after compaction; it is not sent. */
export class ContextOverflowError extends Error {
  constructor(tokens: number, window: number) {
    super(`本轮输入约 ${tokens} token，超过该模型的上下文窗口 ${window}（已尝试压缩仍超出），未发送。请缩短输入、手动压缩或新开对话；若窗口设置偏小，可在号池渠道或 Bot 专用 Key 上调整上下文窗口。`);
    this.name = "ContextOverflowError";
  }
}
