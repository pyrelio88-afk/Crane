import { createServer } from "node:http";
import { after } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.CRANE_USER_HOME = mkdtempSync(join(tmpdir(), "crane-test-user-"));
const modelClosers = new Set<() => Promise<unknown>>();
after(async () => { await Promise.all([...modelClosers].map((close) => close())); });

/**
 * A scripted fake model server speaking both OpenAI and Anthropic wire formats,
 * streaming (SSE) when the request asks for it. Each request consumes the next turn.
 */
export type Turn =
  | { status: number; retryAfter?: number; body?: string }
  | {
      text?: string;
      reasoning?: string;
      tools?: { name: string; args: any }[];
      usage?: { input: number; output: number; cacheRead?: number };
      json?: boolean;            // answer with a plain JSON body even if stream was requested
      chunk?: number;            // characters per text delta (default 4)
      waitFor?: Promise<void>;    // release the response from a deterministic fixture event
      stallMs?: number;          // wait before sending anything (first-byte timeout tests)
      hangAfter?: number;        // stop sending (but keep the socket open) after N events
      dropAfter?: number;        // destroy the socket after N events
      streamError?: { type: string; message: string }; // in-stream error after the first delta
      finish?: "length";         // OpenAI stream ends with finish_reason=length (output limit)
    };

