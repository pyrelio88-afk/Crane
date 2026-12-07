import type { ModelRequest, ModelReply, Message, ToolCall, Usage, AccountConfig } from "../types.ts";
import { postStream, replayJsonReply, streamError, truncatedStream, nonSseBodyError, cutStream, afterOutput, malformedStream } from "./sse.ts";
import { upstreamBodyError } from "../vendor-error.ts";
import { observeServedModel } from "../model-match.ts";
import { writeRequestParams } from "./request-params.ts";

type Delta = (d: { type: "text" | "reasoning"; text: string }) => void;

/** Anthropic Messages API with an API key (also Anthropic-compatible vendor endpoints). Streams by default. */
export class AnthropicProvider {
  baseUrl: string;
  apiKey: string;
  cfg: Partial<AccountConfig>;
  constructor(baseUrl: string, apiKey: string, cfg: Partial<AccountConfig> = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.cfg = cfg;
  }

  static toWire(messages: Message[]) {
    const out: any[] = [];
    const push = (role: "user" | "assistant", block: any) => {
      const last = out[out.length - 1];
      if (last && last.role === role) last.content.push(block);
      else out.push({ role, content: [block] });
    };
    for (const m of messages) {
      if (m.role === "system") continue;
      if (m.role === "tool") push("user", { type: "tool_result", tool_use_id: m.toolCallId, content: m.content });
      else if (m.role === "assistant") {
        // Thinking blocks can only be replayed with their signature.
        if (m.reasoning && m.reasoningSignature) push("assistant", { type: "thinking", thinking: m.reasoning, signature: m.reasoningSignature });
        if (m.content) push("assistant", { type: "text", text: m.content });
        for (const c of m.toolCalls ?? []) push("assistant", { type: "tool_use", id: c.id, name: c.name, input: c.args });
      } else {
        for (const x of m.images ?? []) if (x.data) push("user", { type: "image", source: { type: "base64", media_type: x.mime, data: x.data } });
        push("user", { type: "text", text: m.content });
      }
    }
    return out;
  }


