import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

export interface RecordedLlmRequest {
  method: string;
  path: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
  rawBody: string;
  at: number;
}

export interface MockLlmErrorTurn {
  status: number;
  retryAfter?: number;
  headers?: Record<string, string>;
  body?: string;
  match?: (req: RecordedLlmRequest) => boolean;
}

export interface MockLlmSuccessTurn {
  text?: string;
  reasoning?: string;
  tools?: Array<{ name: string; args: unknown }>;
  usage?: { input: number; output: number; cacheRead?: number };
  json?: boolean;
  chunk?: number;
  waitFor?: Promise<void>;
  stallMs?: number;
  hangAfter?: number;
  dropAfter?: number;
  streamError?: { type: string; message: string };
  incompleteReason?: string;
  match?: (req: RecordedLlmRequest) => boolean;
}

export interface MockLlmHandlerTurn {
  match?: (req: RecordedLlmRequest) => boolean;
  handler: (req: RecordedLlmRequest) => MockLlmTurn | Promise<MockLlmTurn>;
}

export type MockLlmTurn = MockLlmErrorTurn | MockLlmSuccessTurn | MockLlmHandlerTurn;

export interface MockLlmHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly originUrl: string;
  readonly requests: RecordedLlmRequest[];
  enqueue(...turns: MockLlmTurn[]): void;
  reset(script?: MockLlmTurn[]): void;
  setModels(models: readonly string[]): void;
  close(): Promise<void>;
}

