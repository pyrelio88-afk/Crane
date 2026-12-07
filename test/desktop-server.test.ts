import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { startServer, desktopStatePath, lanAddresses } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

process.env.TEST_KEY_A = "sk-a";
const roleJson = { id: "r", name: "R", persona: "p", runtime: "chat", tools: [], accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKeyEnv: "TEST_KEY_A" }] };

/** A port that something else is already listening on. */
async function occupied() {
  const blocker = createServer();
  await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
  const port = (blocker.address() as any).port as number;
  return { port, close: () => new Promise<void>((r) => blocker.close(() => r())) };
}

/** Raw HTTP so the test controls Host and proxy headers exactly (fetch rewrites some of them). */
function raw(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown; hostname?: string } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = httpRequest({ hostname: opts.hostname ?? "127.0.0.1", port, path, method: opts.method ?? "GET", agent: false, headers: { "content-type": "application/json", ...(opts.headers ?? {}) }, signal: AbortSignal.timeout(5000) }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => { let j: any = text; try { j = JSON.parse(text); } catch {} resolve({ status: res.statusCode!, body: j }); });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("EADDRINUSE: plain serve fails with a clear error instead of a stack", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const crane = new Crane({ home, rolesDir });
  const busy = await occupied();
  await assert.rejects(startServer(crane, { port: busy.port, automations: false }), (e: any) => e.code === "EADDRINUSE" && /already in use/.test(e.message));
  assert.ok(!existsSync(desktopStatePath(home)), "no desktop record outside desktop mode");
  await busy.close();
});

test("EADDRINUSE in desktop mode falls back to a free port and records it atomically", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const crane = new Crane({ home, rolesDir });
  const busy = await occupied();
  const { server, port, fellBack } = await startServer(crane, { port: busy.port, desktop: true, automations: false });
  assert.equal(fellBack, true);
  assert.notEqual(port, busy.port);
  const rec = JSON.parse(readFileSync(desktopStatePath(home), "utf8"));
  assert.deepEqual(Object.keys(rec).sort(), ["pid", "port", "startedAt"]);
  assert.equal(rec.pid, process.pid);
  assert.equal(rec.port, port);
  assert.ok(Math.abs(rec.startedAt - Date.now()) < 60_000);
  const ping = await raw(port, "/api/ping");
  assert.deepEqual([ping.status, ping.body], [200, { ok: true }]);
  await new Promise<void>((r) => server.close(() => r()));
  assert.ok(!existsSync(desktopStatePath(home)), "record removed on close");
  await busy.close();
});

test("desktop mode on a free preferred port uses it without falling back", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const busy = await occupied();
  await busy.close(); // now very likely free
  const { server, port, fellBack } = await startServer(new Crane({ home, rolesDir }), { port: busy.port, desktop: true, automations: false });
  assert.equal(port, busy.port);
  assert.equal(fellBack, false);
  await new Promise<void>((r) => server.close(() => r()));
});

test("GET /api/status: compact tray status, device token required", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, automations: false });
  const { token } = devices.create("desk");
  const status = await raw(port, "/api/status", { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(status.body, { runningRoles: [], pendingApprovals: 0 });
  assert.equal((await raw(port, "/api/status")).status, 401);
  await new Promise<void>((r) => server.close(() => r()));
});

test("desktop bootstrap: one-time secret from this computer only, never from a browser", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const secret = "s".repeat(20) + Math.random().toString(36).slice(2) + "x".repeat(20);
  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, desktop: true, desktopSecret: secret, automations: false });
  const boot = (headers: Record<string, string> = {}, body: unknown = { secret }) => raw(port, "/api/desktop/bootstrap", { method: "POST", headers, body });

  assert.equal((await boot({ origin: `http://127.0.0.1:${port}` })).status, 403, "browser origin refused");
  assert.equal((await boot({ "sec-fetch-site": "same-origin" })).status, 403, "fetch metadata refused");
  assert.equal((await boot({ "x-forwarded-for": "10.0.0.9" })).status, 403, "proxied request refused");
  assert.equal((await boot({ forwarded: "for=10.0.0.9" })).status, 403);
  assert.equal((await boot({ host: "evil.example:" + port })).status, 403, "DNS rebinding host refused");
  assert.equal((await boot({}, { secret: "wrong" })).status, 401);

  const ok = await boot({ host: `localhost:${port}` });
  assert.equal(ok.status, 200);
  assert.match(ok.body.token, /^crd_/);
  assert.equal(devices.verify(ok.body.token)?.desktop, true);
  assert.equal((await boot()).status, 403, "single use");

  // The token works like any device token.
  const health = await raw(port, "/api/health", { headers: { authorization: `Bearer ${ok.body.token}` } });
  assert.equal(health.status, 200);
  const status = await raw(port, "/api/status", { headers: { authorization: `Bearer ${ok.body.token}` } });
  assert.deepEqual(status.body, { runningRoles: [], pendingApprovals: 0 });
  assert.equal((await raw(port, "/api/status")).status, 401);
  await new Promise<void>((r) => server.close(() => r()));
});

