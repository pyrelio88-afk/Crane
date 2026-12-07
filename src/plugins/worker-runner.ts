import { pathToFileURL } from "node:url";
import { OpenAIProvider } from "../providers/openai.ts";
import { AnthropicProvider } from "../providers/anthropic.ts";
import { ResponsesProvider } from "../providers/responses.ts";
import { parseSSE } from "../providers/sse.ts";
import type { ModelReply, ToolCall, Usage } from "../types.ts";

/**
 * Isolated Plugin Worker process runner.
 * Enforces an Egress Allowlist around global `fetch` and executes one plugin module
 * per isolated child process with opaque per-request credential payloads.
 */
interface WorkerMessage {
  id: number;
  op: "init" | "call" | "call-stream" | "ping" | "shutdown";
  entryPath?: string;
  egressAllow?: string[];
  targetProviderId?: string;
  wireProtocol?: "openai" | "anthropic" | "openai-responses";
  baseUrl?: string;
  method?: string;
  args?: any[];
}

function extractSseDeltas(dataPayload: string): Array<{ type: "text" | "reasoning"; text: string }> {
  const trimmed = dataPayload.trim();
  if (!trimmed || trimmed === "[DONE]") return [];
  try {
    const j = JSON.parse(trimmed);
    const out: Array<{ type: "text" | "reasoning"; text: string }> = [];
    // OpenAI Chat Completions chunk
    const choiceDelta = j?.choices?.[0]?.delta;
    if (choiceDelta && typeof choiceDelta === "object") {
      if (typeof choiceDelta.reasoning_content === "string" && choiceDelta.reasoning_content) {
        out.push({ type: "reasoning", text: choiceDelta.reasoning_content });
      }
      if (typeof choiceDelta.content === "string" && choiceDelta.content) {
        out.push({ type: "text", text: choiceDelta.content });
      }
      if (out.length) return out;
    }
    // Anthropic Messages SSE delta
    if (j?.type === "content_block_delta" && j.delta) {
      if (j.delta.type === "thinking_delta" && typeof j.delta.thinking === "string") {
        return [{ type: "reasoning", text: j.delta.thinking }];
      }
      if (typeof j.delta.text === "string" && j.delta.text) {
        return [{ type: "text", text: j.delta.text }];
      }
    }
    // OpenAI Responses API delta
    if (j?.type === "response.output_text.delta" && typeof j.delta === "string" && j.delta) {
      return [{ type: "text", text: j.delta }];
    }
    if (typeof j?.text === "string" && j.text) {
      return [{ type: "text", text: j.text }];
    }
    return [];
  } catch {
    return [];
  }
}

function hostMatchesPattern(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.toLowerCase().trim();
  if (!p) return false;
  if (p === h) return true;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1); // ".domain.com"
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return false;
}

function isHostAllowed(rawUrl: string, allow: string[]): boolean {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (allow.includes("*")) return true;
  const hostWithPort = u.host.toLowerCase();
  const hostname = u.hostname.toLowerCase();
  return allow.some((p) => hostMatchesPattern(hostname, p) || hostMatchesPattern(hostWithPort, p));
}

let adapter: Record<string, any> | null = null;
let egressAllow: string[] = [];
let initProviderId: string | undefined;
let initWireProtocol: "openai" | "anthropic" | "openai-responses" | undefined;
let initBaseUrl: string | undefined;
let activeAuthSetter: ((body: Record<string, unknown>) => void) | null = null;
const nativeFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!isHostAllowed(url, egressAllow)) {
    let host = "invalid URL";
    try { host = new URL(url).host; } catch {}
    throw Object.assign(new Error(`Plugin egress denied to host "${host}"`), { code: "EGRESS_DENIED", status: 403 });
  }
  const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
  if (redirect === "follow" && !egressAllow.includes("*")) {
    // A restricted plugin can handle a redirect explicitly through the same host check.
    return nativeFetch(input, { ...init, redirect: "error" });
  }
  return nativeFetch(input, init);
}) as typeof fetch;

