/**
 * LV-R08 / LV-C09 — Zhipu (BigModel) GLM Coding Plan quota and plan errors, by business code. Official table:
 * https://docs.bigmodel.cn/cn/api/api-code (checked 2026-12-06; all of these arrive as HTTP 429):
 *  1308 / 1310 / 1316–1321  usage limit reached, 「限额将在 YYYY-MM-DD HH:MM:SS 重置」 — Beijing time without a zone → rest until then
 *  1309 / 1314 / 1315       plan expired / enterprise plan invalid / key for another product → the key is disabled
 *  1311                     the plan does not serve this model → model-not-supported mark
 *  1313                     fair-use restriction → rate limit
 * Pure (L0): the pool's classify() uses it for the kind, the exact rest and a readable Chinese message.
 */
import { redactText } from "./security/redact.ts";
import { VENDOR_STATUS, parseTextWait, scanJsonObjects, type UpstreamErrorKind } from "./vendor-error.ts";

/** LV-R08: quota codes whose message names the moment the quota resets (Beijing time, no zone): the key rests until then. */
const RESET_CODES = new Set([1308, 1310, 1316, 1317, 1318, 1319, 1320, 1321]);

interface ZhipuFailure { code: number; kind: UpstreamErrorKind; message: string; resetAtMs?: number }

/**
 * LV-R08 / LV-C09: a Zhipu (BigModel) quota / plan error, from its business code — `vendorCode`, or the code inside the
 * error body the message carries (`{"error":{"code":"1308",…}}`, `{"code":1308,…}`, «(code 1308)»). The message is a short
 * Chinese line (the vendor's own text plus what Crane does about it) instead of raw JSON behind an English prefix.
 */
export function zhipuFailure(rawText: string, vendorCode?: unknown, now = Date.now()): ZhipuFailure | undefined {
  const text = String(rawText ?? "");
  const fromText = /"code"\s*:\s*"?(13(?:0[89]|1[013-9]|2[01]))"?|\(code (13(?:0[89]|1[013-9]|2[01]))\)/.exec(text);
  const code = typeof vendorCode === "number" && vendorCode >= 1308 && vendorCode <= 1321 ? vendorCode : fromText ? Number(fromText[1] ?? fromText[2]) : undefined;
  if (code === undefined || !VENDOR_STATUS[code]) return undefined;
  const objs = scanJsonObjects(text);
  const said = objs.map((o) => (o.error && typeof o.error === "object" ? (o.error as any).message ?? (o.error as any).msg : undefined) ?? o.message ?? o.msg).find((m) => typeof m === "string" && m.trim()) as string | undefined;
  const vendorText = redactText((said ?? text.replace(/^[\w-]+ (?:\d{3}|upstream error in HTTP 200 body[^:]*): /, "")).trim()).slice(0, 240);
  const head = `智谱 ${code}：${vendorText}`;
  if (code === 1309 || code === 1314 || code === 1315) return { code, kind: "auth", message: `${head}（已停用这把 Key；续订或更换 Key 后在号池里恢复）` };
  if (code === 1311) return { code, kind: "model_not_found", message: `${head}（当前套餐不支持该模型，已为这把 Key 标记，改用其他渠道或模型）` };
  if (RESET_CODES.has(code)) {
    const wait = parseTextWait(said ?? text, now);
    const resetAtMs = wait !== undefined ? now + wait : undefined;
    return { code, kind: "rate_limit", message: resetAtMs ? `${head}（这把 Key 休息到 ${beijingTime(resetAtMs)}（北京时间）后再用）` : `${head}（未能读出重置时间，按限流处理）`, ...(resetAtMs ? { resetAtMs } : {}) };
  }
  return { code, kind: "rate_limit", message: `${head}（按限流处理，稍后重试）` };
}

const pad2 = (n: number) => String(n).padStart(2, "0");
/** A moment as Beijing wall-clock time (Asia/Shanghai is UTC+8 all year, no daylight saving). */
function beijingTime(ms: number): string {
  const d = new Date(ms + 8 * 3_600_000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