export async function fakeModel(script: Turn[]) {
  const requests: any[] = [];
  let i = 0;
  const sockets = new Set<any>();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}");
    requests.push({ path: req.url, headers: req.headers, body });
    const turn = script[Math.min(i++, script.length - 1)];
    const n = i;
    if ("status" in turn) {
      res.writeHead(turn.status, turn.retryAfter ? { "retry-after": String(turn.retryAfter) } : {});
      return res.end(turn.body ?? JSON.stringify({ error: "scripted failure" }));
    }
    if (turn.waitFor) await turn.waitFor;
    if (turn.stallMs) await new Promise((r) => setTimeout(r, turn.stallMs));
    const tools = turn.tools ?? [];
    const anthropic = req.url?.endsWith("/messages");
    const usage = turn.usage ?? { input: 1, output: 1 };
    if (!body.stream || turn.json) {
      res.writeHead(200, { "content-type": "application/json" });
      if (anthropic) {
        return res.end(JSON.stringify({
          model: body.model,
          content: [
            ...(turn.reasoning ? [{ type: "thinking", thinking: turn.reasoning, signature: "sig" }] : []),
            ...(turn.text ? [{ type: "text", text: turn.text }] : []),
            ...tools.map((t, k) => ({ type: "tool_use", id: `tu_${n}_${k}`, name: t.name, input: t.args })),
          ],
          stop_reason: tools.length ? "tool_use" : "end_turn",
          usage: { input_tokens: usage.input, output_tokens: usage.output, cache_read_input_tokens: usage.cacheRead },
        }));
      }
      return res.end(JSON.stringify({
        model: body.model,
        choices: [{
          finish_reason: tools.length ? "tool_calls" : "stop",
          message: {
            role: "assistant", content: turn.text ?? null, reasoning_content: turn.reasoning,
            tool_calls: tools.length
              ? tools.map((t, k) => ({ id: `call_${n}_${k}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }))
              : undefined,
          },
        }],
        usage: { prompt_tokens: usage.input, completion_tokens: usage.output, prompt_tokens_details: { cached_tokens: usage.cacheRead } },
      }));
    }

    // ---- streaming ----
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const events: string[] = [];
    const size = turn.chunk ?? 4;
    const pieces = (s: string) => { const out: string[] = []; for (let k = 0; k < s.length; k += size) out.push(s.slice(k, k + size)); return out; };
    if (anthropic) {
      const ev = (type: string, data: any) => events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: { model: body.model, usage: { input_tokens: usage.input, output_tokens: 0, cache_read_input_tokens: usage.cacheRead ?? 0 } } });
      let idx = 0;
      if (turn.reasoning) {
        ev("content_block_start", { index: idx, content_block: { type: "thinking", thinking: "" } });
        for (const p of pieces(turn.reasoning)) ev("content_block_delta", { index: idx, delta: { type: "thinking_delta", thinking: p } });
        ev("content_block_delta", { index: idx, delta: { type: "signature_delta", signature: "sig-abc" } });
        ev("content_block_stop", { index: idx++ });
      }
      if (turn.text) {
        ev("content_block_start", { index: idx, content_block: { type: "text", text: "" } });
        events.push(": keep-alive comment\n\n");
        for (const p of pieces(turn.text)) ev("content_block_delta", { index: idx, delta: { type: "text_delta", text: p } });
        if (turn.streamError) ev("error", { error: turn.streamError });
        ev("content_block_stop", { index: idx++ });
      }
      tools.forEach((t, k) => {
        ev("content_block_start", { index: idx, content_block: { type: "tool_use", id: `tu_${n}_${k}`, name: t.name, input: {} } });
        for (const p of pieces(JSON.stringify(t.args))) ev("content_block_delta", { index: idx, delta: { type: "input_json_delta", partial_json: p } });
        ev("content_block_stop", { index: idx++ });
      });
      ev("ping", {});
      ev("message_delta", { delta: { stop_reason: tools.length ? "tool_use" : "end_turn" }, usage: { output_tokens: usage.output } });
      ev("message_stop", {});
    } else {
      const ev = (data: any) => events.push(`data: ${JSON.stringify({ model: body.model, ...data })}\n\n`);
      ev({ choices: [{ index: 0, delta: { role: "assistant" } }] });
      for (const p of pieces(turn.reasoning ?? "")) ev({ choices: [{ index: 0, delta: { reasoning_content: p } }] });
      for (const p of pieces(turn.text ?? "")) ev({ choices: [{ index: 0, delta: { content: p } }] });
      if (turn.streamError) ev({ error: turn.streamError });
      tools.forEach((t, k) => {
        ev({ choices: [{ index: 0, delta: { tool_calls: [{ index: k, id: `call_${n}_${k}`, type: "function", function: { name: t.name, arguments: "" } }] } }] });
        for (const p of pieces(JSON.stringify(t.args))) ev({ choices: [{ index: 0, delta: { tool_calls: [{ index: k, function: { arguments: p } }] } }] });
      });
      ev({ choices: [{ index: 0, delta: {}, finish_reason: turn.finish ?? (tools.length ? "tool_calls" : "stop") }] });
      if (body.stream_options?.include_usage)
        ev({ choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, prompt_tokens_details: { cached_tokens: usage.cacheRead ?? 0 } } });
      events.push("data: [DONE]\n\n");
    }
    for (let k = 0; k < events.length; k++) {
      if (turn.hangAfter !== undefined && k >= turn.hangAfter) return; // keep socket open, send nothing
      if (turn.dropAfter !== undefined && k >= turn.dropAfter) { res.socket?.destroy(); return; }
      res.write(events[k]);
      await new Promise((r) => setImmediate(r));
    }
    res.end();
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  const close = () => new Promise((r) => { modelClosers.delete(close); for (const s of sockets) s.destroy(); server.close(r); });
  modelClosers.add(close);
  return { url: `http://127.0.0.1:${port}/v1`, requests, close };
}

/** A throwaway CRANE_HOME with the given roles written into roles.d. */
export function tempHome(roles: any[]) {
  const home = mkdtempSync(join(tmpdir(), "crane-test-"));
  const dir = join(home, "roles.d");
  mkdirSync(dir, { recursive: true });
  for (const r of roles) writeFileSync(join(dir, `${r.id}.json`), JSON.stringify(r));
  return { home, rolesDir: dir };
}

/** Read an SSE response body into parsed JSON events (with their ids). */
export async function readSSE(res: Response, onEvent?: (e: any) => Promise<void> | void, stopWhen?: (e: any) => boolean) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const seen: any[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      let id: string | undefined, data = "";
      for (const l of block.split("\n")) {
        if (l.startsWith("id: ")) id = l.slice(4);
        else if (l.startsWith("data: ")) data += l.slice(6);
      }
      if (!data) continue;
      const e = JSON.parse(data);
      if (id) e._sseId = Number(id);
      seen.push(e);
      await onEvent?.(e);
      if (stopWhen?.(e)) { await reader.cancel(); return seen; }
    }
  }
  return seen;
}
