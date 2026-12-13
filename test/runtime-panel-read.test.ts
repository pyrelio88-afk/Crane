import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { readSSE, tempHome } from "./helpers.ts";

async function fixture(t: TestContext) {
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "test", runtime: "chat", defaultMode: "plan",
    tools: [], snapshots: { enabled: false }, accounts: [{ id: "local", provider: "openai", model: "fixture", apiKey: "fixture" }] }]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await crane.close();
    rmSync(dirs.home, { recursive: true, force: true });
  });
  const headers = { authorization: "Bearer " + devices.create("viewer").token };
  const get = (path: string) => fetch("http://127.0.0.1:" + port + "/api" + path, { headers, signal: AbortSignal.timeout(5000) });
  return { crane, get };
}

const path = "/roles/coder/sessions/demo";
const runtime = "/threads/coder%2Fdemo/switch-runtime";

test("runtime preview, status and routing preserve defaults without claiming an unused session", async (t) => {
  const { crane, get } = await fixture(t);
  const preview = await (await get(runtime)).json();
  assert.equal(preview.threadKey, "coder/demo");
  assert.equal(preview.mode, "plan");
  assert.equal(preview.executionSource, "default");
  assert.equal(crane.hasSession("coder", "demo"), false);
  const state = await (await get(path + "/state")).json();
  assert.equal(state.mode, "plan");
  assert.equal(state.lastEventId, 0);
  assert.equal(state.running, false);
  assert.equal(crane.hasSession("coder", "demo"), false);
  assert.deepEqual((await (await get(path + "/routing")).json()).turns, []);
  assert.equal(crane.hasSession("coder", "demo"), false);
});

for (const route of [runtime, "/threads/coder/demo/switch-runtime", path + "/state", path + "/routing", path + "/events?stream=0", path + "/events"]) {
  test("read after deletion does not occupy the archived session id: " + route, async (t) => {
    const { crane, get } = await fixture(t);
    crane.createSession("coder", "demo");
    crane.setMode("coder", "demo", "act");
    const memory = crane.agent("coder").memory;
    const file = memory.sessionPath("demo");
    const before = readFileSync(file);
    assert.equal((await (await get(runtime)).json()).mode, "act");
    assert.equal((await (await get(path + "/state")).json()).mode, "act");
    assert.deepEqual(readFileSync(file), before);
    assert.equal(crane.deleteSession("coder", "demo").ok, true);
    assert.equal(crane.hasSession("coder", "demo"), false);
    const reply = await get(route);
    await reply.body?.cancel();
    assert.equal(crane.hasSession("coder", "demo"), false);
    assert.equal(existsSync(file), false);
    assert.equal(memory.wasTrashed("demo"), true);
    assert.equal(reply.status, route.endsWith("/events") ? 410 : 200);
  });
}

test("first-use event subscription still receives the live turn after a panel refresh", async (t) => {
  const { crane, get } = await fixture(t);
  const stream = await get(path + "/events");
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  const received = readSSE(stream, undefined, e => e.type === "mode");
  assert.equal((await (await get(runtime)).json()).mode, "plan");
  crane.setMode("coder", "demo", "act");
  assert.equal((await received).at(-1)?.mode, "act");
  assert.equal((await (await get(runtime)).json()).mode, "act");
});
