/**
 * Upstream error bodies that arrive with HTTP 200 (BL-12 / BL-10).
 * 上游 HTTP 200 但响应体是错误：`{"code":500,"msg":"404 NOT_FOUND","success":false}`（智谱 Base URL 错）、
 * `{"code":401,…}`（Key 错）、`{"error":{…}}`、`{"type":"error",…}`、GLM 1302 并发限流等。
 * 这里把它们识别出来并换成带 HTTP 语义状态码的 HttpError，交给号池按 classify 记失败、冷却、切号；
 * 原始厂商码保留在 `vendorCode`。消息文本经 redactText（上游可能回显 Key）。
 */
import { HttpError } from "./types.ts";
import { isHttpErrorStatus } from "./http-status.ts";
import { redactText } from "./security/redact.ts";

/** The protocol whose reply shape a 2xx body must have. */
type ReplyShape = "anthropic" | "openai" | "models";

/** Zhipu / BigModel business codes (docs: 错误码) → the HTTP status whose pool handling fits. */
export const VENDOR_STATUS: Record<number, number> = {
  1000: 401, 1001: 401, 1002: 401, 1003: 401, 1004: 401, // 鉴权失败 / Token 无效或过期
  1110: 403, 1111: 403, 1112: 403, // 账户不可用 / 被锁定
  1113: 402, // 余额不足
  1211: 404, // 模型不存在
  1261: 400, // prompt 超长
  1301: 400, // 内容安全拦截
  1302: 429, 1303: 429, 1304: 429, 1305: 429, // 并发 / 频率 / 当日次数限制
  // LV-R08 / LV-C09 — 编程套餐（GLM Coding Plan）额度类，官方均为 HTTP 429（https://docs.bigmodel.cn/cn/api/api-code，2026-12-06 核对）
  1308: 429, // 已达到 ${number} ${unit} 的使用上限，限额将在 ${next_flush_time} 重置
  1309: 403, // 套餐已到期：续订前这把 Key 不可用
  1310: 429, // 每周 / 每月使用上限，限额将在 ${next_flush_time} 重置
  1311: 404, // 当前订阅套餐暂未开放该模型
  1313: 429, // 不符合公平使用策略，请求频率已受限
  1314: 403, 1315: 403, // 企业套餐已失效 / 该 Key 仅限企业编程套餐
  1316: 429, 1317: 429, 1318: 429, 1319: 429, 1320: 429, 1321: 429, // 5 小时 / 7 天上限且无法超额按量付费，限额将在 … 重置
};


const OK_CODES = new Set(["0", "200", "success", "ok"]);

/** A vendor envelope that reports failure: `success:false`, or a non-OK `code` with a message. */
function envelope(data: Record<string, unknown>): { code?: string; message: string } | undefined {
  const rawCode = data.code ?? data.error_code ?? data.errcode ?? data.status_code;
  const code = rawCode === undefined || rawCode === null ? undefined : String(rawCode);
  const msgOf = (v: unknown) => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));
  const message = msgOf(data.msg ?? data.message ?? data.error_msg ?? data.errmsg ?? data.detail);
  if (data.success === false) return { code, message };
  if (code !== undefined && !OK_CODES.has(code.toLowerCase()) && message) return { code, message };
  return undefined;
}

/** NT-F3: the HTTP status whose pool handling fits a Zhipu business code (1302 → 429 …), or undefined when unknown. */
export function vendorStatus(code: unknown): number | undefined {
  const n = typeof code === "number" ? code : typeof code === "string" && /^\d+$/.test(code) ? Number(code) : undefined;
  return n !== undefined ? VENDOR_STATUS[n] : undefined;
}

