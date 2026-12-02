/**
 * BL-16: an optional, user-set context window (tokens) on a key-pool channel or a Bot's own API key.
 * One rule for every place that accepts it, so the API, the stored file and the pool agree.
 * 号池渠道与 Bot 专用 Key 的可选「上下文窗口」字段：统一校验。零依赖（L0）。
 */
export const CONTEXT_WINDOW_MIN = 1_024;
export const CONTEXT_WINDOW_MAX = 10_000_000;

export function isContextWindow(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= CONTEXT_WINDOW_MIN && v <= CONTEXT_WINDOW_MAX;
}

export const CONTEXT_WINDOW_RULE = `contextWindow must be an integer in [${CONTEXT_WINDOW_MIN}, ${CONTEXT_WINDOW_MAX}]`;
