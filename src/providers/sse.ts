/**
 * Zero-dependency SSE plumbing shared by the OpenAI and Anthropic adapters:
 * fetch + ReadableStream + TextDecoder, with first-byte / idle / total timeouts.
 * 零依赖 SSE 解析 + 三段超时（首字节、空闲、总时长）。
 */
import { HttpError } from "../types.ts";
import { isHttpErrorStatus } from "../http-status.ts";
import { redactText } from "../security/redact.ts";
import { extractRetryAfterMs, parseRetryAfterValue, upstreamBodyError, vendorStatus } from "../vendor-error.ts";
import { ProxyTunnelError, proxiedFetch } from "../net/proxied-fetch.ts";

export interface Timeouts { firstByteMs?: number; idleMs?: number; totalMs?: number }
export const DEFAULT_TIMEOUTS: Required<Timeouts> = { firstByteMs: 90_000, idleMs: 180_000, totalMs: 600_000 };

export interface SSEEvent { event: string; data: string; id?: string }

/** Parse an SSE byte stream into events (handles \r\n, multi-line data, comments, missing trailing blank line). */
export async function* parseSSE(chunks: AsyncIterable<Uint8Array | string>): AsyncGenerator<SSEEvent> {
  const dec = new TextDecoder();
  let buf = "";
  let event = "", data: string[] = [], id: string | undefined;
  const flush = function* () {
    if (data.length || event) yield { event: event || "message", data: data.join("\n"), id };
    event = ""; data = []; id = undefined;
  };
  const line = function* (l: string) {
    if (l === "") { yield* flush(); return; }
    if (l.startsWith(":")) return;
    const i = l.indexOf(":");
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? "" : l.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id") id = value;
  };
  for await (const c of chunks) {
    buf += typeof c === "string" ? c : dec.decode(c, { stream: true });
    let i;
    while ((i = buf.search(/\r\n|\n|\r/)) >= 0) {
      // A CR at the chunk boundary could be the first byte of a CRLF delimiter.
      if (buf[i] === "\r" && i + 1 === buf.length) break;
      const l = buf.slice(0, i);
      buf = buf.slice(i + (buf[i] === "\r" && buf[i + 1] === "\n" ? 2 : 1));
      yield* line(l);
    }
  }
  buf += dec.decode();
  if (buf) yield* line(buf.endsWith("\r") ? buf.slice(0, -1) : buf);
  yield* flush();
}

export function parseRetryAfter(v: string | null): number | undefined {
  return parseRetryAfterValue(v);
}

/** True only when an SSE event carries real generated model output (never pings, startup frames, usage-only, or empty role deltas). */
function isSemanticSSEEvent(ev: SSEEvent): boolean {
  const evName = ev.event.trim().toLowerCase();
  if (evName === "ping" || evName === "keepalive" || evName === "keep-alive") return false;
  const d = ev.data.trim();
  if (!d || d === "[DONE]") return false;
  let obj: any;
  try { obj = JSON.parse(d); } catch { return false; }
  if (!obj || typeof obj !== "object") return false;
  if (obj.error || obj.type === "error" || obj.type === "response.failed" || obj.type === "ping") return false;
  const t = String(obj.type ?? ev.event ?? "");
  if (t === "content_block_start") {
    const b = obj.content_block;
    return Boolean(b && ((b.type === "text" && typeof b.text === "string" && b.text.length > 0)
      || (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.length > 0)
      || b.type === "tool_use" || b.type === "server_tool_use"));
  }
  if (t === "content_block_delta") {
    const dt = obj.delta;
    return Boolean(dt && ((dt.type === "text_delta" && typeof dt.text === "string" && dt.text.length > 0)
      || (dt.type === "thinking_delta" && typeof dt.thinking === "string" && dt.thinking.length > 0)
      || (dt.type === "input_json_delta" && typeof dt.partial_json === "string" && dt.partial_json.length > 0)));
  }
  if (t === "response.output_text.delta" || t === "response.reasoning_summary_text.delta" || t === "response.reasoning_text.delta" || t === "response.function_call_arguments.delta" || t === "response.refusal.delta") {
    return typeof obj.delta === "string" && obj.delta.length > 0;
  }
  if (t === "response.output_item.added" || t === "response.output_item.done") return obj.item?.type === "function_call";
  if (Array.isArray(obj.choices)) {
    return obj.choices.some((ch: any) => {
      const dl = ch?.delta ?? ch?.message;
      if (!dl || typeof dl !== "object") return false;
      if (typeof dl.content === "string" && dl.content.length > 0) return true;
      if (typeof dl.reasoning_content === "string" && dl.reasoning_content.length > 0) return true;
      if (typeof dl.reasoning === "string" && dl.reasoning.length > 0) return true;
      if (typeof dl.refusal === "string" && dl.refusal.length > 0) return true;
      if (Array.isArray(dl.tool_calls) && dl.tool_calls.some((tc: any) => Boolean(tc?.id || tc?.function?.name || (typeof tc?.function?.arguments === "string" && tc.function.arguments.length > 0) || (tc?.function?.arguments && typeof tc.function.arguments === "object")))) return true;
      if (dl.function_call && (dl.function_call.name || dl.function_call.arguments)) return true;
      if (dl.audio && (dl.audio.data || dl.audio.transcript)) return true;
      return false;
    });
  }
  if (Array.isArray(obj.candidates)) {
    return obj.candidates.some((c: any) => Array.isArray(c?.content?.parts) && c.content.parts.some((p: any) => (typeof p?.text === "string" && p.text.length > 0) || Boolean(p?.functionCall || p?.inlineData)));
  }
  return false;
}