function statusFor(code: string | undefined, message: string): number {
  const n = code !== undefined && /^\d+$/.test(code) ? Number(code) : undefined;
  if (n !== undefined && VENDOR_STATUS[n]) return VENDOR_STATUS[n];
  if (isHttpErrorStatus(n)) return n;
  const combined = `${code ?? ""} ${message}`;
  if (/overloaded/i.test(combined)) return 529;
  if (/AllocationQuota\.FreeTierOnly|\bFreeTierOnly\b|insufficient_balance|arrearage/i.test(combined)) return 402;
  if (/rate[_ ]?limit|too many requests|insufficient_quota|AllocationQuota|并发|频率/i.test(combined)) return 429;
  if (REGION_RE.test(combined) || /permission/i.test(code ?? "")) return 403;
  if (/unauthori[sz]ed|invalid[_ ]?(api[_ ]?)?key|authentication|令牌|鉴权|认证/i.test(combined)) return 401;
  if (/invalid_request|context_length_exceeded/i.test(combined)) return 400;
  if (/model_not_found|not_found/i.test(combined)) return 404;
  return 502;
}

function hint(shape: ReplyShape, status: number, message: string, baseUrl?: string): string {
  if (shape !== "anthropic" || (!/\b404\b|not[_ ]?found/i.test(message) && status !== 404)) return "";
  if (baseUrl && /\/v1\/?$/.test(baseUrl)) return "";
  return "（Anthropic 兼容渠道的 Base URL 通常以 /v1 结尾，Crane 会在其后拼 /messages；请检查渠道 Base URL）";
}

function hasReplyShape(shape: ReplyShape, data: Record<string, unknown>): boolean {
  if (shape === "anthropic") return Array.isArray(data.content);
  // NT-F6: `choices: []` in a whole (non-stream) reply carries no answer; treat it like a missing reply shape.
  if (shape === "openai") return Array.isArray(data.choices) && data.choices.length > 0;
  return Array.isArray(data.data) || Array.isArray(data.models);
}

function snippet(data: unknown): string {
  let s: string;
  try { s = JSON.stringify(data) ?? String(data); } catch { s = String(data); }
  return redactText(s).slice(0, 200);
}

/**
 * The error a 2xx JSON body carries instead of a reply, or undefined when it is a real reply.
 * `requireShape`: also treat a body with neither an error nor the protocol's reply fields as an error
 * (an empty `{}` is not "the model said nothing"). Never `accepted`: the upstream said no, so failing over is safe.
 */
export function upstreamBodyError(label: string, shape: ReplyShape, data: unknown, opts: { baseUrl?: string; requireShape?: boolean } = {}): HttpError | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return opts.requireShape ? new HttpError(502, `${label}: HTTP 200 reply is not a JSON object: ${snippet(data)}`) : undefined;
  }
  const obj = data as Record<string, unknown>;
  const err = obj.type === "error" ? obj.error ?? obj : obj.error;
  if (err !== undefined && err !== null && err !== false) {
    const e = typeof err === "object" ? err as Record<string, unknown> : { message: String(err) };
    const code = e.code ?? e.status ?? obj.code;
    const codeStr = code === undefined ? undefined : String(code);
    const message = String(e.message ?? e.msg ?? JSON.stringify(e));
    const typeText = String(e.type ?? "");
    const kindText = `${typeText} ${typeof e.code === "string" ? e.code : ""}`;
    const typed = /overloaded/i.test(kindText) ? 529 : /AllocationQuota\.FreeTierOnly|\bFreeTierOnly\b|insufficient_balance|arrearage/i.test(kindText) ? 402
      : /rate[_ ]?limit|insufficient_quota|AllocationQuota/i.test(kindText) ? 429
      : /unsupported_country_region_territory|region[_ ]?(?:blocked|not[_ ]?supported|restricted)|geo[_ ]?(?:blocked|restricted)|permission/i.test(kindText) ? 403
      : /authentication|invalid[_ ]?(?:api[_ ]?)?key/i.test(kindText) ? 401
      : /invalid_request|context_length_exceeded/i.test(kindText) ? 400
      : /not_found/i.test(kindText) ? 404 : undefined;
    const status = typed ?? statusFor(codeStr, `${typeText} ${message}`);
    const retryAfterMs = extractRetryAfterMs({ body: data, text: message, status });
    return build(label, shape, status, codeStr, `${typeText ? typeText + ": " : ""}${message}`, opts.baseUrl, retryAfterMs);
  }
  if (hasReplyShape(shape, obj)) return undefined;
  const env = envelope(obj);
  if (env) {
    const status = statusFor(env.code, env.message);
    return build(label, shape, status, env.code, env.message || snippet(obj), opts.baseUrl, extractRetryAfterMs({ body: data, text: env.message, status }));
  }
  if (opts.requireShape) return new HttpError(502, `${label}: HTTP 200 reply has no ${shape === "anthropic" ? "content" : shape === "openai" ? "choices" : "model list"} (unrecognized body: ${snippet(obj)})`);
  return undefined;
}