function splitChunks(text: string, size: number): string[] {
  if (!text) return [];
  const step = Math.max(1, size);
  const out: string[] = [];
  for (let idx = 0; idx < text.length; idx += step) {
    out.push(text.slice(idx, idx + step));
  }
  return out;
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isErrorTurn(turn: MockLlmTurn): turn is MockLlmErrorTurn {
  return "status" in turn && typeof turn.status === "number";
}

function isHandlerTurn(turn: MockLlmTurn): turn is MockLlmHandlerTurn {
  return "handler" in turn && typeof turn.handler === "function";
}

export async function startMockLlm(
  initialScript: MockLlmTurn[] = [{ text: "mock-ok" }],
  opts: { models?: readonly string[] } = {},
): Promise<MockLlmHandle> {
  let script: MockLlmTurn[] = initialScript.length > 0 ? [...initialScript] : [{ text: "mock-ok" }];
  let models: string[] = opts.models ? [...opts.models] : ["mock-gpt-4o", "mock-claude-sonnet"];
  let lastSequentialTurn: MockLlmTurn | null = null;
  const requests: RecordedLlmRequest[] = [];
  const sockets = new Set<Socket>();

  const nextTurnFor = async (recorded: RecordedLlmRequest): Promise<MockLlmErrorTurn | MockLlmSuccessTurn> => {
    const matchIdx = script.findIndex((item) => typeof item.match === "function" && item.match(recorded));
    let selected: MockLlmTurn;
    if (matchIdx >= 0) {
      selected = script[matchIdx];
      script.splice(matchIdx, 1);
    } else {
      const seqIdx = script.findIndex((item) => item.match === undefined);
      if (seqIdx >= 0) {
        selected = script[seqIdx];
        script.splice(seqIdx, 1);
        lastSequentialTurn = selected;
      } else {
        selected = lastSequentialTurn ?? { text: "mock-ok" };
      }
    }
    if (isHandlerTurn(selected)) {
      const resolved = await selected.handler(recorded);
      if (isHandlerTurn(resolved)) {
        return { text: "mock-ok" };
      }
      return resolved;
    }
    return selected;
  };

  const handleChatCompletions = async (
    reqBody: any,
    turn: MockLlmSuccessTurn,
    turnIndex: number,
    res: ServerResponse,
  ): Promise<void> => {
    const tools = turn.tools ?? [];
    const usage = turn.usage ?? { input: 10, output: 5 };
    const model = typeof reqBody?.model === "string" ? reqBody.model : models[0] ?? "mock-gpt-4o";

    if (!reqBody?.stream || turn.json) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl_mock_${turnIndex}`,
          object: "chat.completion",
          model,
          choices: [
            {
              index: 0,
              finish_reason: tools.length > 0 ? "tool_calls" : "stop",
              message: {
                role: "assistant",
                content: turn.text ?? null,
                ...(turn.reasoning ? { reasoning_content: turn.reasoning } : {}),
                ...(tools.length > 0
                  ? {
                      tool_calls: tools.map((t, k) => ({
                        id: `call_${turnIndex}_${k}`,
                        type: "function",
                        function: { name: t.name, arguments: JSON.stringify(t.args) },
                      })),
                    }
                  : {}),
              },
            },
          ],
          usage: {
            prompt_tokens: usage.input,
            completion_tokens: usage.output,
            total_tokens: usage.input + usage.output,
            ...(usage.cacheRead !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cacheRead } } : {}),
          },
        }),
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const events: string[] = [];
    const ev = (payload: Record<string, unknown>) =>
      events.push(`data: ${JSON.stringify({ id: `chatcmpl_mock_${turnIndex}`, object: "chat.completion.chunk", model, ...payload })}\n\n`);
    const chunkSize = turn.chunk ?? 4;

    ev({ choices: [{ index: 0, delta: { role: "assistant" } }] });
    for (const part of splitChunks(turn.reasoning ?? "", chunkSize)) {
      ev({ choices: [{ index: 0, delta: { reasoning_content: part } }] });
    }
    for (const part of splitChunks(turn.text ?? "", chunkSize)) {
      ev({ choices: [{ index: 0, delta: { content: part } }] });
    }
    if (turn.streamError) {
      ev({ error: turn.streamError });
    }
    tools.forEach((t, k) => {
      ev({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: k, id: `call_${turnIndex}_${k}`, type: "function", function: { name: t.name, arguments: "" } }],
            },
          },
        ],
      });
      for (const part of splitChunks(JSON.stringify(t.args), chunkSize)) {
        ev({
          choices: [{ index: 0, delta: { tool_calls: [{ index: k, function: { arguments: part } }] } }],
        });
      }
    });
    ev({ choices: [{ index: 0, delta: {}, finish_reason: tools.length > 0 ? "tool_calls" : "stop" }] });
    if (reqBody?.stream_options?.include_usage) {
      ev({
        choices: [],
        usage: {
          prompt_tokens: usage.input,
          completion_tokens: usage.output,
          total_tokens: usage.input + usage.output,
          prompt_tokens_details: { cached_tokens: usage.cacheRead ?? 0 },
        },
      });
    }
    events.push("data: [DONE]\n\n");

    await flushStreamEvents(events, turn, res);
  };

  const handleResponses = async (
    reqBody: any,
    turn: MockLlmSuccessTurn,
    turnIndex: number,
    res: ServerResponse,
  ): Promise<void> => {
    const tools = turn.tools ?? [];
    const usage = turn.usage ?? { input: 10, output: 5 };
    const model = typeof reqBody?.model === "string" ? reqBody.model : models[0] ?? "mock-gpt-4o";
    const responseId = `resp_mock_${turnIndex}`;
    const chunkSize = turn.chunk ?? 4;

    // ResponsesProvider requires an SSE stream on 2xx
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const events: string[] = [];
    const ev = (type: string, data: Record<string, unknown>) =>
      events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

    ev("response.created", { response: { id: responseId, model, status: "in_progress" } });
    for (const part of splitChunks(turn.reasoning ?? "", chunkSize)) {
      ev("response.reasoning_text.delta", { delta: part, item_id: `rs_${turnIndex}` });
    }
    for (const part of splitChunks(turn.text ?? "", chunkSize)) {
      ev("response.output_text.delta", { delta: part, item_id: `msg_${turnIndex}`, output_index: 0, content_index: 0 });
    }
    if (turn.streamError) {
      ev("response.failed", {
        response: {
          id: responseId,
          status: "failed",
          error: { code: turn.streamError.type, message: turn.streamError.message },
        },
      });
    } else {
      tools.forEach((t, k) => {
        ev("response.output_item.done", {
          output_index: k + 1,
          item: {
            type: "function_call",
            id: `fc_${turnIndex}_${k}`,
            call_id: `call_${turnIndex}_${k}`,
            name: t.name,
            arguments: JSON.stringify(t.args),
          },
        });
      });

      const finalEvent = turn.incompleteReason ? "response.incomplete" : "response.completed";
      ev(finalEvent, {
        response: {
          id: responseId,
          model,
          status: turn.incompleteReason ? "incomplete" : "completed",
          ...(turn.incompleteReason ? { incomplete_details: { reason: turn.incompleteReason } } : {}),
          usage: {
            input_tokens: usage.input,
            output_tokens: usage.output,
            input_tokens_details: { cached_tokens: usage.cacheRead ?? 0 },
          },
        },
      });
    }

    await flushStreamEvents(events, turn, res);
  };

  const handleAnthropicMessages = async (
    reqBody: any,
    turn: MockLlmSuccessTurn,
    turnIndex: number,
    res: ServerResponse,
  ): Promise<void> => {
    const tools = turn.tools ?? [];
    const usage = turn.usage ?? { input: 10, output: 5 };
    const model = typeof reqBody?.model === "string" ? reqBody.model : models[1] ?? "mock-claude-sonnet";

    if (!reqBody?.stream || turn.json) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `msg_mock_${turnIndex}`,
          type: "message",
          role: "assistant",
          model,
          content: [
            ...(turn.reasoning ? [{ type: "thinking", thinking: turn.reasoning, signature: "sig" }] : []),
            ...(turn.text ? [{ type: "text", text: turn.text }] : []),
            ...tools.map((t, k) => ({ type: "tool_use", id: `tu_${turnIndex}_${k}`, name: t.name, input: t.args })),
          ],
          stop_reason: tools.length > 0 ? "tool_use" : "end_turn",
          usage: {
            input_tokens: usage.input,
            output_tokens: usage.output,
            ...(usage.cacheRead !== undefined ? { cache_read_input_tokens: usage.cacheRead } : {}),
          },
        }),
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const events: string[] = [];
    const ev = (type: string, data: Record<string, unknown>) =>
      events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const chunkSize = turn.chunk ?? 4;

    ev("message_start", {
      message: {
        id: `msg_mock_${turnIndex}`,
        type: "message",
        role: "assistant",
        model,
        usage: {
          input_tokens: usage.input,
          output_tokens: 0,
          cache_read_input_tokens: usage.cacheRead ?? 0,
        },
      },
    });

    let blockIndex = 0;
    if (turn.reasoning) {
      ev("content_block_start", { index: blockIndex, content_block: { type: "thinking", thinking: "" } });
      for (const part of splitChunks(turn.reasoning, chunkSize)) {
        ev("content_block_delta", { index: blockIndex, delta: { type: "thinking_delta", thinking: part } });
      }
      ev("content_block_delta", { index: blockIndex, delta: { type: "signature_delta", signature: "sig-mock" } });
      ev("content_block_stop", { index: blockIndex++ });
    }
    if (turn.text !== undefined) {
      ev("content_block_start", { index: blockIndex, content_block: { type: "text", text: "" } });
      events.push(": keep-alive comment\n\n");
      for (const part of splitChunks(turn.text, chunkSize)) {
        ev("content_block_delta", { index: blockIndex, delta: { type: "text_delta", text: part } });
      }
      if (turn.streamError) {
        ev("error", { error: turn.streamError });
      }
      ev("content_block_stop", { index: blockIndex++ });
    } else if (turn.streamError) {
      ev("error", { error: turn.streamError });
    }
    tools.forEach((t, k) => {
      ev("content_block_start", {
        index: blockIndex,
        content_block: { type: "tool_use", id: `tu_${turnIndex}_${k}`, name: t.name, input: {} },
      });
      for (const part of splitChunks(JSON.stringify(t.args), chunkSize)) {
        ev("content_block_delta", {
          index: blockIndex,
          delta: { type: "input_json_delta", partial_json: part },
        });
      }
      ev("content_block_stop", { index: blockIndex++ });
    });

    ev("ping", {});
    ev("message_delta", {
      delta: { stop_reason: tools.length > 0 ? "tool_use" : "end_turn" },
      usage: { output_tokens: usage.output },
    });
    ev("message_stop", {});

    await flushStreamEvents(events, turn, res);
  };

  const flushStreamEvents = async (
    events: string[],
    turn: MockLlmSuccessTurn,
    res: ServerResponse,
  ): Promise<void> => {
    for (let k = 0; k < events.length; k++) {
      if (turn.hangAfter !== undefined && k >= turn.hangAfter) return;
      if (turn.dropAfter !== undefined && k >= turn.dropAfter) {
        res.socket?.destroy();
        return;
      }
      res.write(events[k]);
      await new Promise((resolve) => setImmediate(resolve));
    }
    res.end();
  };

  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const urlObj = new URL(rawUrl, "http://127.0.0.1");
    const path = urlObj.pathname;
    const rawBody = await readRequestBody(req);
    let parsedBody: any = {};
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }

    const recorded: RecordedLlmRequest = {
      method: req.method ?? "GET",
      path,
      url: rawUrl,
      headers: { ...req.headers },
      body: parsedBody,
      rawBody,
      at: Date.now(),
    };
    requests.push(recorded);

    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: models.map((id) => ({ id, object: "model", owned_by: "mock-llm" })),
        }),
      );
      return;
    }

    const turnIndex = requests.length;
    const turn = await nextTurnFor(recorded);
    if (isErrorTurn(turn)) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(turn.headers ?? {}),
      };
      if (turn.retryAfter !== undefined) headers["retry-after"] = String(turn.retryAfter);
      res.writeHead(turn.status, headers);
      res.end(turn.body ?? JSON.stringify({ error: { message: `scripted error ${turn.status}` } }));
      return;
    }

    if (turn.waitFor) await turn.waitFor;
    if (turn.stallMs && turn.stallMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, turn.stallMs));
    }

    if (path === "/v1/responses" || path === "/responses") {
      await handleResponses(parsedBody, turn, turnIndex, res);
      return;
    }
    if (path === "/v1/messages" || path === "/messages") {
      await handleAnthropicMessages(parsedBody, turn, turnIndex, res);
      return;
    }
    if (path === "/v1/chat/completions" || path === "/chat/completions") {
      await handleChatCompletions(parsedBody, turn, turnIndex, res);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `Mock LLM unhandled route: ${req.method} ${path}` }));
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock LLM failed to bind ephemeral port");
  }

  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    originUrl: `http://127.0.0.1:${address.port}`,
    requests,
    enqueue: (...turns: MockLlmTurn[]) => {
      script.push(...turns);
    },
    reset: (nextScript?: MockLlmTurn[]) => {
      script = nextScript && nextScript.length > 0 ? [...nextScript] : [{ text: "mock-ok" }];
      lastSequentialTurn = null;
      requests.length = 0;
    },
    setModels: (nextModels: readonly string[]) => {
      models = [...nextModels];
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
