import { createHash } from "node:crypto";
import type { ModelRequest, ModelReply, Message, ToolCall, Usage, AccountConfig } from "../types.ts";
import { postStream, replayJsonReply, streamError, truncatedStream, nonSseBodyError, cutStream, afterOutput, malformedStream } from "./sse.ts";
import { upstreamBodyError } from "../vendor-error.ts";
import { observeServedModel } from "../model-match.ts";
import { writeRequestParams } from "./request-params.ts";

type Delta = (d: { type: "text" | "reasoning"; text: string }) => void;

/** Any OpenAI-compatible Chat Completions endpoint (OpenAI, DeepSeek, Kimi, GLM, Qwen, OpenRouter, Ollama, vLLM...). Streams by default. */
export class OpenAIProvider {
  baseUrl: string;
  apiKey: string;
  cfg: Partial<AccountConfig>;
  constructor(baseUrl: string, apiKey: string, cfg: Partial<AccountConfig> = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.cfg = cfg;
  }

  static toWire(system: string, messages: Message[]) {
    const out: any[] = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.role === "tool") out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
      else if (m.role === "assistant" && m.toolCalls?.length)
        out.push({
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((c) => ({
            id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        });
      else if (m.role === "user" && m.images?.some((x) => x.data))
        out.push({ role: "user", content: [{ type: "text", text: m.content }, ...m.images.filter((x) => x.data).map((x) => ({ type: "image_url", image_url: { url: `data:${x.mime};base64,${x.data}` } }))] });
      else if (m.role !== "system") out.push({ role: m.role, content: m.content });
    }
    return out;
  }

  static usage(u: any): Usage | undefined {
    if (!u) return undefined;
    return {
      input: u.prompt_tokens,
      output: u.completion_tokens,
      cacheRead: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? undefined,
      reasoning: u.completion_tokens_details?.reasoning_tokens ?? undefined,
    };
  }

  static parseArgs(raw: string | undefined): Record<string, unknown> {
    try { return JSON.parse(raw || "{}"); } catch { return { _raw: raw }; }
  }

  async complete(req: ModelRequest, onDelta?: Delta): Promise<ModelReply> {
    const body: any = {
      model: req.model,
      messages: OpenAIProvider.toWire(req.system, req.messages),
      temperature: req.temperature,
      max_tokens: req.maxTokens,
      stream: true,
    };
    if (wantsCacheKey(this.baseUrl, this.cfg as { promptCacheKey?: boolean })) body.prompt_cache_key = promptCacheKey(req.system, req.tools);
    if (this.cfg.streamUsage !== false) body.stream_options = { include_usage: true };
    writeRequestParams(body, req, "openai");
    if (req.tools.length)
      body.tools = req.tools.map((t) => ({
        type: "function", function: { name: t.name, description: t.description, parameters: t.parameters },
      }));

    const t0 = Date.now();
    const r = await postStream(`${this.baseUrl}/chat/completions`, {
      headers: { "content-type": "application/json", ...(this.cfg.apiKeyAuth === "api-key" ? { "api-key": this.apiKey } : { authorization: `Bearer ${this.apiKey}` }), ...(this.cfg.headers ?? {}) },
      body, signal: req.signal, timeouts: req.timeouts, label: "openai", ...(this.cfg.proxyUrl ? { proxyUrl: this.cfg.proxyUrl } : {}),
    });
    if (r.json) {
      const reply = replayJsonReply(OpenAIProvider.fromJson(r.json), onDelta);
      if (reply.text || reply.reasoning || reply.toolCalls.length) reply.ttftMs = Date.now() - t0;
      return reply;
    }

    let text = "", reasoning = "", finish = "", served: string | undefined, ended = false, bad = 0;
    let usage: Usage | undefined;
    const calls: { id?: string; name: string; args: string }[] = [];
    for await (const ev of r.events!) {
      const d = ev.data.trim();
      if (!d) continue;
      if (d === "[DONE]") { ended = true; break; }
      let obj: any;
      try { obj = JSON.parse(d); } catch { bad++; continue; }
      const started = Boolean(text || reasoning || calls.length);
      if (obj.error) throw afterOutput(streamError("openai", obj.error), started);
      // BL-12: an SSE frame that is a vendor error envelope (no choices), e.g. {"code":1302,"msg":…,"success":false}.
      if (!obj.choices && !obj.usage) { const be = upstreamBodyError("openai", "openai", obj); if (be) throw afterOutput(be, started); }
      served = observeServedModel(served, obj.model, req.model);
      if (obj.usage) usage = OpenAIProvider.usage(obj.usage);
      const choice = obj.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? choice.message ?? {};
      const rc = delta.reasoning_content ?? delta.reasoning;
      if (typeof rc === "string" && rc) { reasoning += rc; onDelta?.({ type: "reasoning", text: rc }); }
      if (typeof delta.content === "string" && delta.content) { text += delta.content; onDelta?.({ type: "text", text: delta.content }); }
      for (const tc of delta.tool_calls ?? []) {
        const idx = typeof tc.index === "number" ? tc.index : calls.length;
        const slot = (calls[idx] ??= { name: "", args: "" });
        if (tc.id) slot.id = tc.id;
        const n = tc.function?.name;
        if (n && n !== slot.name) slot.name = slot.name && !n.startsWith(slot.name) ? slot.name + n : n;
        if (typeof tc.function?.arguments === "string") slot.args += tc.function.arguments;
        else if (tc.function?.arguments && typeof tc.function.arguments === "object") slot.args = JSON.stringify(tc.function.arguments);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    if (bad && !text && !reasoning && !calls.length) throw malformedStream("openai", bad); // BX-C05
    if (!ended && !finish && !text && !reasoning && !calls.length) throw nonSseBodyError("openai", "openai", r.rawHead?.()) ?? truncatedStream("openai");
    if (!ended && !finish) throw cutStream("openai");
    const toolCalls: ToolCall[] = calls.filter(Boolean).map((c, i) => ({
      id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, args: OpenAIProvider.parseArgs(c.args),
    }));
    const ttftMs = r.ttftMs?.();
    return {
      text, toolCalls, usage, servedModel: served,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      reasoning: reasoning || undefined,
      stop: finish === "length" ? "max_tokens" : toolCalls.length ? "tool_use" : "end",
    };
  }

  /** A 2xx JSON reply. An error body (`{error}`, a vendor `{code,msg}` envelope, no `choices`) throws (BL-12). */
  static fromJson(data: any): ModelReply {
    if (data?.error) throw streamError("openai", data.error);
    const bodyErr = upstreamBodyError("openai", "openai", data, { requireShape: true });
    if (bodyErr) throw bodyErr;
    const choice = data.choices?.[0];
    const msg = choice?.message ?? {};
    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((tc: any) => ({
      id: tc.id, name: tc.function?.name, args: OpenAIProvider.parseArgs(tc.function?.arguments),
    }));
    return {
      text: msg.content ?? "",
      toolCalls,
      reasoning: msg.reasoning_content ?? msg.reasoning ?? undefined,
      servedModel: data.model,
      stop: choice?.finish_reason === "length" ? "max_tokens" : toolCalls.length ? "tool_use" : "end",
      usage: OpenAIProvider.usage(data.usage),
    };
  }
}

/**
 * Prompt cache routing: OpenAI caches a request prefix of 1024+ tokens automatically, and prompt_cache_key keeps
 * requests that share that prefix on the same cache. The key is a hash of what makes the prefix: the system prompt and the
 * tool names, so one role's turns share it and different roles do not collide. Sent to api.openai.com, or to any provider
 * whose config sets promptCacheKey:true; other OpenAI-compatible gateways may reject unknown fields, so they are left alone.
 */
export function promptCacheKey(system: string, tools: { name: string }[] = []): string {
  return "crane-" + createHash("sha256").update(system ?? "").update("\u0000").update(tools.map((t) => t.name).join(",")).digest("hex").slice(0, 24);
}
export function wantsCacheKey(baseUrl: string, cfg: { promptCacheKey?: boolean } = {}): boolean {
  if (cfg.promptCacheKey === false) return false;
  if (cfg.promptCacheKey === true) return true;
  try { return new URL(baseUrl).hostname === "api.openai.com"; } catch { return false; }
}