async function executeOpenCodeWireFetch(
  fetcher: typeof fetch,
  base: string,
  apiKey: string,
  extraHeaders: Record<string, string>,
  proto: "openai" | "anthropic" | "openai-responses",
  req: any,
  onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void,
): Promise<ModelReply> {
  const cleanBase = base.replace(/\/+$/, "");
  const messages = Array.isArray(req?.messages) ? req.messages : [];
  const tools = Array.isArray(req?.tools) ? req.tools : [];
  const system = typeof req?.system === "string" ? req.system : "";
  const model = String(req?.model ?? "default");

  if (proto === "anthropic") {
    const url = cleanBase.endsWith("/messages")
      ? cleanBase
      : cleanBase.endsWith("/v1")
        ? `${cleanBase}/messages`
        : `${cleanBase}/v1/messages`;
    const body: any = {
      model,
      ...(system ? { system } : {}),
      messages: AnthropicProvider.toWire(messages),
      max_tokens: req?.maxTokens ?? 8192,
      ...(req?.temperature !== undefined ? { temperature: req.temperature } : {}),
      stream: true,
      ...(tools.length
        ? { tools: tools.map((t: any) => ({ name: t.name, description: t.description, input_schema: t.parameters })) }
        : {}),
    };
    const res = await fetcher(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errTxt = (await res.text().catch(() => "")).slice(0, 500);
      throw Object.assign(new Error(`anthropic plugin ${res.status}: ${errTxt}`), { status: res.status });
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("text/event-stream") || !res.body) {
      return AnthropicProvider.fromJson(await res.json());
    }
    let text = "", reasoning = "", signature = "", stop = "", served: string | undefined;
    let usage: Usage = {};
    const blocks: Record<number, { type: string; id?: string; name?: string; json: string }> = {};
    const order: number[] = [];
    const reader = res.body.getReader();
    async function* readChunks() {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        reader.releaseLock?.();
      }
    }
    for await (const ev of parseSSE(readChunks())) {
      if (!ev.data) continue;
      let obj: any;
      try { obj = JSON.parse(ev.data); } catch { continue; }
      const type = obj.type ?? ev.event;
      if (type === "error") {
        throw Object.assign(new Error(`anthropic stream error: ${JSON.stringify(obj.error ?? obj).slice(0, 400)}`), { status: 502 });
      }
      if (type === "message_start") {
        served = obj.message?.model;
        usage = AnthropicProvider.usage(obj.message?.usage, usage);
      } else if (type === "content_block_start") {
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
        if (obj.delta?.stop_reason) stop = obj.delta.stop_reason;
        usage = AnthropicProvider.usage(obj.usage, usage);
      } else if (type === "message_stop") break;
    }
    const toolCalls: ToolCall[] = order.map((i) => blocks[i]).filter((b) => b.type === "tool_use").map((b) => {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(b.json || "{}"); } catch { args = { _raw: b.json }; }
      return { id: b.id || `call_${Date.now().toString(36)}`, name: b.name || "", args };
    });
    return {
      text,
      toolCalls,
      usage,
      servedModel: served,
      reasoning: reasoning || undefined,
      reasoningSignature: signature || undefined,
      stop: stop === "max_tokens" ? "max_tokens" : stop === "tool_use" || toolCalls.length ? "tool_use" : "end",
    };
  }

  if (proto === "openai-responses") {
    const url = cleanBase.endsWith("/responses") ? cleanBase : `${cleanBase}/responses`;
    const body: any = {
      model,
      ...(system ? { instructions: system } : {}),
      input: ResponsesProvider.toInput(messages),
      stream: true,
      store: false,
      ...(req?.maxTokens ? { max_output_tokens: req.maxTokens } : {}),
      ...(req?.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(tools.length
        ? { tools: tools.map((t: any) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })) }
        : {}),
    };
    const res = await fetcher(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errTxt = (await res.text().catch(() => "")).slice(0, 500);
      throw Object.assign(new Error(`responses plugin ${res.status}: ${errTxt}`), { status: res.status });
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("text/event-stream") || !res.body) {
      const j: any = await res.json();
      const outTxt = typeof j?.output_text === "string" ? j.output_text : "";
      if (outTxt) onDelta?.({ type: "text", text: outTxt });
      return { text: outTxt, toolCalls: [], stop: "end", servedModel: j?.model, usage: ResponsesProvider.usage(j?.usage) };
    }
    let text = "", reasoning = "", served: string | undefined, usage: Usage | undefined, incomplete: string | undefined;
    const calls: ToolCall[] = [];
    const reader = res.body.getReader();
    async function* readChunks() {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        reader.releaseLock?.();
      }
    }
    for await (const ev of parseSSE(readChunks())) {
      const d = ev.data.trim();
      if (!d || d === "[DONE]") continue;
      let obj: any;
      try { obj = JSON.parse(d); } catch { continue; }
      const type = String(obj.type ?? ev.event ?? "");
      if (type === "response.output_text.delta" && typeof obj.delta === "string") {
        text += obj.delta;
        onDelta?.({ type: "text", text: obj.delta });
      } else if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && typeof obj.delta === "string") {
        reasoning += obj.delta;
        onDelta?.({ type: "reasoning", text: obj.delta });
      } else if (type === "response.output_item.done" && obj.item?.type === "function_call") {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(obj.item.arguments || "{}"); } catch { args = { _raw: obj.item.arguments }; }
        calls.push({ id: String(obj.item.call_id ?? obj.item.id ?? `call_${calls.length}`), name: String(obj.item.name ?? ""), args });
      } else if (type === "response.completed") {
        served = obj.response?.model ?? served;
        usage = ResponsesProvider.usage(obj.response?.usage);
      } else if (type === "response.incomplete") {
        incomplete = String(obj.response?.incomplete_details?.reason ?? "incomplete");
        served = obj.response?.model ?? served;
        usage = ResponsesProvider.usage(obj.response?.usage);
      } else if (type === "response.failed" || type === "error") {
        const errObj = obj.response?.error ?? obj.error ?? obj;
        throw Object.assign(new Error(`responses plugin error: ${String(errObj?.message ?? JSON.stringify(errObj)).slice(0, 400)}`), {
          status: typeof errObj?.status === "number" ? errObj.status : 502,
        });
      }
    }
    return {
      text,
      toolCalls: calls,
      usage,
      servedModel: served,
      reasoning: reasoning || undefined,
      stop: incomplete === "max_output_tokens" ? "max_tokens" : calls.length ? "tool_use" : "end",
    };
  }

  // Default: OpenAI Chat Completions (`@ai-sdk/openai-compatible`)
  const url = cleanBase.endsWith("/chat/completions") ? cleanBase : `${cleanBase}/chat/completions`;
  const body: any = {
    model,
    messages: OpenAIProvider.toWire(system, messages),
    ...(req?.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req?.maxTokens ? { max_tokens: req.maxTokens } : {}),
    stream: true,
    ...(tools.length
      ? { tools: tools.map((t: any) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) }
      : {}),
  };
  const res = await fetcher(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errTxt = (await res.text().catch(() => "")).slice(0, 500);
    throw Object.assign(new Error(`openai plugin ${res.status}: ${errTxt}`), { status: res.status });
  }
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/event-stream") || !res.body) {
    const parsed = OpenAIProvider.fromJson(await res.json());
    if (parsed.text) onDelta?.({ type: "text", text: parsed.text });
    return parsed;
  }
  let text = "", reasoning = "", finish = "", served: string | undefined;
  let usage: Usage | undefined;
  const calls: { id?: string; name: string; args: string }[] = [];
  const reader = res.body.getReader();
  async function* readChunks() {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        yield value;
      }
    } finally {
      reader.releaseLock?.();
    }
  }
  for await (const ev of parseSSE(readChunks())) {
    const d = ev.data.trim();
    if (!d) continue;
    if (d === "[DONE]") break;
    let obj: any;
    try { obj = JSON.parse(d); } catch { continue; }
    if (obj.error) {
      throw Object.assign(new Error(`openai stream error: ${String(obj.error?.message ?? JSON.stringify(obj.error)).slice(0, 400)}`), { status: 502 });
    }
    served ??= obj.model;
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
  const toolCalls: ToolCall[] = calls.filter(Boolean).map((c, i) => ({
    id: c.id || `call_${Date.now().toString(36)}_${i}`,
    name: c.name,
    args: OpenAIProvider.parseArgs(c.args),
  }));
  return {
    text,
    toolCalls,
    usage,
    servedModel: served,
    reasoning: reasoning || undefined,
    stop: finish === "length" ? "max_tokens" : toolCalls.length ? "tool_use" : "end",
  };
}