  /**
   * Prompt caching: mark up to three cache breakpoints so a turn re-reads the stable prefix at the cache price
   * instead of paying full input every step: the end of the tool list, the end of the system prompt, and the newest
   * user-side block (a rolling breakpoint, so each tool step reuses everything before it). Anthropic allows four.
   * Blocks too short to cache are simply not cached by the provider; marking them costs nothing.
   */
  static withCache(body: any): any {
    const eph = { type: "ephemeral" };
    if (Array.isArray(body.tools) && body.tools.length) body.tools[body.tools.length - 1] = { ...body.tools[body.tools.length - 1], cache_control: eph };
    if (typeof body.system === "string" && body.system.length) body.system = [{ type: "text", text: body.system, cache_control: eph }];
    // a system prompt already sent as blocks keeps its blocks; the breakpoint goes on the last text block
    else if (Array.isArray(body.system) && body.system.length && !body.system.some((b: any) => b && b.cache_control)) {
      const k = body.system.length - 1;
      body.system = [...body.system.slice(0, k), { ...body.system[k], cache_control: eph }];
    }
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== "user" || !Array.isArray(m.content) || !m.content.length) continue;
      const k = m.content.length - 1;
      m.content[k] = { ...m.content[k], cache_control: eph };
      break;
    }
    return body;
  }

  static usage(u: any, prev: Usage = {}): Usage {
    if (!u) return prev;
    const cacheRead = u.cache_read_input_tokens ?? prev.cacheRead;
    const cacheWrite = u.cache_creation_input_tokens ?? prev.cacheWrite;
    const base = u.input_tokens ?? undefined;
    return {
      input: base !== undefined ? base + (cacheRead ?? 0) + (cacheWrite ?? 0) : prev.input,
      output: u.output_tokens ?? prev.output,
      cacheRead, cacheWrite,
    };
  }

  async complete(req: ModelRequest, onDelta?: Delta): Promise<ModelReply> {
    const body: any = {
      model: req.model,
      system: req.system,
      messages: AnthropicProvider.toWire(req.messages),
      max_tokens: req.maxTokens ?? 8192,
      temperature: req.temperature,
      stream: true,
    };
    if (req.tools.length)
      body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    writeRequestParams(body, req, "anthropic");

    if ((this.cfg as { promptCache?: boolean }).promptCache !== false) AnthropicProvider.withCache(body);

    const auth: Record<string, string> = this.cfg.apiKeyAuth === "bearer" ? { authorization: `Bearer ${this.apiKey}` } : { "x-api-key": this.apiKey };
    const t0 = Date.now();
    const r = await postStream(`${this.baseUrl}/messages`, {
      headers: { "content-type": "application/json", ...auth, "anthropic-version": "2023-06-01", ...(this.cfg.headers ?? {}) },
      body, signal: req.signal, timeouts: req.timeouts, label: "anthropic", ...(this.cfg.proxyUrl ? { proxyUrl: this.cfg.proxyUrl } : {}),
    });
    if (r.json) {
      const reply = replayJsonReply(AnthropicProvider.fromJson(r.json, this.baseUrl), onDelta);
      if (reply.text || reply.reasoning || reply.toolCalls.length) reply.ttftMs = Date.now() - t0;
      return reply;
    }

    let text = "", reasoning = "", signature = "", stop = "", served: string | undefined, ended = false, bad = 0;
    let stopSequence: string | undefined;
    let usage: Usage = {};
    const blocks: Record<number, { type: string; id?: string; name?: string; json: string }> = {};
    const order: number[] = [];
    for await (const ev of r.events!) {
      if (!ev.data) continue;
      let obj: any;
      try { obj = JSON.parse(ev.data); } catch { bad++; continue; }
      const type = obj.type ?? ev.event;
      const started = Boolean(text || reasoning || order.length);
      if (type === "error") throw afterOutput(streamError("anthropic", obj.error ?? obj), started);
      // BL-12: an SSE frame that is a vendor error envelope (no Anthropic event type), e.g. {"code":1302,"msg":…}.
      if (obj.type === undefined) { const be = upstreamBodyError("anthropic", "anthropic", obj, { baseUrl: this.baseUrl }); if (be) throw afterOutput(be, started); }
      if (type === "message_start") { served = observeServedModel(served, obj.message?.model, req.model); usage = AnthropicProvider.usage(obj.message?.usage, usage); }
      else if (type === "content_block_start") {
        const b = obj.content_block ?? {};
        blocks[obj.index] = { type: b.type, id: b.id, name: b.name, json: "" };
        order.push(obj.index);
        if (b.type === "text" && b.text) { text += b.text; onDelta?.({ type: "text", text: b.text }); }
        if (b.type === "tool_use" && b.input && Object.keys(b.input).length) blocks[obj.index].json = JSON.stringify(b.input);
      } else if (type === "content_block_delta") {
        const d = obj.delta ?? {};
        const blk = blocks[obj.index];
        if (d.type === "text_delta" && d.text) { text += d.text; onDelta?.({ type: "text", text: d.text }); }
        else if (d.type === "thinking_delta" && d.thinking) { reasoning += d.thinking; onDelta?.({ type: "reasoning", text: d.thinking }); }
        else if (d.type === "signature_delta" && d.signature) signature += d.signature;
        else if (d.type === "input_json_delta" && blk) blk.json += d.partial_json ?? "";
      } else if (type === "message_delta") {
        if (obj.message?.model || obj.model) served = observeServedModel(served, obj.message?.model ?? obj.model, req.model);
        if (obj.delta?.stop_reason) stop = obj.delta.stop_reason;
        if (obj.delta?.stop_reason === "stop_sequence" && typeof obj.delta.stop_sequence === "string") stopSequence = obj.delta.stop_sequence;
        usage = AnthropicProvider.usage(obj.usage, usage);
      } else if (type === "message_stop") { ended = true; break; }
    }
    if (bad && !text && !reasoning && !order.length) throw malformedStream("anthropic", bad); // BX-C05
    if (!ended && !stop && !text && !reasoning && !order.length) throw nonSseBodyError("anthropic", "anthropic", r.rawHead?.(), this.baseUrl) ?? truncatedStream("anthropic");
    if (!ended && !stop) throw cutStream("anthropic");
    const toolCalls: ToolCall[] = order.map((i) => blocks[i]).filter((b) => b.type === "tool_use").map((b) => {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(b.json || "{}"); } catch { args = { _raw: b.json }; }
      return { id: b.id!, name: b.name!, args };
    });
    const ttftMs = r.ttftMs?.();
    return {
      text, toolCalls, usage, servedModel: served,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      reasoning: reasoning || undefined, reasoningSignature: signature || undefined,
      stop: stop === "max_tokens" ? "max_tokens" : stop === "tool_use" || toolCalls.length ? "tool_use" : "end",
      ...(stopSequence !== undefined ? { stopSequence } : {}),
    };
  }

  /** A 2xx JSON reply. An error body (`type:error`, `{error}`, a vendor `{code,msg}` envelope, no `content`) throws (BL-12). */
  static fromJson(data: any, baseUrl?: string): ModelReply {
    if (data?.type === "error") throw streamError("anthropic", data.error);
    const bodyErr = upstreamBodyError("anthropic", "anthropic", data, { baseUrl, requireShape: true });
    if (bodyErr) throw bodyErr;
    let text = "", reasoning = "", signature = "";
    const toolCalls: ToolCall[] = [];
    for (const b of data.content ?? []) {
      if (b.type === "text") text += b.text;
      if (b.type === "thinking") { reasoning += b.thinking ?? ""; signature += b.signature ?? ""; }
      if (b.type === "tool_use") toolCalls.push({ id: b.id, name: b.name, args: b.input ?? {} });
    }
    return {
      text, toolCalls, servedModel: data.model,
      reasoning: reasoning || undefined, reasoningSignature: signature || undefined,
      stop: data.stop_reason === "tool_use" ? "tool_use" : data.stop_reason === "max_tokens" ? "max_tokens" : "end",
      ...(data.stop_reason === "stop_sequence" && typeof data.stop_sequence === "string" ? { stopSequence: data.stop_sequence } : {}),
      usage: AnthropicProvider.usage(data.usage),
    };
  }
}
