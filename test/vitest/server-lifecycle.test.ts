// @vitest-environment node
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ChannelManager } from "../../src/channels/manager.ts";
import { Crane } from "../../src/engine.ts";
import { startServer } from "../../src/server.ts";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

function craneFixture() {
  const home = mkdtempSync(join(tmpdir(), "crane-server-lifecycle-"));
  const crane = new Crane({ home, rolesDir: join(home, "roles"), userHome: home });
  cleanup.push(async () => {
    await crane.close();
    rmSync(home, { recursive: true, force: true });
  });
  return crane;
}

async function serverFixture(crane: Crane) {
  const { server, port, devices } = await startServer(crane, {
    port: 0, recover: false, automations: false, channels: false,
  });
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const token = devices.create("server lifecycle test").token;
  return (route: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4_000),
  });
}

it("reserves a Bot before waiting for remote history and releases it after completion", async () => {
  const crane = craneFixture();
  const bot = crane.bots.create({ presetId: "hermes", name: "Bot fixture" });
  const post = await serverFixture(crane);
  const entered = Promise.withResolvers<void>();
  const historyReady = Promise.withResolvers<Awaited<ReturnType<typeof crane.hermesBots.history>>>();
  vi.spyOn(crane.hermesBots, "isConfigured").mockReturnValue(true);
  const history = vi.spyOn(crane.hermesBots, "history").mockImplementation(() => {
    entered.resolve();
    return historyReady.promise;
  });
  const run = vi.spyOn(crane, "runStandaloneBotTurn").mockResolvedValue("done");
  const chat = (requestId: string) => post(`bots/${bot.id}/chat`, { requestId, sessionId: "remote", text: requestId });
  const first = chat("first");
  try {
    await entered.promise;
    const second = await chat("second");
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "this Bot is already answering" });
    expect(history).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(0);
  } finally { historyReady.resolve([]); }
  expect(await (await first).text()).toContain('"status":"done"');
  expect(await (await chat("first")).text()).toContain('"status":"done"');
  expect(await (await chat("third")).text()).toContain('"status":"done"');
  expect(run).toHaveBeenCalledTimes(2);
});

it("does not send a Bot turn cancelled while fetching remote history", async () => {
  const crane = craneFixture();
  const bot = crane.bots.create({ presetId: "hermes", name: "Bot fixture" });
  const post = await serverFixture(crane);
  const entered = Promise.withResolvers<void>();
  const historyReady = Promise.withResolvers<Awaited<ReturnType<typeof crane.hermesBots.history>>>();
  vi.spyOn(crane.hermesBots, "isConfigured").mockReturnValue(true);
  vi.spyOn(crane.hermesBots, "history").mockImplementation(() => {
    entered.resolve();
    return historyReady.promise;
  });
  const run = vi.spyOn(crane, "runStandaloneBotTurn").mockResolvedValue("done");
  const payload = { requestId: "retry", sessionId: "remote", text: "hello" };
  const pending = post(`bots/${bot.id}/chat`, payload);
  try {
    await entered.promise;
    expect((await post(`bots/${bot.id}/cancel`, { sessionId: "remote" })).status).toBe(200);
  } finally { historyReady.resolve([]); }
  expect((await pending).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
  expect(crane.botDelivery.get(bot.id, payload.requestId)).toBeUndefined();
  expect(await (await post(`bots/${bot.id}/chat`, payload)).text()).toContain('"status":"done"');
  expect(run).toHaveBeenCalledOnce();
});

it("keeps plugin account credentials inside the Core and still returns authorization instructions", async () => {
  const crane = craneFixture();
  const post = await serverFixture(crane);
  const pluginId = "test-auth";
  const credential = "opaque-synthetic-plugin-value";
  const invoke = vi.spyOn(crane.pluginHost, "invoke").mockResolvedValue({
    credentials: { refresh_token: credential }, token: credential, label: `account ${credential}`, info: { credential },
  });
  const signedIn = await post(`plugins/${pluginId}/signin`, {});
  expect(signedIn.status).toBe(200);
  const result = await signedIn.json();
  expect(JSON.stringify(result)).not.toContain(credential);
  expect(result).toEqual({ ok: true, account: { pluginId, handle: expect.stringMatching(/^ph_/) } });
  expect(crane.pluginHost.listAccounts(pluginId)).toEqual([result.account]);

  const url = "https://auth.example.test/device?scope=profile&state=login-flow";
  invoke.mockResolvedValue({ url, message: "Complete sign-in", privateData: { credential } });
  expect(await (await post(`plugins/${pluginId}/signin`, {})).json()).toEqual({ ok: true, signInResult: { url, message: "Complete sign-in" } });
  invoke.mockResolvedValue({ url: `https://auth.example.test/#access_token=${credential}` });
  expect(await (await post(`plugins/${pluginId}/signin`, {})).json()).toEqual({ ok: true, signInResult: {} });
});

it("does not run recovery or start background services on a failed bind", async () => {
  const crane = craneFixture();
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  const address = blocker.address();
  if (!address || typeof address === "string") throw new Error("failed to allocate fixture port");
  const recover = vi.spyOn(crane, "recover");
  const events = vi.spyOn(crane, "onEvent");
  const automations = vi.spyOn(crane.automations, "startTimer");
  const scheduler = vi.spyOn(crane.scheduler, "start");
  const channels = vi.spyOn(ChannelManager.prototype, "startAll");

  await expect(startServer(crane, { port: address.port })).rejects.toMatchObject({ code: "EADDRINUSE" });
  for (const start of [recover, events, automations, scheduler, channels]) expect(start).not.toHaveBeenCalled();
});
