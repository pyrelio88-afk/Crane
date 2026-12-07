// R8-10：SSE 帧格式（/api/events 全局事件总线、会话事件流）与本地网关（/v1/models、/v1/chat/completions）的对外契约。
// 假上游（127.0.0.1 上的 fakeModel），临时 CRANE_HOME，不触网。只断言帧格式与关键字段，字段只许增加。
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

type Frame = { id?: string; data: string; comment: boolean };

/** Raw SSE frame reader: keeps the wire format (id: / data: / comment lines) visible to the assertions. */
async function readFrames(res: Response, stop: (frames: Frame[]) => boolean, ms = 15_000, onFrame?: (frame: Frame) => void): Promise<Frame[]> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const frames: Frame[] = [];
  let buf = "";
  const timer = setTimeout(() => { reader.cancel().catch(() => {}); }, ms);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return frames;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const lines = block.split("\n");
        const frame: Frame = { data: "", comment: lines.every((l) => l.startsWith(":")) };
        for (const l of lines) {
          if (l.startsWith("id: ")) frame.id = l.slice(4);
          else if (l.startsWith("data: ")) frame.data += l.slice(6);
          else if (!l.startsWith(":")) assert.fail(`unexpected SSE line: ${JSON.stringify(l)}`);
        }
        frames.push(frame);
        onFrame?.(frame);
        if (stop(frames)) { await reader.cancel().catch(() => {}); return frames; }
      }
    }
  } finally { clearTimeout(timer); }
}

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

// ---------------------------------------------------------------- /api/events + session stream

describe("SSE：/api/events 与会话事件流", () => {
  let model: Awaited<ReturnType<typeof fakeModel>>;
  let crane: Crane;
  let server: Awaited<ReturnType<typeof startServer>>["server"];
  let base = "";
  let auth: Record<string, string> = {};

  before(async () => {
    process.env.R8_SSE_KEY = "sk-contract-sse-0000";
    model = await fakeModel([{ text: "契约回复" }]);
    const { home, rolesDir } = tempHome([{
      id: "r", name: "R", persona: "p", runtime: "agent", snapshots: { enabled: false },
      accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "R8_SSE_KEY" }],
    }]);
    crane = new Crane({ home, rolesDir });
    const started = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
    server = started.server;
    base = `http://127.0.0.1:${started.port}`;
    auth = { authorization: `Bearer ${started.devices.create("contract").token}` };
  });

  after(async () => {
    await crane.gateway.stop().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    await model.close();
  });

  test("contract SSE /api/events: text/event-stream, first frame is data-only { type: \"ready\", at, pendingApprovals }", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: auth, signal: ctrl.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
    assert.equal(res.headers.get("cache-control")?.includes("no-"), true);
    const frames = await readFrames(res, (f) => f.some((x) => !x.comment));
    ctrl.abort();
    const first = frames.find((f) => !f.comment)!;
    assert.equal(first.id, undefined, "bus frames carry no id: line");
    const e = JSON.parse(first.data);
    assert.equal(e.type, "ready");
    assert.equal(typeof e.at, "number");
    assert.equal(e.pendingApprovals, 0);
  });

  test("contract SSE /api/events: broadcast frames are data-only { type, at, ...fields } (settings_updated)", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: auth, signal: ctrl.signal });
    // 事件驱动等待：服务端先把订阅者加入 eventBus 再写 ready 帧，所以收到 ready 即可保证广播不会漏（不靠 sleep）。
    let onReady!: () => void;
    const ready = new Promise<void>((r) => { onReady = r; });
    const framesP = readFrames(
      res,
      (f) => f.some((x) => !x.comment && JSON.parse(x.data).type === "settings_updated"),
      15_000,
      (f) => { if (!f.comment && JSON.parse(f.data).type === "ready") onReady(); },
    );
    await Promise.race([ready, framesP.then(() => { throw new Error("stream ended before the ready frame"); })]);
    const current = await (await fetch(`${base}/api/settings`, { headers: auth })).json();
    const patch = await fetch(`${base}/api/settings`, {
      method: "PATCH", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ revision: current.revision, values: { fontSize: current.values.fontSize === 15 ? 16 : 15 } }),
    });
    assert.equal(patch.status, 200);
    const saved = await patch.json();
    const frames = await framesP;
    ctrl.abort();
    const evt = frames.filter((f) => !f.comment).map((f) => ({ id: f.id, e: JSON.parse(f.data) })).find((x) => x.e.type === "settings_updated")!;
    assert.equal(evt.id, undefined);
    assert.equal(typeof evt.e.at, "number");
    assert.equal(evt.e.revision, saved.revision);
  });

  test("contract SSE /api/events: a one-time ?ticket= replaces the bearer header exactly once", async () => {
    const { ticket } = await (await fetch(`${base}/api/tickets`, { method: "POST", headers: auth })).json();
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/events?ticket=${encodeURIComponent(ticket)}`, { signal: ctrl.signal });
    assert.equal(res.status, 200);
    const frames = await readFrames(res, (f) => f.some((x) => !x.comment));
    ctrl.abort();
    assert.equal(JSON.parse(frames.find((f) => !f.comment)!.data).type, "ready");
    const again = await fetch(`${base}/api/events?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(again.status, 401);
    assert.equal(typeof (await again.json()).error, "string");
  });

  test("contract SSE /api/events: no token → 401 JSON { error }", async () => {
    const res = await fetch(`${base}/api/events`);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(typeof (await res.json()).error, "string");
  });

  test("contract SSE session stream: persisted updates carry `id: N` + data, live deltas carry no id, ends after done", async () => {
    const res = await fetch(`${base}/api/roles/r/sessions/contract/messages`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
    const frames = (await readFrames(res, () => false)).filter((f) => !f.comment);
    const events = frames.map((f) => ({ id: f.id, e: JSON.parse(f.data) }));
    const persisted = events.filter((x) => x.e.type !== "delta" && x.e.type !== "thought" && x.e.type !== "status");
    assert.ok(persisted.length >= 3, "at least user, assistant and done are persisted");
    for (const x of persisted) {
      assert.equal(x.id, String(x.e.id), `${x.e.type}: id: line equals the event id`);
      assert.equal(typeof x.e.ts, "number");
      assert.equal(typeof x.e.turn, "number");
    }
    const ids = persisted.map((x) => x.e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "ids increase");
    for (const x of events.filter((y) => y.e.type === "delta")) assert.equal(x.id, undefined, "deltas are live-only");
    assert.ok(events.some((x) => x.e.type === "user" && x.e.text === "你好"));
    const done = events.at(-1)!.e;
    assert.equal(done.type, "done");
    assert.equal(done.status, "done");
  });

  test("contract session replay: ?since=0&stream=0 → JSON { events } with increasing ids", async () => {
    await crane.settle("r", "contract");
    const res = await fetch(`${base}/api/roles/r/sessions/contract/events?since=0&stream=0`, { headers: auth });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.events));
    const ids = body.events.map((e: any) => e.id);
    assert.ok(ids.length >= 3);
    assert.deepEqual(ids, [...ids].sort((a: number, b: number) => a - b));
    assert.equal(body.events[0].type, "session_start");
    assert.equal(body.events.at(-1).type, "done");
  });
});

