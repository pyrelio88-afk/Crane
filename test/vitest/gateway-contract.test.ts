// @vitest-environment node
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayServer } from "../../src/gateway/server.ts";
import { ProviderVault } from "../../src/vault.ts";
import type { Message, ModelReply, ToolSpec } from "../../src/types.ts";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

type Completion = (model: string, system: string, messages: Message[], tools: ToolSpec[], options: {
  signal: AbortSignal;
  onStreamStart?: () => void;
}) => Promise<ModelReply>;

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "crane-gateway-contract-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const gateway = new GatewayServer(home, { vault: new ProviderVault(home) });
  const run = vi.spyOn(gateway as unknown as { runCompletion: Completion }, "runCompletion");
  run.mockResolvedValue({ text: "reply", toolCalls: [], stop: "end" });
  const server = createServer((req, res) => {
    void gateway.handleHttpRequest(req, res, { preAuthorized: true }).catch((error) => {
      if (!res.headersSent && !res.destroyed) res.writeHead(500);
      if (!res.destroyed) res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture must have a TCP address");
  const post = (path: string, body: Record<string, unknown>, signal?: AbortSignal) => fetch(`http://127.0.0.1:${address.port}/v1/${path}`, {
    method: "POST", body: JSON.stringify({ model: "test-model", ...body }),
    headers: { "content-type": "application/json" }, signal: signal ?? AbortSignal.timeout(4_000),
  });
  return { post, run };
}

it("normalizes OpenAI content parts and keeps developer instructions separate from user content", async () => {
  const { post, run } = await fixture();
  run.mockResolvedValueOnce({ text: "reply", toolCalls: [], stop: "end", usage: { input: 10, output: 5 } });
  const response = await post("chat/completions", { messages: [
    { role: "system", content: [{ type: "text", text: "system" }] },
    { role: "developer", content: "developer" },
    { role: "user", content: [{ type: "text", text: "hello" }, { type: "text", text: "again" }] },
  ] });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  expect(run.mock.calls[0].slice(0, 3)).toEqual(["test-model", "system\n\ndeveloper", [{ role: "user", content: "hello\nagain" }]]);
});

it("rejects requests whose images, tool history or state would otherwise be silently lost", async () => {
  const { post, run } = await fixture();
  const requests: Array<[string, Record<string, unknown>]> = [
    ["chat/completions", { messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }] }],
    ["messages", { messages: [{ role: "user", content: [{ type: "image", source: {} }] }] }],
    ["messages", { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "image" }] }] }] }],
    ["responses", { input: [{ type: "function_call_output", output: "done", call_id: "b" }] }],
    ["responses", { input: "hello", tools: [{ type: "function", name: "example" }] }],
    ["responses", { input: "continue", previous_response_id: "resp_other" }],
  ];
  for (const [route, body] of requests) {
    const response = await post(route, body);
    expect(response.status).toBe(501);
    expect(await response.json()).toMatchObject({ error: { message: expect.any(String) }, ...(route === "messages" ? { type: "error" } : {}) });
  }
  expect(run).not.toHaveBeenCalled();
});

it("preserves text Responses requests and Anthropic tool calls and text results", async () => {
  const { post, run } = await fixture();
  const responses = await post("responses", { instructions: "system", input: [{ role: "user", type: "message", content: [{ type: "input_text", text: "hello" }] }], tools: [] });
  expect(await responses.json()).toMatchObject({ output_text: "reply" });
  const messages = await post("messages", { messages: [
    { role: "assistant", content: [{ type: "text", text: "working" }, { type: "tool_use", id: "a", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "data" }] }] },
  ], tools: [{ name: "read", input_schema: { type: "object" } }] });
  expect(await messages.json()).toMatchObject({ content: [{ type: "text", text: "reply" }] });
  expect(run.mock.calls[1][2]).toEqual([
    { role: "assistant", content: "working", toolCalls: [{ id: "a", name: "read", args: {} }] },
    { role: "tool", content: "data", toolCallId: "a" },
  ]);
  expect(run.mock.calls[1][3][0].name).toBe("read");
});

it.each(["messages", "responses"])("cancels the upstream completion when the %s stream disconnects", async (route) => {
  const { post, run } = await fixture();
  const aborted = Promise.withResolvers<void>();
  run.mockImplementation((_model, _system, _messages, _tools, { signal, onStreamStart }) => {
    onStreamStart?.();
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => { aborted.resolve(); reject(signal.reason); }, { once: true }));
  });
  const controller = new AbortController();
  const response = await post(route, { input: "hello", messages: [{ role: "user", content: "hello" }], stream: true }, controller.signal);
  expect(response.status).toBe(200);
  controller.abort();
  await aborted.promise;
});

it.each([["messages", "event: error"], ["responses", "event: response.failed"]])("signals a mid-stream %s failure", async (route, event) => {
  const { post, run } = await fixture();
  run.mockImplementation(async (_model, _system, _messages, _tools, { onStreamStart }) => {
    onStreamStart?.();
    throw new Error("fixture upstream error");
  });
  const response = await post(route, { input: "hello", messages: [{ role: "user", content: "hello" }], stream: true });
  const streamed = await response.text();
  expect(streamed).toContain(event);
  expect(streamed).toContain("fixture upstream error");
  expect(streamed).not.toMatch(/event: (message_stop|response.completed)/);
});