/** Socket failures that can happen after the request body was written (outcome unknown), as opposed to connect failures. */
const RESET_CODES = /^(ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CLOSED|ECONNABORTED)$/;

export class TimeoutError extends HttpError {
  /** QA1 NT-F7: true when the whole-reply limit (totalMs) cut the reply, as opposed to a first-byte / idle stall. */
  replyTimeLimit?: boolean;
  constructor(what: string, ms: number) {
    const span = ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
    const total = what === "complete reply";
    super(504, `timeout: no ${what} within ${span}${total ? `（达到整次回复时长上限 ${span}，回复已截断；上游已执行、可能已计费，未重发。可在网关设置 replyTimeoutMs / Bot 设置 botApiReplyTimeoutMs 调大，最多 4 小时）` : ""}`);
    if (total) this.replyTimeLimit = true;
  }
}

/**
 * POST a JSON body and return either a stream of SSE events or a parsed JSON body
 * (some servers ignore `stream: true`). Non-2xx → HttpError with Retry-After.
 */
export async function postStream(
  url: string,
  init: { headers: Record<string, string>; body: unknown; signal?: AbortSignal; timeouts?: Timeouts; label: string; proxyUrl?: string },
): Promise<{ events?: AsyncGenerator<SSEEvent>; json?: any; done: () => void; rawHead?: () => string; ttftMs?: () => number | undefined }> {
  const startedAt = Date.now();
  let seenSemanticOutput = false;
  let firstOutputAt: number | undefined;
  const t = { ...DEFAULT_TIMEOUTS, ...(init.timeouts ?? {}) };
  const ac = new AbortController();
  let reason: TimeoutError | null = null;
  const fire = (e: TimeoutError) => { reason = e; ac.abort(e); };
  const onUserAbort = () => ac.abort(init.signal?.reason);
  if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
  init.signal?.addEventListener("abort", onUserAbort, { once: true });
  const total = setTimeout(() => fire(new TimeoutError("complete reply", t.totalMs)), t.totalMs);
  let idle: ReturnType<typeof setTimeout> | undefined = setTimeout(() => fire(new TimeoutError("first byte", t.firstByteMs)), t.firstByteMs);
  const done = () => { clearTimeout(total); if (idle) clearTimeout(idle); idle = undefined; init.signal?.removeEventListener("abort", onUserAbort); };
  const wrap = (e: any): never => {
    done();
    if (reason) throw reason;
    if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (e instanceof HttpError) throw e;
    throw new HttpError(503, `network: ${e?.cause?.code ?? e?.message ?? e}`);
  };

  let res: Response;
  try {
    const req = { method: "POST", headers: init.headers, body: JSON.stringify(init.body), signal: ac.signal };
    // A9 / R6-08a: a slot with a dedicated 1:1 proxy goes only through it (fail-closed, never the real IP).
    res = init.proxyUrl ? await proxiedFetch(url, req, init.proxyUrl) : await fetch(url, req);
  } catch (e) {
    if (e instanceof ProxyTunnelError && !reason && !init.signal?.aborted) { done(); throw new HttpError(503, `${init.label}: ${e.message}`); }
    // BC-15: a timeout or a reset after the request went out may have been run (and billed) upstream; the fetch is
    // already aborted (ac.abort above). A connection that never opened (refused, DNS, TLS) is safe to send elsewhere.
    const sentMaybe = Boolean(reason) || RESET_CODES.test(String((e as any)?.cause?.code ?? (e as any)?.code ?? ""));
    try { return wrap(e); } catch (x) { if (x instanceof HttpError && sentMaybe && !init.signal?.aborted) x.uncertain = true; throw x; }
  }
  if (!res.ok) {
    let text = "";
    try { text = await res.text(); } catch {}
    done();
    const retryAfterMs = extractRetryAfterMs({ headers: res.headers, text, status: res.status });
    throw new HttpError(res.status, `${init.label} ${res.status}: ${text.slice(0, 500)}`, retryAfterMs);
  }
  // From here on the upstream has accepted the request (2xx): any failure is "accepted, outcome unknown".
  const wrapAccepted = (e: any): never => {
    try { return wrap(e); } catch (x) { if (x instanceof HttpError) x.accepted = true; throw x; }
  };
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("text/event-stream")) {
    let text: string;
    try { text = await res.text(); } catch (e) { return wrapAccepted(e); }
    try { const json = JSON.parse(text); done(); return { json, done }; }
    catch (e) {
      // BL-12: a 2xx that is not JSON at all (an HTML page from a wrong Base URL, a plain-text error) is not a model
      // reply, so failing over is safe. A body declared as JSON (or starting like one) that is cut or corrupt stays accepted.
      if (!/json/i.test(ct) && text.trim() && !/^\s*[[{]/.test(text)) {
        done();
        throw new HttpError(502, `${init.label}: HTTP ${res.status} with a non-JSON body (content-type ${ct || "none"}): ${redactText(text).slice(0, 200)}`);
      }
      return wrapAccepted(e);
    }
  }
  const body = res.body!;
  // NT-F4: keep the first bytes so a "text/event-stream" reply that is really a JSON error body can be recognised.
  let head = "";
  const headDec = new TextDecoder();
  async function* chunks() {
    const reader = body.getReader();
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) return;
        if (seenSemanticOutput) {
          if (idle) clearTimeout(idle);
          idle = setTimeout(() => fire(new TimeoutError("data (idle)", t.idleMs)), t.idleMs);
        }
        if (head.length < 4096) head += headDec.decode(value, { stream: true });
        yield value;
      }
    } finally {
      // The consumer can finish at an upstream done event before fetch reaches EOF.
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  async function* events() {
    try {
      for await (const ev of parseSSE(chunks())) {
        if (!seenSemanticOutput && isSemanticSSEEvent(ev)) {
          seenSemanticOutput = true;
          firstOutputAt = Date.now();
          if (idle) clearTimeout(idle);
          idle = setTimeout(() => fire(new TimeoutError("data (idle)", t.idleMs)), t.idleMs);
        }
        yield ev;
      }
    }
    catch (e) { wrapAccepted(e); }
    finally { done(); }
  }
  return { events: events(), done, rawHead: () => head, ttftMs: () => (firstOutputAt !== undefined ? Math.max(0, firstOutputAt - startedAt) : undefined) };
}

