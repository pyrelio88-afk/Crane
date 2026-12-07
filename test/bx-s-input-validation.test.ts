// BX-S: /api 输入校验与错误码一致性的零散问题。本机，不调用上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { DeviceStore } from "../src/auth.ts";
import { tempHome } from "./helpers.ts";

async function setup(t: TestContext) {
  const crane = new Crane(tempHome([{ id: "coder", name: "c", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] }]));
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  const { token } = devices.create("bx");
  const api = (p: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { crane, api, devices };
}

test("BX-S audit ?limit=0 / -5 / abc bypasses the 500-entry cap and returns the whole audit log", async (t) => {
  const { crane, api } = await setup(t);
  for (let i = 0; i < 520; i++) crane.audit.append("bx_probe", { i });
  for (const limit of ["0", "-5", "abc"]) {
    const { entries } = await (await api(`/audit?limit=${limit}`)).json() as any;
    assert.ok(entries.length <= 500, `limit=${limit} returned ${entries.length} entries`);
  }
});

test("BX-S malformed bodies answer 500 (TypeError) instead of 400", async (t) => {
  const { api } = await setup(t);
  const got = {
    projectsEmpty: (await api("/projects", "POST", {})).status,          // primaryRepo missing → normalizeWslOrLocalPath(undefined).trim
    botsBadId: (await api("/bots", "POST", { id: 1, name: "x" })).status, // input.id?.trim is not a function
  };
  assert.deepEqual(got, { projectsEmpty: 400, botsBadId: 400 });
});

test("BX-S SSE tickets that are issued but never used are never pruned", () => {
  const devices = new DeviceStore(tempHome([]).home);
  const { deviceId } = devices.create("bx");
  const realNow = Date.now;
  try {
    for (let i = 0; i < 2000; i++) devices.issueTicket(deviceId);
    Date.now = () => realNow() + 24 * 3600_000; // a day later every ticket is long expired
    devices.issueTicket(deviceId);
    devices.useTicket("not-a-ticket");
  } finally { Date.now = realNow; }
  assert.ok((devices as any).tickets.size < 100, `${(devices as any).tickets.size} expired tickets still held`);
});

test("BX-S unauthenticated webhook path reads (up to 5 MB) and parses the body before checking the path key", async (t) => {
  const { api } = await setup(t);
  // wrong channel/key with malformed JSON: a key check first would answer 404; the body is read & parsed first → 400
  const r = await fetch(new URL("/api/hooks/channels/nope/badkey", (await api("/ping")).url), { method: "POST", body: "{" + "x".repeat(4_000_000) });
  assert.equal(r.status, 404, `answered ${r.status}: the 4 MB body was buffered and parsed for an unknown channel/key`);
});

test("BX-S14 (修复回归): an over-limit body answers 413 instead of a connection reset, declared or streamed", async (t) => {
  const { api, devices } = await setup(t);
  const { token } = devices.create("bx-413");
  const u = new URL((await api("/ping")).url.replace("/ping", "/settings"));
  const { request } = await import("node:http");
  const send = (declared: boolean) => new Promise<number | string>((resolve) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (declared) headers["content-length"] = String(50 * (1 << 20));
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "PATCH", headers }, (res) => { res.resume(); resolve(res.statusCode!); });
    req.on("error", (e) => resolve((e as NodeJS.ErrnoException).code ?? String(e)));
    const block = Buffer.alloc(1 << 20, 120);
    let sent = 0;
    const pump = () => { while (sent < 50) { sent++; if (!req.write(block)) return void req.once("drain", pump); } req.end(); };
    pump();
  });
  assert.equal(await send(true), 413, "declared 50 MB");
  assert.equal(await send(false), 413, "streamed (chunked) 50 MB");
});