// ---------------------------------------------------------------- gateway /v1/*

type Gw = { origin: string; gwToken: string; mainBase: string; deviceAuth: Record<string, string>; upstream: Awaited<ReturnType<typeof fakeModel>>; close: () => Promise<void> };

async function gateway(): Promise<Gw> {
  const upstream = await fakeModel([{ text: "hello" }, { text: "streamed" }, { text: "main-port" }]);
  const c = new Crane({ home: tmp("r8-gw-"), userHome: tmp("r8-gwu-") });
  c.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: upstream.url, key: "sk-aaaaaaaaaaaa1111", defaultModel: "m", models: ["m"] }));
  const s = await startServer(c, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  const deviceAuth = { authorization: `Bearer ${s.devices.create("gw").token}`, "content-type": "application/json" };
  const mainBase = `http://127.0.0.1:${s.port}`;
  const st: any = await (await fetch(`${mainBase}/api/gateway/config`, { method: "PATCH", headers: deviceAuth, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
  const { token } = await (await fetch(`${mainBase}/api/gateway/rotate-token`, { method: "POST", headers: deviceAuth })).json() as any;
  return {
    origin: st.baseUrl.replace(/\/v1$/, ""), gwToken: token, mainBase, deviceAuth, upstream,
    close: async () => { await c.gateway.stop().catch(() => {}); s.server.closeAllConnections?.(); s.server.close(); await upstream.close(); },
  };
}

describe("本地网关 /v1/*", () => {
  let gw: Gw;
  before(async () => { gw = await gateway(); });
  after(async () => { await gw.close(); });

  /** The gateway error shape (OpenAI style): { error: { message: string, type?: string } }. */
  function assertGatewayError(body: any, where: string) {
    assert.ok(body && typeof body.error === "object", `${where}: error must be an object`);
    assert.equal(typeof body.error.message, "string", `${where}: error.message`);
  }

  test("contract gateway /v1/models: 401 without a gateway token → { error: { message, type: auth_error } }", async () => {
    for (const headers of [{}, { authorization: "Bearer nope" }] as Record<string, string>[]) {
      const res = await fetch(`${gw.origin}/v1/models`, { headers });
      assert.equal(res.status, 401);
      assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
      const body = await res.json();
      assertGatewayError(body, "401");
      assert.equal(body.error.type, "auth_error");
    }
  });

  test("contract gateway /v1/models: { object: \"list\", data: [{ id, object: \"model\", owned_by }] } incl. the pool model", async () => {
    const res = await fetch(`${gw.origin}/v1/models`, { headers: { authorization: `Bearer ${gw.gwToken}` } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.object, "list");
    assert.ok(Array.isArray(body.data) && body.data.length > 0);
    for (const m of body.data) {
      assert.equal(typeof m.id, "string");
      assert.equal(m.object, "model");
      assert.equal(typeof m.owned_by, "string");
    }
    assert.ok(body.data.some((m: any) => m.id === "m"), "the pool's model is listed");
  });

  test("contract gateway on the main port: /v1/models accepts a device token (pre-authorized)", async () => {
    const res = await fetch(`${gw.mainBase}/v1/models`, { headers: gw.deviceAuth });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).object, "list");
  });

  test("contract gateway /v1/chat/completions (non-stream): chat.completion with choices[0].message and usage", async () => {
    const res = await fetch(`${gw.origin}/v1/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${gw.gwToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    const body = await res.json();
    assert.match(body.id, /^chatcmpl-/);
    assert.equal(body.object, "chat.completion");
    assert.equal(body.model, "m");
    assert.equal(body.choices[0].index, 0);
    assert.deepEqual(body.choices[0].message, { role: "assistant", content: "hello" });
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.deepEqual(Object.keys(body.usage).sort(), ["completion_tokens", "prompt_tokens", "total_tokens"]);
  });

  test("contract gateway /v1/chat/completions (stream): data-only chat.completion.chunk frames then data: [DONE]", async () => {
    const res = await fetch(`${gw.origin}/v1/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${gw.gwToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
    const frames = (await readFrames(res, () => false)).filter((f) => !f.comment);
    assert.equal(frames.at(-1)!.data, "[DONE]");
    const chunks = frames.slice(0, -1).map((f) => { assert.equal(f.id, undefined); return JSON.parse(f.data); });
    assert.ok(chunks.length >= 2);
    const ids = new Set(chunks.map((c) => c.id));
    assert.equal(ids.size, 1, "one completion id across chunks");
    for (const c of chunks) {
      assert.equal(c.object, "chat.completion.chunk");
      assert.equal(c.choices[0].index, 0);
    }
    assert.equal(chunks.map((c) => c.choices[0].delta.content ?? "").join(""), "streamed");
    const last = chunks.at(-1);
    assert.equal(last.choices[0].finish_reason, "stop");
    assert.deepEqual(Object.keys(last.usage).sort(), ["completion_tokens", "prompt_tokens", "total_tokens"]);
  });

  test("contract gateway: malformed JSON → 400 { error: { message } }; unknown /v1 path → 404 { error: { message } }", async () => {
    const bad = await fetch(`${gw.origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gw.gwToken}`, "content-type": "application/json" }, body: "{" });
    assert.equal(bad.status, 400);
    assertGatewayError(await bad.json(), "400");
    const missing = await fetch(`${gw.origin}/v1/nope`, { headers: { authorization: `Bearer ${gw.gwToken}` } });
    assert.equal(missing.status, 404);
    assertGatewayError(await missing.json(), "404");
  });

  test("contract gateway: forwards to the upstream without injecting a Crane User-Agent or the gateway token", async () => {
    const seen = gw.upstream.requests;
    assert.ok(seen.length >= 2, "upstream was called");
    for (const r of seen) {
      assert.equal(r.path, "/v1/chat/completions");
      assert.doesNotMatch(String(r.headers["user-agent"] ?? ""), /Crane\//, "the gateway does not set a product UA on pool requests");
      assert.notEqual(r.headers.authorization, `Bearer ${gw.gwToken}`, "the local gateway token never reaches the upstream");
      assert.equal(r.headers.authorization, "Bearer sk-aaaaaaaaaaaa1111");
    }
  });
});