function build(label: string, shape: ReplyShape, status: number, code: string | undefined, message: string, baseUrl?: string, retryAfterMs?: number): HttpError {
  const text = `${label} upstream error in HTTP 200 body${code !== undefined ? ` (code ${code})` : ""}: ${redactText(message).slice(0, 400)}${hint(shape, status, message, baseUrl)}`;
  const e = new HttpError(status, text, retryAfterMs);
  const n = code !== undefined && /^\d+$/.test(code) ? Number(code) : undefined;
  return n !== undefined && n !== status ? Object.assign(e, { vendorCode: n }) : e;
}

/** BL-10: HTTP 200 + an error body (GLM `{"code":401,…}`) says why, instead of "response invalid". */
export function probeErrorText(data: unknown, key?: string): string | undefined {
  const e = upstreamBodyError("models", "models", data);
  if (!e) return undefined;
  const code = (e as { vendorCode?: number }).vendorCode ?? (/\(code ([^)]+)\)/.exec(e.message)?.[1]);
  const where = code !== undefined ? `上游返回 HTTP 200 + code ${code}` : "上游返回 HTTP 200 + 错误体";
  if (e.status === 401 || e.status === 403) return `鉴权失败：Key 无效、已过期或无权限（${where}）`;
  const detail = e.message.replace(/^models upstream error in HTTP 200 body( \(code [^)]+\))?: /, "");
  const safe = key ? detail.split(key).join("***") : detail;
  return `${where}：${safe.slice(0, 160)}；可手动填写模型`;
}

const MAX_RETRY_AFTER_MS = 7 * 86_400_000;
const UNIT_MS: Record<string, number> = {
  ms: 1, millisecond: 1, milliseconds: 1,
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
};
const ZH_UNIT_MS: Record<string, number> = { 天: 86_400_000, 小时: 3_600_000, 时: 3_600_000, 分钟: 60_000, 分: 60_000, 秒钟: 1000, 秒: 1000 };

function clampMs(ms: number): number | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(1, Math.ceil(ms)));
}

function parseDurationMs(raw: string): number | undefined {
  const s = raw.trim().replace(/,/g, " ");
  if (!/^(?:\s*\d+(?:\.\d+)?\s*(?:milliseconds?|ms|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z]))+\s*$/i.test(s)) return undefined;
  let total = 0;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi)) {
    const n = Number(m[1]), mult = UNIT_MS[m[2].toLowerCase()];
    if (!Number.isFinite(n) || n < 0 || !mult) return undefined;
    if (n >= MAX_RETRY_AFTER_MS / mult) return MAX_RETRY_AFTER_MS;
    total += n * mult;
    if (total >= MAX_RETRY_AFTER_MS) return MAX_RETRY_AFTER_MS;
  }
  return clampMs(total);
}

export function parseRetryAfterValue(v: string | null | undefined, now = Date.now()): number | undefined {
  const s = v?.trim();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return n >= MAX_RETRY_AFTER_MS / 1000 ? MAX_RETRY_AFTER_MS : clampMs(n * 1000);
  }
  const d = Date.parse(s);
  return Number.isFinite(d) && d > now ? clampMs(d - now) : undefined;
}