function wrapOpenCodeObject(root: any, targetProviderId?: string): Record<string, any> {
  if (
    (typeof root.translateAndFetch === "function" ||
      typeof root.listModels === "function" ||
      typeof root.middleware === "function" ||
      typeof root.onRequest === "function" ||
      typeof root.onResponse === "function") &&
    !root.auth?.loader
  ) {
    return root;
  }
  const auth = root.auth && typeof root.auth === "object" ? root.auth : undefined;
  return {
    providerId: root.providerId ?? auth?.provider ?? targetProviderId ?? "plugin",
    async startSignIn(ctx: any) {
      if (typeof root.startSignIn === "function") return root.startSignIn(ctx);
      if (Array.isArray(auth?.methods) && auth.methods[0]?.authorize) return auth.methods[0].authorize(ctx);
      return { status: "unsupported", message: "No interactive sign-in flow exposed by plugin" };
    },
    async refreshCredentials(ctx: any, creds: any) {
      if (typeof root.refreshCredentials === "function") return root.refreshCredentials(ctx, creds);
      if (typeof auth?.refresh === "function") return auth.refresh(creds, ctx);
      if (typeof auth?.loader === "function") return auth.loader(async () => creds, ctx);
      return creds;
    },
    async listModels(ctx: any, creds: any) {
      if (typeof root.listModels === "function") return root.listModels(ctx, creds);
      if (Array.isArray(root.models)) return root.models;
      return [];
    },
    async translateAndFetch(ctx: any, req: any, creds: any) {
      const fn = root.translateAndFetch ?? root.fetch ?? auth?.fetch;
      if (typeof fn === "function") return fn(ctx, req, creds);
      if (typeof auth?.loader === "function") {
        let currentCreds: Record<string, unknown> = creds && typeof creds === "object" ? { ...creds } : {};
        let refreshedCreds: Record<string, unknown> | undefined;
        activeAuthSetter = (next) => {
          currentCreds = { ...currentCreds, ...next };
          refreshedCreds = { ...currentCreds };
        };
        try {
          const loaded = await auth.loader(async () => currentCreds, {
            id: targetProviderId || auth.provider || "plugin",
            api: ctx?.baseUrl || initBaseUrl,
            options: {},
          });
          const base = String(loaded?.baseURL || ctx?.baseUrl || initBaseUrl || "https://plugin.local");
          const apiKey = typeof loaded?.apiKey === "string" && loaded.apiKey ? loaded.apiKey : "plugin";
          const extraHeaders = loaded?.headers && typeof loaded.headers === "object" ? loaded.headers : {};
          const proto = (ctx?.protocol || initWireProtocol || "openai") as "openai" | "anthropic" | "openai-responses";
          const fetcher: typeof fetch = typeof loaded?.fetch === "function" ? loaded.fetch.bind(loaded) : globalThis.fetch;
          const reply = await executeOpenCodeWireFetch(fetcher, base, apiKey, extraHeaders, proto, req, ctx?.onDelta);
          return { ...reply, ...(refreshedCreds ? { refreshedCreds } : {}) };
        } finally {
          activeAuthSetter = null;
        }
      }
      throw new Error("Plugin does not implement translateAndFetch or auth.loader");
    },
    ...(typeof root.probeQuota === "function" || typeof root.quota === "function" || typeof auth?.usage === "function"
      ? {
          probeQuota:
            root.probeQuota ??
            root.quota ??
            (async (_ctx: any, creds: any) => auth.usage(creds)),
        }
      : {}),
    ...(typeof root.checkIn === "function" || typeof auth?.checkin === "function"
      ? {
          checkIn:
            root.checkIn ??
            (async (_ctx: any, creds: any) => auth.checkin(creds)),
        }
      : {}),
    ...(typeof root.buildWarmupRequest === "function" ? { buildWarmupRequest: root.buildWarmupRequest } : {}),
    ...(typeof root.onRequest === "function" ? { onRequest: root.onRequest } : {}),
    ...(typeof root.onResponse === "function" ? { onResponse: root.onResponse } : {}),
  };
}

