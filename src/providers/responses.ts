import { promptCacheKey, wantsCacheKey } from "./openai.ts";
import type { ModelRequest, ModelReply, Message, ToolCall, Usage, AccountConfig } from "../types.ts";
import { HttpError } from "../types.ts";
import { malformedStream, postStream } from "./sse.ts";
import { observeServedModel } from "../model-match.ts";
import { extractRetryAfterMs } from "../vendor-error.ts";
import { writeResponsesParams } from "./request-params.ts";

type Delta = (d: { type: "text" | "reasoning"; text: string }) => void;

/**
 * OpenAI Responses API (POST {base}/responses), streamed. Used by the native "Sign in with ChatGPT" slot:
 * per OpenAI's SIWC docs every request sets store:false and stream:true, and a turn only counts as done
 * after `response.completed`. Usage-limit / eligibility codes map onto Crane's error classes.
 */
const CODE_STATUS: Record<string, number> = {
  subscription_sharing_usage_limit_exceeded: 429,      // pause; never infer a reset time
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_user_unavailable: 503,
  subscription_sharing_user_not_eligible: 403,
  subscription_sharing_route_not_supported: 403,
  subscription_sharing_invalid_user: 401,
  chatpass_v2_scope_not_authorized: 403,
  chatpass_v2_invalid_authorization_context: 403,
  subscription_sharing_unsupported_capability: 400,
};

export function responsesError(err: any, fallback = 500, retryAfterMs?: number): HttpError {
  const code = String(err?.code ?? err?.type ?? "");
  const status = CODE_STATUS[code] ?? (typeof err?.status === "number" ? err.status : fallback);
  const param = err?.param ? ` (param ${String(err.param).slice(0, 80)})` : "";
  const ms = retryAfterMs ?? extractRetryAfterMs({ body: err, text: typeof err?.message === "string" ? err.message : undefined, status });
  return new HttpError(status, `responses ${status} ${code || "error"}: ${String(err?.message ?? "").slice(0, 400)}${param}`, ms);
}

export class ResponsesProvider {
  baseUrl: string;
  apiKey: string;
  cfg: Partial<AccountConfig>;
  constructor(baseUrl: string, apiKey: string, cfg: Partial<AccountConfig> = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.cfg = cfg;
  }

  static toInput(messages: Message[]): any[] {
    const out: any[] = [];
    for (const m of messages) {
      if (m.role === "user") out.push({ role: "user", content: [{ type: "input_text", text: m.content }, ...(m.images ?? []).filter((x) => x.data).map((x) => ({ type: "input_image", image_url: `data:${x.mime};base64,${x.data}` }))] });
      else if (m.role === "assistant") {
        if (m.content) out.push({ role: "assistant", content: [{ type: "output_text", text: m.content }] });
        for (const c of m.toolCalls ?? []) out.push({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) });
      } else if (m.role === "tool") out.push({ type: "function_call_output", call_id: m.toolCallId, output: m.content });
    }
    return out;
  }

  static usage(u: any): Usage | undefined {
    if (!u) return undefined;
    return { input: u.input_tokens, output: u.output_tokens, cacheRead: u.input_tokens_details?.cached_tokens ?? undefined, reasoning: u.output_tokens_details?.reasoning_tokens ?? undefined };
  }

  async complete(req: ModelRequest, onDelta?: Delta): Promise<ModelReply> {
    const body: any = { model: req.model, instructions: req.system, input: ResponsesProvider.toInput(req.messages), stream: true, store: false };
    if (wantsCacheKey(this.baseUrl, this.cfg as { promptCacheKey?: boolean })) body.prompt_cache_key = promptCacheKey(req.system, req.tools);
    if (req.maxTokens) body.max_output_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    writeResponsesParams(body, req); // RB2 review S-3: top_p / tool_choice; stop → 501 (no stop in the Responses API)
    if (req.tools.length) body.tools = req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters }));
    let r;
    try {
      r = await postStream(`${this.baseUrl}/responses`, {
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}`, ...(this.cfg.headers ?? {}) },
        body, signal: req.signal, timeouts: req.timeouts, label: "responses", ...(this.cfg.proxyUrl ? { proxyUrl: this.cfg.proxyUrl } : {}),
      });
    } catch (e: any) {
      // Admission errors may carry {"error":{code}} or {"detail":"…"}; keep the status, map known codes.
      if (e instanceof HttpError) {
        const m = /\{[\s\S]*\}/.exec(e.message);
        let parsed: any;
        try { parsed = m ? JSON.parse(m[0]) : undefined; } catch { parsed = undefined; }
        if (parsed?.error?.code) throw responsesError(parsed.error, e.status, e.retryAfterMs ?? extractRetryAfterMs({ text: e.message, status: e.status }));
      }
      throw e;
    }
    if (r.json) {
      if (r.json.error) throw responsesError(r.json.error);
      throw new HttpError(502, "responses: expected a stream (store:false, stream:true)");
    }
    let text = "", reasoning = "", served: string | undefined, usage: Usage | undefined, completed = false, incomplete: string | undefined, bad = 0;
    const calls: ToolCall[] = [];
    for await (const ev of r.events!) {
      const d = ev.data.trim();
      if (!d || d === "[DONE]") continue;
      let obj: any;
      try { obj = JSON.parse(d); } catch { bad++; continue; }
      const type = String(obj.type ?? ev.event ?? "");
      if (type === "response.output_text.delta" && typeof obj.delta === "string") { text += obj.delta; onDelta?.({ type: "text", text: obj.delta }); }
      else if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && typeof obj.delta === "string") { reasoning += obj.delta; onDelta?.({ type: "reasoning", text: obj.delta }); }
      else if (type === "response.output_item.done" && obj.item?.type === "function_call") {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(obj.item.arguments || "{}"); } catch { args = { _raw: obj.item.arguments }; }
        calls.push({ id: String(obj.item.call_id ?? obj.item.id ?? `call_${calls.length}`), name: String(obj.item.name ?? ""), args });
      } else if (type === "response.completed") {
        completed = true; served = observeServedModel(served, obj.response?.model, req.model); usage = ResponsesProvider.usage(obj.response?.usage);
      } else if (type === "response.incomplete") {
        incomplete = String(obj.response?.incomplete_details?.reason ?? "incomplete"); served = observeServedModel(served, obj.response?.model, req.model); usage = ResponsesProvider.usage(obj.response?.usage);
      } else if (type === "response.failed") throw responsesError(obj.response?.error ?? { message: "response failed" });
      else if (type === "error") throw responsesError(obj.error ?? obj);
      else if (type === "response.created" || type === "response.in_progress") served = observeServedModel(served, obj.response?.model, req.model);
    }
    r.done();
    if (bad && !text && !reasoning && !calls.length) throw malformedStream("responses", bad); // BX-C05
    if (!completed && !incomplete) throw new HttpError(502, "responses: stream ended without response.completed");
    const ttftMs = r.ttftMs?.();
    return {
      text, toolCalls: calls, usage, servedModel: served, reasoning: reasoning || undefined,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      stop: incomplete === "max_output_tokens" ? "max_tokens" : calls.length ? "tool_use" : "end",
    };
  }
}
