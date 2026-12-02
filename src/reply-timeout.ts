/** QA1 NT-F7: a configurable whole-reply limit (gateway `replyTimeoutMs`, Bot `botApiReplyTimeoutMs`): integer ms in 60 s..4 h. */
const REPLY_TIMEOUT_MIN_MS = 60_000, REPLY_TIMEOUT_MAX_MS = 4 * 3_600_000;

export const replyTimeoutMs = (raw: unknown): number | undefined =>
  typeof raw === "number" && Number.isInteger(raw) && raw >= REPLY_TIMEOUT_MIN_MS && raw <= REPLY_TIMEOUT_MAX_MS ? raw : undefined;

/** A settings field: unset (undefined / null / "") → undefined; a valid value → the ms; anything else → 400. */
export function replyTimeoutField(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const ms = replyTimeoutMs(raw);
  if (ms === undefined) throw Object.assign(new Error(`${field} 必须是 ${REPLY_TIMEOUT_MIN_MS}–${REPLY_TIMEOUT_MAX_MS} 之间的整数（毫秒）`), { status: 400 });
  return ms;
}
