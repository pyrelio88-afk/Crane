// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../../src/engine.ts";
import { startServer } from "../../src/server.ts";
import { fakeModel, tempHome } from "../helpers.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});

it("returns 507 without accepting an unsavable queue addition or forgetting a saved item", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const model = await fakeModel([{ waitFor: pending, text: "first done" }]);
  const credential = randomUUID();
  vi.stubEnv("CRANE_QUEUE_TEST_CREDENTIAL", credential);
  const dirs = tempHome([{
    id: "coder", name: "Coder", persona: "test", runtime: "chat",
    accounts: [{ id: "fixture", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "CRANE_QUEUE_TEST_CREDENTIAL" }],
  }]);
  cleanup.push(() => rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5 }));
  cleanup.push(() => model.close());
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  cleanup.push(async () => { release(); await crane.close(); });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false, channels: false });
  cleanup.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const { token } = devices.create("fixture");
  const sessionId = crane.createSession("coder").id;
  const running = crane.startTurn("coder", sessionId, { text: "first" });
  void running.promise.catch(() => {});
  const queue = `http://127.0.0.1:${port}/api/roles/coder/sessions/${sessionId}/queue`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const enqueue = (text: string) => fetch(queue, { method: "POST", headers, body: JSON.stringify({ text, steer: false }) });
  const intentPath = join(dirs.home, "thread-intents.json");

  mkdirSync(intentPath);
  const rejected = await enqueue("unsavable item");
  expect(rejected.status).toBe(507);
  expect((await rejected.json()).error).toContain("无法保存会话队列");
  expect(crane.getQueue("coder", sessionId)).toEqual([]);
  expect(crane.session("coder", sessionId).latest("queued")).toBeUndefined();
  rmSync(intentPath, { recursive: true });

  expect((await enqueue(`credential is ${credential}`)).status).toBe(200);
  const [item] = crane.getQueue("coder", sessionId);
  expect(item.text).toContain(credential);
  expect(readFileSync(intentPath, "utf8")).not.toContain(credential);

  const saved = intentPath + ".saved";
  renameSync(intentPath, saved);
  mkdirSync(intentPath);
  try {
    const removed = await fetch(`${queue}/${item.id}`, { method: "DELETE", headers });
    expect(removed.status).toBe(507);
    expect(crane.getQueue("coder", sessionId)).toEqual([item]);
  } finally {
    rmSync(intentPath, { recursive: true });
    renameSync(saved, intentPath);
  }
}, 25_000);

it("restarts with only queued entries absent from the durable session dispatch log", async () => {
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "test", runtime: "chat", accounts: [] }]);
  cleanup.push(() => rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5 }));
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  crane.createSession("coder", "one");
  const log = crane.session("coder", "one");
  log.append({ type: "user", text: "already started", queueId: "dispatched" });
  log.append({ type: "done", text: "complete", status: "done" });
  await crane.close();
  writeFileSync(join(dirs.home, "thread-intents.json"), JSON.stringify({
    version: 1,
    queues: { "coder/one": [
      { id: "dispatched", text: "already started", steer: false, createdAt: Date.now() },
      { id: "to-review", text: "existing unsent draft", steer: false, createdAt: Date.now() },
    ] },
  }));

  const reopened = new Crane({ ...dirs, userHome: dirs.home });
  cleanup.push(() => reopened.close());
  expect(reopened.getQueue("coder", "one")).toMatchObject([
    { id: "to-review", text: "existing unsent draft", status: "paused" },
  ]);
}, 20_000);
