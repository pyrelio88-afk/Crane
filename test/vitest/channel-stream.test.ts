// @vitest-environment node
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ChannelManager, type ChannelHost } from "../../src/channels/manager.ts";
import { SlackSocketAdapter } from "../../src/channels/slack-socket.ts";
import type { ChannelAdapter } from "../../src/channels/types.ts";
import { parseSSE, postStream } from "../../src/providers/sse.ts";
import { readSecrets, writeSecrets } from "../../src/security/secret-store.ts";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const platform = (kind: ChannelAdapter["kind"], lifecycle: Pick<ChannelAdapter, "connect" | "close">): ChannelAdapter => ({
  kind, limits: { maxLen: 200, minEditMs: 0 }, ...lifecycle,
  sendDraft: async () => "fixture", editDraft: async () => {}, finalize: async () => {},
  askApproval: async () => "fixture", settleApproval: async () => {},
});

const host: ChannelHost = {
  roleExists: (id) => id === "test-role",
  session: () => ({ lastId: 0, subscribe: () => () => {} }),
  isRunning: () => false, enqueue: () => ({}), decide: () => false,
};

function homeFixture() {
  const home = mkdtempSync(join(tmpdir(), "crane-channels-lifecycle-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return { home, state: join(home, "state", "channels.json"), secrets: join(home, "secrets", "channels.json") };
}

it("migrates a legacy Slack Bot credential and keeps new credentials out of channel state", async () => {
  const { home, state, secrets } = homeFixture();
  const legacyToken = "synthetic-legacy-bot-token";
  const newToken = "synthetic-new-bot-token";
  const appToken = "synthetic-slack-app-token";
  mkdirSync(join(home, "state"));
  writeFileSync(state, JSON.stringify([{
    id: "legacy", name: "Legacy", kind: "slack-socket", role: "test-role", enabled: true, mode: "final", allow: [],
    options: { botToken: legacyToken, threadTs: "123.456" }, created: 1,
  }]));
  writeSecrets(secrets, { legacy: appToken });
  const factory = vi.fn((kind: ChannelAdapter["kind"], _token: string, _options: Record<string, string>) => platform(kind, { connect: async () => {}, close: async () => {} }));
  const manager = new ChannelManager(home, host, factory);
  cleanup.push(() => manager.stopAll());
  expect(readFileSync(state, "utf8")).not.toContain(legacyToken);
  expect(readSecrets(secrets)["legacy:bot"]).toBe(legacyToken);
  await manager.startAll();
  expect(factory).toHaveBeenCalledWith("slack-socket", appToken, { botToken: legacyToken, threadTs: "123.456" });

  const created = manager.create({ kind: "slack-socket", role: "test-role", enabled: false, token: appToken, options: { botToken: newToken, channelId: "C1", password: newToken } });
  expect(manager.view(created).options).toEqual({ channelId: "C1" });
  expect(readFileSync(state, "utf8")).not.toContain(newToken);
  expect(readSecrets(secrets)[`${created.id}:bot`]).toBe(newToken);
  manager.update(created.id, { options: { channelId: "C2" } });
  expect(readSecrets(secrets)[`${created.id}:bot`]).toBe(newToken);
  await manager.remove(created.id);
  expect(readSecrets(secrets)[`${created.id}:bot`]).toBeUndefined();
}, 15000);

it("stops sequential channel startup after shutdown and ignores callbacks from detached adapters", async () => {
  const { home, state } = homeFixture();
  const seed = new ChannelManager(home, host);
  for (const name of ["First", "Second"]) seed.create({ kind: "telegram", name, role: "test-role", enabled: false, token: "synthetic-app-token" });
  writeFileSync(state, JSON.stringify(seed.list().map((channel) => ({ ...channel, enabled: true }))));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = vi.fn();
  const onChange = vi.fn();
  const factory = vi.fn(() => platform("telegram", {
    async connect(handlers) {
      entered.resolve();
      await release.promise;
      handlers.onState("connected");
    },
    async close() { closed(); },
  }));
  const manager = new ChannelManager(home, { ...host, onChange }, factory);
  cleanup.push(() => manager.stopAll());
  const starting = manager.startAll();
  try {
    await entered.promise;
    await manager.stopAll();
  } finally { release.resolve(); }
  await starting;
  expect(factory).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  expect(onChange).not.toHaveBeenCalled();
});

it("aborts Slack socket negotiation on close", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const mockedFetch: typeof fetch = (_url, options) => new Promise((_, reject) => {
    const signal = options?.signal;
    if (!signal) { reject(new Error("connection received no cancellation signal")); return; }
    started.resolve(signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const adapter = new SlackSocketAdapter({ token: "synthetic-app-token|synthetic-bot-token", fetch: mockedFetch });
  const onState = vi.fn();
  const connecting = adapter.connect({ onState, onMessage() {}, onAction() {} });
  const signal = await started.promise;
  await adapter.close();
  await connecting;
  expect(signal.aborted).toBe(true);
  expect(onState.mock.calls.map(([state]) => state)).toEqual(["connecting", "off"]);
});

it("preserves multiline SSE events when the CRLF delimiter crosses TCP chunks", async () => {
  async function* chunks() {
    yield "event: note\r";
    yield "\ndata: first\r";
    yield "\ndata: second\r\n\r";
    yield "\n";
  }
  const frames = [];
  for await (const frame of parseSSE(chunks())) frames.push(frame);
  expect(frames).toEqual([{ event: "note", data: "first\nsecond", id: undefined }]);
});

it("closes an upstream SSE body when the consumer finishes before the HTTP response ends", async () => {
  const disconnected = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    req.resume();
    res.on("close", () => disconnected.resolve());
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture must have a TCP address");
  const stream = await postStream(`http://127.0.0.1:${address.port}`, { headers: {}, body: {}, label: "fixture" });
  for await (const frame of stream.events!) {
    expect(frame.data).toBe("[DONE]");
    break;
  }
  await disconnected.promise;
});