function headerOf(headers: Headers | Record<string, string | undefined> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return undefined;
}

function parseResetHeader(raw: string, now: number): number | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const dur = parseDurationMs(s);
  if (dur !== undefined) return dur;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    if (n > 1e12) return n > now ? clampMs(n - now) : undefined;
    if (n > 1e9) return n * 1000 > now ? clampMs(n * 1000 - now) : undefined;
    return parseRetryAfterValue(s, now);
  }
  const d = Date.parse(s);
  return Number.isFinite(d) && d > now ? clampMs(d - now) : undefined;
}

function parseBodyDelay(obj: Record<string, unknown>, now: number): number | undefined {
  const errObj = obj.error && typeof obj.error === "object" ? obj.error as Record<string, unknown> : undefined;
  for (const list of [obj.details, errObj?.details]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === "object" && typeof (item as any).retryDelay === "string") {
        const d = parseDurationMs((item as any).retryDelay);
        if (d !== undefined) return d;
      }
    }
  }
  const params = obj.parameters && typeof obj.parameters === "object" ? obj.parameters as Record<string, unknown> : undefined;
  for (const src of [obj, errObj, params]) {
    if (!src) continue;
    for (const k of ["retry_after_ms", "retryAfterMs"]) {
      const v = src[k];
      if (typeof v === "number" && v > 0) return clampMs(v);
      if (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim())) { const d = clampMs(Number(v.trim())); if (d !== undefined) return d; }
    }
    for (const k of ["retry_after", "retryAfter"]) {
      const v = src[k];
      if (typeof v === "number" && v > 0) return v >= MAX_RETRY_AFTER_MS / 1000 ? MAX_RETRY_AFTER_MS : clampMs(v * 1000);
      if (typeof v === "string") { const d = parseDurationMs(v) ?? parseRetryAfterValue(v, now); if (d !== undefined) return d; }
    }
  }
  return undefined;
}

export function parseTextWait(raw: string, now: number): number | undefined {
  const s = raw.replace(/https?:\/\/[^\s"'<>)}\]]+/gi, " ");
  const en = /(?:try\s+again\s+in|retry\s+(?:in|after)|resets?\s+(?:in|after)|available\s+(?:in|after)|wait(?:\s+for)?)\s*((?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])[\s,]*)+)/i.exec(s);
  if (en) { const d = parseDurationMs(en[1]); if (d !== undefined) return d; }
  const zh = /(?:请在?\s*)?((?:\d+(?:\.\d+)?\s*(?:天|小时|时|分钟|分|秒钟|秒)\s*)+)(?:之?后)(?:\s*(?:重试|再试|恢复|可用))?/i.exec(s);
  if (zh) {
    let total = 0;
    for (const m of zh[1].matchAll(/(\d+(?:\.\d+)?)\s*(天|小时|时|分钟|分|秒钟|秒)/g)) {
      const n = Number(m[1]), mult = ZH_UNIT_MS[m[2]];
      if (Number.isFinite(n) && n >= 0 && mult) {
        if (n >= MAX_RETRY_AFTER_MS / mult) return MAX_RETRY_AFTER_MS;
        total += n * mult;
      }
    }
    const d = clampMs(total);
    if (d !== undefined) return d;
  }
  // LV-R08: Zhipu writes 「将在 2026-12-07 03:00:00 重置」 with no zone — that is Beijing time (Asia/Shanghai, UTC+8). An English
  // "resets at" without a zone stays unparsed (no safe default).
  const abs = /(resets?\s+(?:at|on)|将在|将于)\s*(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2}):(\d{1,2})\s*(?:(?:\(|\（)?(Z|UTC|GMT|[+-]\d{2}:?\d{2})(?:\s*([+-]\d{1,2})(?::?(\d{2}))?)?(?:\)|\）)?)?/i.exec(s);
  if (abs && (abs[8] || /^(将在|将于)$/.test(abs[1]))) {
    const [y, mon, day, hh, mm, ss] = abs.slice(2, 8).map(Number);
    if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31 && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59) {
      const dt = new Date(Date.UTC(y, mon - 1, day, hh, mm, ss));
      if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mon - 1 && dt.getUTCDate() === day && dt.getUTCHours() === hh && dt.getUTCMinutes() === mm && dt.getUTCSeconds() === ss) {
        let offMin = abs[8] ? 0 : 480; // no zone (Chinese wording only): Beijing time
        const tz = (abs[8] ?? "Z").toUpperCase();
        if (tz === "UTC" || tz === "GMT") {
          if (abs[9]) { const oh = Number(abs[9]), om = Number(abs[10] ?? 0); offMin = (abs[9].startsWith("-") ? -1 : 1) * (Math.abs(oh) * 60 + om); }
        } else if (tz !== "Z") {
          const sign = tz.startsWith("-") ? -1 : 1, digits = tz.slice(1).replace(":", "");
          offMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || 0));
        }
        const target = dt.getTime() - offMin * 60_000;
        if (target > now) return clampMs(target - now);
      }
    }
  }
  return undefined;
}

