import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

async function setup(t: TestContext) {
  const dirs = tempHome([{ id: "r", name: "R", persona: "p", runtime: "chat", tools: [], accounts: [{ id: "shared", use: "*" }], snapshots: { enabled: false } }]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const a = devices.create("Desktop"), b = devices.create("Phone");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const request = (token: string, path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  return { ...dirs, crane, port, a, b, request };
}

test("settings API: authenticated, revisioned, shared, and never cached", async t => {
  const { request, a, b } = await setup(t);
  assert.equal((await request("", "/api/settings")).status, 401);
  const initial = await request(a.token, "/api/settings");
  assert.equal(initial.headers.get("cache-control"), "no-store");
  const first = await initial.json();
  assert.equal(first.revision, 0);
  const saved = await request(a.token, "/api/settings", "PATCH", { revision: 0, values: { theme: "dark", fontSize: 18, serverName: "家里的电脑" } });
  assert.equal(saved.status, 200);
  const current = await saved.json();
  assert.equal(current.revision, 1);
  assert.deepEqual(await (await request(b.token, "/api/settings")).json(), current);
  const conflict = await request(b.token, "/api/settings", "PATCH", { revision: 0, values: { font: "serif" } });
  assert.equal(conflict.status, 409);
  assert.deepEqual((await conflict.json()).current, current);
  assert.equal((await request(b.token, "/api/settings", "PATCH", { values: { font: "mono" } })).status, 428);
  assert.equal((await request(b.token, "/api/settings", "PATCH", { revision: 1, values: { font: "mono" } })).status, 200);
  assert.equal((await (await request(a.token, "/api/settings")).json()).values.font, "mono");
});

test("settings API: rejects malformed input and preserves corrupt storage", async t => {
  const { home, request, a } = await setup(t);
  for (const body of [null, [], "wrong", { revision: 0, values: { command: "exec" } }, { revision: 0, values: { fontSize: 100 } }])
    assert.equal((await request(a.token, "/api/settings", "PATCH", body)).status, 400);
  const path = join(home, "settings.json");
  writeFileSync(path, "secret-corrupted-input");
  const response = await request(a.token, "/api/settings", "PATCH", { revision: 0, values: { theme: "light" } });
  assert.equal(response.status, 500);
  assert.ok(!(await response.text()).includes("secret-corrupted-input"));
  assert.equal(readFileSync(path, "utf8"), "secret-corrupted-input");
});

test("connection API: pairing is explicit and single-use, no tokens in metadata or audit", async t => {
  const { request, a, port, crane } = await setup(t);
  const info = await (await request(a.token, "/api/connection")).json();
  assert.deepEqual(info, { serverName: "我的 Crane", host: "127.0.0.1", port, lan: false, tls: false, addresses: [`http://127.0.0.1:${port}/`] });
  assert.equal((await request("", "/api/devices/pair", "POST")).status, 401);
  const created = await request(a.token, "/api/devices/pair", "POST");
  assert.equal(created.headers.get("cache-control"), "no-store");
  const { code, expires } = await created.json();
  assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  assert.ok(expires > Date.now() && expires <= Date.now() + 120000);
  const paired = await request("", "/api/pair", "POST", { code, name: "Tablet" });
  assert.equal(paired.status, 200);
  const { token } = await paired.json();
  assert.equal((await request(token, "/api/settings")).status, 200);
  assert.equal((await request("", "/api/pair", "POST", { code })).status, 401);
  const audit = JSON.stringify(crane.audit.tail(20));
  assert.ok(!audit.includes(code) && !audit.includes(token));
  const list = await (await request(a.token, "/api/devices")).text();
  assert.ok(!list.includes("hash") && !list.includes(token));
});

test("revoking a device immediately ends its live session stream", async t => {
  const { request, a, b, crane } = await setup(t);
  crane.session("r", "sync").append({ type: "user", text: "first" });
  const response = await request(b.token, "/api/roles/r/sessions/sync/events");
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  await reader.read();
  assert.equal((await request(a.token, `/api/devices/${b.deviceId}`, "DELETE")).status, 200);
  let ended = false;
  for (let i = 0; i < 4; i++) { if ((await reader.read()).done) { ended = true; break; } }
  assert.equal(ended, true);
  assert.equal((await request(b.token, "/api/settings")).status, 401);
  assert.equal((await request(a.token, "/api/settings")).status, 200);
  assert.equal((await request(a.token, `/api/devices/${b.deviceId}`, "DELETE")).status, 404);
});

test("static server rejects encoded traversal, directories and malformed escapes", async t => {
  const { request, a } = await setup(t);
  for (const path of ["/..%5cpackage.json", "/%2e%2e%2fpackage.json", "/avatars/", "/%XX"])
    assert.equal((await request(a.token, path)).status, 404, path);
  const page = await request(a.token, "/");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.ok((await page.text()).includes("Crane"));
});

test("static server serves the bundled OpenDyslexic webfonts with the font MIME type", async t => {
  const { request, a } = await setup(t);
  for (const file of ["OpenDyslexic-Regular.woff2", "OpenDyslexic-Bold.woff2", "OpenDyslexic-Italic.woff2"]) {
    const response = await request(a.token, `/fonts/${file}`);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get("content-type"), "font/woff2");
    assert.equal((await response.arrayBuffer()).byteLength, readFileSync(join("ui", "public", "fonts", file)).byteLength);
  }
  assert.equal((await request(a.token, "/fonts/OpenDyslexicMono-Regular.woff2")).status, 404, "the CC BY + Bitstream Mono variant is not distributed");
});

test("demo environment marker is authenticated, display-only and absent by default", async t => {
  const { home, request, a } = await setup(t);
  assert.equal((await request("", "/api/demo-environment")).status, 401);
  assert.deepEqual(await (await request(a.token, "/api/demo-environment")).json(), { demo: false });
  writeFileSync(join(home, "demo-environment.json"), JSON.stringify({ demo: true, fixture: "offline-test" }));
  const response = await request(a.token, "/api/demo-environment");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { demo: true });
  assert.equal((await (await request(a.token, "/api/settings")).json()).values.fontSize, 15);
});