/**
 * NT-F4: a 2xx "text/event-stream" reply that held no SSE event at all but a JSON error body (GLM `{"code":1302,…}`,
 * `{"error":{…}}`, `{"type":"error",…}`): the upstream said no, so this is a classified, fail-over-safe error,
 * not "accepted, reply lost". Returns undefined when the head is not such a body.
 */
export function nonSseBodyError(label: string, shape: "openai" | "anthropic", head: string | undefined, baseUrl?: string): HttpError | undefined {
  const t = (head ?? "").trim();
  if (!t.startsWith("{")) return undefined;
  let data: any;
  try { data = JSON.parse(t); } catch { return undefined; }
  if (shape === "anthropic" && data?.type === "error") return streamError(label, data.error ?? data);
  if (shape === "openai" && data?.error) return streamError(label, data.error);
  return upstreamBodyError(label, shape, data, { baseUrl, requireShape: true });
}

/** A 2xx stream that ended with no reply and no end marker: accepted upstream, outcome unknown, never re-sent. */
export function truncatedStream(label: string): HttpError {
  const e = new HttpError(502, `${label}: stream ended before any reply or end marker (request was accepted; not re-sent)`);
  e.accepted = true;
  return e;
}

/**
 * BX-C05: a 2xx event stream whose frames could not be parsed (truncated JSON, an HTML error page from a relay or proxy) and
 * that produced no output at all is not a successful empty reply. The request was accepted, so it is never re-sent.
 */