function collectObjects(v: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (!v || typeof v !== "object" || depth > 8) return;
  if (Array.isArray(v)) { for (const x of v) collectObjects(x, out, depth + 1); }
  else out.push(v as Record<string, unknown>);
}

export function scanJsonObjects(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = 0, tries = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    if (++tries > 64) break;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === "\"") inStr = false; continue; }
      if (c === "\"") inStr = true;
      else if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && --depth === 0) { end = j; break; }
    }
    if (end < 0) continue;
    try {
      const before = out.length;
      collectObjects(JSON.parse(text.slice(i, end + 1)), out);
      if (out.length > before) i = end;
    } catch {}
  }
  return out;
}

export function extractRetryAfterMs(input: {
  headers?: Headers | Record<string, string | undefined>;
  body?: unknown;
  text?: string;
  status?: number;
  now?: number;
}): number | undefined {
  const now = input.now ?? Date.now();
  const msHdr = headerOf(input.headers, "retry-after-ms")?.trim();
  if (msHdr && /^\d+(?:\.\d+)?$/.test(msHdr)) {
    const d = clampMs(Number(msHdr));
    if (d !== undefined) return d;
  }
  const ra = parseRetryAfterValue(headerOf(input.headers, "retry-after"), now);
  if (ra !== undefined) return ra;
  if (input.status === 429 || input.status === undefined) {
    for (const h of ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens", "x-ratelimit-reset", "anthropic-ratelimit-requests-reset", "anthropic-ratelimit-tokens-reset", "anthropic-ratelimit-unified-reset"]) {
      const v = headerOf(input.headers, h);
      if (v) { const d = parseResetHeader(v, now); if (d !== undefined) return d; }
    }
  }
  const objs: Record<string, unknown>[] = [];
  collectObjects(input.body, objs);
  if (!objs.length && input.text) objs.push(...scanJsonObjects(input.text));
  for (const obj of objs) {
    const d = parseBodyDelay(obj, now);
    if (d !== undefined) return d;
  }
  const extra = objs.flatMap((o) => [
    typeof o.message === "string" ? o.message : undefined,
    typeof (o.error as any)?.message === "string" ? (o.error as any).message : undefined,
    typeof o.msg === "string" ? o.msg : undefined,
  ]);
  const txt = [input.text, ...extra].filter(Boolean).join(" ");
  return txt ? parseTextWait(txt, now) : undefined;
}

export type UpstreamErrorKind = "bad_request" | "model_not_found" | "region_blocked" | "auth" | "no_credit" | "rate_limit" | "server";