async function normalizeOpenCodeModule(mod: any, targetProviderId?: string): Promise<Record<string, any>> {
  const openCodeInitCtx = {
    client: {
      name: "crane",
      auth: {
        set: async (arg: any) => {
          const body = arg?.body ?? arg;
          if (body && typeof body === "object") activeAuthSetter?.(body as Record<string, unknown>);
        },
      },
    },
    directory: process.cwd(),
    worktree: process.cwd(),
  };

  const root = mod?.default ?? mod;
  if (typeof root === "function") {
    const built = await root(openCodeInitCtx);
    if (built && typeof built === "object") return wrapOpenCodeObject(built, targetProviderId);
  }
  if (root && typeof root === "object") {
    if (
      typeof root.translateAndFetch === "function" ||
      typeof root.listModels === "function" ||
      typeof root.middleware === "function" ||
      typeof root.onRequest === "function" ||
      typeof root.onResponse === "function" ||
      root.auth
    ) {
      return wrapOpenCodeObject(root, targetProviderId);
    }
    const namedFns = Object.values(mod ?? {}).filter((v): v is (...a: any[]) => any => typeof v === "function");
    if (namedFns.length) {
      const builtList: any[] = [];
      for (const fn of namedFns) {
        try {
          const b = await fn(openCodeInitCtx);
          if (b && typeof b === "object") builtList.push(b);
        } catch {}
      }
      const matched =
        (targetProviderId ? builtList.find((b) => b?.auth?.provider === targetProviderId) : undefined) ??
        builtList.find((b) => b?.auth) ??
        builtList[0];
      if (matched) return wrapOpenCodeObject(matched, targetProviderId);
    }
  }
  throw new Error("Plugin did not export an adapter object or factory");
}