test("desktop bootstrap: off without desktop mode, short secrets, or after repeated wrong secrets", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const secret = "k".repeat(48);
  for (const opts of [{ desktopSecret: secret }, { desktop: true, desktopSecret: "short" }, { desktop: true }]) {
    const { server, port } = await startServer(new Crane({ home, rolesDir }), { port: 0, automations: false, ...opts });
    assert.equal((await raw(port, "/api/desktop/bootstrap", { method: "POST", body: { secret: opts.desktopSecret ?? "" } })).status, 403, JSON.stringify(opts));
    await new Promise<void>((r) => server.close(() => r()));
  }
  const { server, port } = await startServer(new Crane({ home, rolesDir }), { port: 0, desktop: true, desktopSecret: secret, automations: false });
  for (let i = 0; i < 5; i++) assert.equal((await raw(port, "/api/desktop/bootstrap", { method: "POST", body: { secret: "nope" + i } })).status, 401);
  assert.equal((await raw(port, "/api/desktop/bootstrap", { method: "POST", body: { secret } })).status, 403, "disarmed after 5 failures");
  await new Promise<void>((r) => server.close(() => r()));
});

test("replaceDesktop keeps at most one desktop device and revokes the previous token", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const { server, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, automations: false });
  const phone = devices.create("phone");
  const a = devices.replaceDesktop();
  const b = devices.replaceDesktop();
  assert.equal(devices.verify(a.token), null);
  assert.ok(devices.verify(b.token));
  assert.ok(devices.verify(phone.token), "other devices untouched");
  assert.equal(devices.list().filter((d) => d.desktop).length, 1);
  server.close();
});

test("POST /api/shutdown: needs a device token, this computer, no proxy headers; then closes gracefully", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  let shutdowns = 0;
  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, desktop: true, automations: false, onShutdown: () => { shutdowns++; } });
  const { token } = devices.create("desk");
  const auth = { authorization: `Bearer ${token}` };
  const shut = (headers: Record<string, string>) => raw(port, "/api/shutdown", { method: "POST", headers, body: {} });

  assert.equal((await shut({})).status, 401, "no token");
  assert.equal((await shut({ authorization: "Bearer crd_wrong" })).status, 401, "bad token");
  assert.equal((await shut({ ...auth, "x-forwarded-for": "127.0.0.1" })).status, 403, "X-Forwarded-For cannot vouch for loopback");
  assert.equal((await shut({ ...auth, "x-real-ip": "127.0.0.1" })).status, 403);
  assert.equal((await shut({ ...auth, forwarded: "for=127.0.0.1" })).status, 403);
  assert.equal((await shut({ ...auth, host: `crane.example:${port}` })).status, 403, "non-loopback Host (rebinding)");
  assert.equal((await shut({ ...auth, origin: "https://evil.example" })).status, 403, "cross-origin");
  assert.equal(shutdowns, 0);
  assert.ok(server.listening);

  const closed = new Promise<void>((r) => server.once("close", () => r()));
  const ok = await shut(auth);
  assert.equal(ok.status, 202);
  await closed;
  for (let i = 0; i < 50 && !shutdowns; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(shutdowns, 1);
  assert.equal(server.listening, false);
  assert.ok(!existsSync(desktopStatePath(home)));
  await assert.rejects(raw(port, "/api/ping"));
});

test("POST /api/shutdown is refused from a non-loopback address", async (t) => {
  const ip = lanAddresses()[0];
  if (!ip) { t.skip("no non-loopback IPv4 address in this environment"); return; }
  const { home, rolesDir } = tempHome([roleJson]);
  let shutdowns = 0;
  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, host: "0.0.0.0", automations: false, onShutdown: () => { shutdowns++; } });
  t.after(() => new Promise<void>((r2) => server.close(() => r2())));
  const { token } = devices.create("lan phone");
  const r = await raw(port, "/api/shutdown", { method: "POST", hostname: ip, headers: { authorization: `Bearer ${token}`, host: `127.0.0.1:${port}` }, body: {} });
  assert.equal(r.status, 403);
  const boot = await raw(port, "/api/desktop/bootstrap", { method: "POST", hostname: ip, headers: { host: `127.0.0.1:${port}` }, body: { secret: "x" } });
  assert.equal(boot.status, 403);
  assert.equal(shutdowns, 0);
  await new Promise<void>((r2) => server.close(() => r2()));
});