const CONTEXT_STRICT_RE = /context[_ ]length|context window|maximum context|prompt is too long|input is too long|超出.*(长度|上下文)|上下文.*(过长|超)|超过.*最大.*长度/i;
const CONTEXT_RE = /context[_ ]length|context window|maximum context|too many tokens|prompt is too long|input is too long|token limit|超出.*(长度|上下文)|上下文.*(过长|超)|超过.*最大.*长度/i;
const REGION_RE = /unsupported_country_region_territory|country,\s*region,\s*or\s*territory\s*not\s*supported|user\s+location\s+is\s+not\s+supported|not\s+available\s+in\s+your\s+(?:country|region|territory|location)|region[_ ]?(?:blocked|not[_ ]?supported|restricted)|geo[_ ]?(?:blocked|restricted)|area[_ ]?not[_ ]?supported|地区不支持|当前地区不可用|不支持.*地区/i;
const MINUTE_LIMIT_RE = /\b(?:rpm|tpm|rpd|ipm)\b|\brate[_ -]?limit(?:s|ed)?(?![a-z0-9])|per\s*(?:minute|second)|PerMinute|PerSecond|requests_per_minute|tokens_per_minute|token\s*rate\s*limit|每分钟|每秒|速率限制|限流/i;
const DASHSCOPE_ALLOC_RE = /Throttling\.AllocationQuota|AllocationQuota/i;
const CREDIT_RE = /AllocationQuota\.FreeTierOnly|\bFreeTierOnly\b|insufficient[_ ]?(balance|quota|credit|funds)|balance (is )?(not enough|insufficient)|out of credit|credit balance is too low|credit_balance_exhausted|credits exhausted|spending cap|billing_not_active|prepayment credits|exceeded your current quota|quota exceeded|billing|payment required|arrearage|余额不足|欠费|额度不足|额度已用完|配额不足|账户余额|充值/i;
const MODEL_RE = /model[_ ]not[_ ]found|no such model|model .*(does not exist|not exist|not found|is not supported|not available|unsupported)|unknown model|invalid model|not have access to.*model|access to model .*denied|model[_ ]not[_ ]allowed|模型不存在|不支持的模型|模型.*不可用/i;
const AUTH_RE = /invalid[_ ]?(api[_ ]?)?key|incorrect api key|authentication|unauthorized|api key (is )?(invalid|expired|revoked)|无效的.*(key|密钥)|密钥.*(无效|错误)|鉴权失败|认证失败/i;

export function classifyUpstreamStatus(status: number | undefined, rawMessage: string): UpstreamErrorKind {
  const cleaned = rawMessage.replace(/https?:\/\/[^\s"'<>)}\]]+/gi, " ");
  if ((status !== 429 ? CONTEXT_RE : CONTEXT_STRICT_RE).test(cleaned)) return "bad_request";
  if (status === 401) return "auth";
  if (status === 451 || ((status === 400 || status === 403) && REGION_RE.test(cleaned))) return "region_blocked";
  if (status === 402) return "no_credit";
  if (status === 429) {
    if (DASHSCOPE_ALLOC_RE.test(cleaned) && !/AllocationQuota\.FreeTierOnly|\bFreeTierOnly\b|\bfree\b|余额|欠费/i.test(cleaned)) return "rate_limit";
    if (MINUTE_LIMIT_RE.test(cleaned)) return "rate_limit";
    if (CREDIT_RE.test(cleaned)) return "no_credit";
    return "rate_limit";
  }
  if (status !== undefined && status >= 400 && status < 500 && CREDIT_RE.test(cleaned)) return "no_credit";
  if (status === 404 || MODEL_RE.test(cleaned)) return "model_not_found";
  if (status === 403 || (status === 400 && AUTH_RE.test(cleaned))) return "auth";
  if (status !== undefined && (status === 400 || status === 413 || status === 422 || (status >= 400 && status < 500 && status !== 408 && status !== 409))) return "bad_request";
  return "server";
}