export function malformedStream(label: string, badFrames: number): HttpError {
  const e = new HttpError(502, `${label}: stream carried ${badFrames} unparseable frame(s) and no reply (request was accepted; not re-sent)`);
  e.accepted = true;
  return e;
}

/** Map an in-stream error object (OpenAI `{error:{...}}`, Anthropic `event: error`) to an HttpError. */
export function streamError(label: string, err: any): HttpError {
  const type = String(err?.type ?? err?.code ?? "");
  const kindText = [err?.type, err?.code].filter((v) => v !== undefined && v !== null).map(String).join(" ");
  const msg = String(err?.message ?? JSON.stringify(err));
  // Only 400–599 is an HTTP status; a vendor number (Zhipu "1301", OneAPI 20015) becomes 502 and stays in `vendorCode` (BC-01).
  const numeric = typeof err?.status === "number" ? err.status : /^\d+$/.test(String(err?.code ?? "")) ? Number(err.code) : undefined;
  const status =
    isHttpErrorStatus(numeric) ? numeric :
    // NT-F3: Zhipu rate-limit codes (1302–1305) inside an error object are rate limits; other vendor codes stay 502 (BC-01).
    vendorStatus(numeric) === 429 ? 429 : (
    /overloaded/i.test(kindText) ? 529 :
    /AllocationQuota\.FreeTierOnly|\bFreeTierOnly\b|insufficient_balance|arrearage/i.test(kindText) ? 402 :
    /rate[_ ]?limit|insufficient_quota|AllocationQuota/i.test(kindText) ? 429 :
    /authentication|invalid[_ ]?(?:api[_ ]?)?key/i.test(kindText) ? 401 :
    /unsupported_country_region_territory|region[_ ]?(?:blocked|not[_ ]?supported|restricted)|geo[_ ]?(?:blocked|restricted)|permission/i.test(kindText) ? 403 :
    /invalid[_ ]?request|context_length_exceeded/i.test(kindText) ? 400 :
    /not[_ ]?found/i.test(kindText) ? 404 :
    numeric !== undefined ? 502 : 500);
  const retryAfterMs = extractRetryAfterMs({ body: err, text: msg, status });
  const e = new HttpError(status, `${label} stream error ${type}: ${msg}`.slice(0, 600), retryAfterMs);
  return numeric !== undefined && numeric !== status ? Object.assign(e, { vendorCode: numeric }) : e;
}

/**
 * BB-01: a streaming request answered with a plain JSON body has no deltas. Hand its reasoning and text to the delta
 * callback once, so a caller that only forwards deltas (the gateway's SSE out) does not send an empty end_turn.
 */
export function replayJsonReply<R extends { text: string; reasoning?: string }>(reply: R, onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void): R {
  if (reply.reasoning) onDelta?.({ type: "reasoning", text: reply.reasoning });
  if (reply.text) onDelta?.({ type: "text", text: reply.text });
  return reply;
}

/**
 * NT-F1: a 2xx stream that delivered some output and then ended cleanly with no end marker (OpenAI: no finish_reason
 * and no [DONE]; Anthropic: no stop_reason and no message_stop). The reply is cut, not complete: fail the attempt
 * (accepted, never re-sent) instead of returning a partial answer as a finished one.
 */
export function cutStream(label: string): HttpError {
  const e = new HttpError(502, `${label}: stream ended without an end marker after output started (reply is incomplete; request was accepted, not re-sent)`);
  e.accepted = true;
  return e;
}

/** NT-F2: an in-stream error after output started means the upstream ran the request: never re-send it elsewhere. */
export function afterOutput(e: HttpError, started: boolean): HttpError {
  if (started) e.accepted = true;
  return e;
}