// BX-P05: Crane went away without stopping us (crash, SIGKILL, OOM): no plugin timer keeps an orphan worker alive.
process.on("disconnect", () => process.exit(0));

process.on("message", async (msg: WorkerMessage) => {
  if (!msg || typeof msg !== "object") return;
  const reply = (payload: { ok: boolean; result?: any; error?: string; code?: string; status?: number }) => {
    process.send?.({ id: msg.id, ...payload });
  };
  try {
    if (msg.op === "ping") return reply({ ok: true }); // BX-P06: liveness check after a call timed out
    if (msg.op === "shutdown") return process.send ? void process.send({ id: msg.id, ok: true }, () => process.exit(0)) : process.exit(0);
    if (msg.op === "init") {
      egressAllow = Array.isArray(msg.egressAllow) ? msg.egressAllow : [];
      initProviderId = msg.targetProviderId;
      initWireProtocol = msg.wireProtocol;
      initBaseUrl = msg.baseUrl;
      if (!msg.entryPath) throw new Error("entryPath required");
      const loaded = await import(pathToFileURL(msg.entryPath).href);
      adapter = await normalizeOpenCodeModule(loaded, initProviderId);
      reply({ ok: true, result: { providerId: adapter.providerId ?? initProviderId ?? "plugin" } });
      return;
    }
    if (msg.op === "call" || msg.op === "call-stream") {
      if (!adapter) throw new Error("Plugin worker not initialized");
      const method = String(msg.method ?? "");
      const fn = adapter[method];
      if (typeof fn !== "function") {
        throw Object.assign(new Error(`Plugin does not implement "${method}"`), { status: 501 });
      }
      const isStream = msg.op === "call-stream";
      let fullStreamText = "";
      let emittedAny = false;
      const emitDelta = (d: { type: "text" | "reasoning"; text: string }) => {
        if (!d || typeof d.text !== "string" || !d.text) return;
        emittedAny = true;
        if (d.type === "text") fullStreamText += d.text;
        process.send?.({ id: msg.id, streamDelta: { type: d.type === "reasoning" ? "reasoning" : "text", text: d.text } });
      };

      const callArgs = [...(msg.args ?? [])];
      if (isStream && callArgs[0] && typeof callArgs[0] === "object" && !Array.isArray(callArgs[0])) {
        callArgs[0] = { ...callArgs[0], onDelta: emitDelta };
      }

      const res = await fn(...callArgs);
      if (res && typeof Response !== "undefined" && res instanceof Response) {
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (isStream && res.body && ct.includes("text/event-stream")) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx).replace(/\r$/, "");
              buf = buf.slice(idx + 1);
              if (line.startsWith("data:")) {
                for (const d of extractSseDeltas(line.slice(5))) emitDelta(d);
              }
            }
          }
          buf += decoder.decode();
          if (buf.startsWith("data:")) {
            for (const d of extractSseDeltas(buf.slice(5))) emitDelta(d);
          }
          reply({
            ok: true,
            result: { status: res.status, headers: Object.fromEntries(res.headers.entries()), text: fullStreamText },
          });
          return;
        }
        const text = await res.text();
        let body: any = text;
        try { body = JSON.parse(text); } catch {}
        if (isStream && !emittedAny) {
          const extracted = typeof body?.choices?.[0]?.message?.content === "string"
            ? body.choices[0].message.content
            : typeof body?.content?.[0]?.text === "string"
              ? body.content[0].text
              : typeof body === "string"
                ? body
                : "";
          if (extracted) emitDelta({ type: "text", text: extracted });
        }
        reply({ ok: true, result: { status: res.status, headers: Object.fromEntries(res.headers.entries()), body, ...(fullStreamText ? { text: fullStreamText } : {}) } });
        return;
      }
      if (isStream && !emittedAny) {
        const extracted = typeof res?.text === "string"
          ? res.text
          : typeof res?.body?.choices?.[0]?.message?.content === "string"
            ? res.body.choices[0].message.content
            : "";
        if (extracted) emitDelta({ type: "text", text: extracted });
      }
      reply({ ok: true, result: res });
      return;
    }
    throw new Error(`Unknown worker op: ${String((msg as any).op)}`);
  } catch (e: any) {
    reply({
      ok: false,
      error: String(e?.message ?? e),
      ...(typeof e?.code === "string" ? { code: e.code } : {}),
      ...(typeof e?.status === "number" ? { status: e.status } : {}),
    });
  }
});
