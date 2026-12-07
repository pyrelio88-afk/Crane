import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveServeNetwork, parseBindHost, parsePublicUrl } from "../src/deploy.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = { id: "r", name: "R", persona: "p", runtime: "chat", tools: [], accounts: [] };

test("serve network defaults to loopback and explicit public proxy remains loopback-only", () => {
  assert.deepEqual(resolveServeNetwork({}), { host: "127.0.0.1", tls: false, apiOnly: false });
  assert.deepEqual(resolveServeNetwork({ apiOnly: true, publicUrl: "https://crane.example.com" }), {
    host: "127.0.0.1", tls: false, apiOnly: true, publicUrl: "https://crane.example.com/",
  });
  assert.throws(() => resolveServeNetwork({ apiOnly: true, publicUrl: "http://crane.example.com" }), /HTTPS origin/);
  assert.throws(() => resolveServeNetwork({ apiOnly: true, publicUrl: "https://crane.example.com/path" }), /bare HTTPS origin/);
  assert.throws(() => resolveServeNetwork({ publicUrl: "https://crane.example.com" }), /--api-only/);
  assert.throws(() => resolveServeNetwork({ apiOnly: true, publicUrl: "https://crane.example.com", host: "0.0.0.0" }), /non-loopback address/);
});

test("non-loopback direct binding fails closed without TLS; LAN remains an explicit opt-in", () => {
  assert.equal(resolveServeNetwork({ lan: true }).host, "0.0.0.0");
  assert.throws(() => resolveServeNetwork({ host: "0.0.0.0" }), /needs --tls/);
  assert.equal(resolveServeNetwork({ host: "192.168.1.8", tls: true }).host, "192.168.1.8");
  assert.throws(() => resolveServeNetwork({ lan: true, host: "192.168.1.8" }), /either --lan or --host/);
  assert.throws(() => resolveServeNetwork({ desktop: true, apiOnly: true }), /--api-only/);
  assert.throws(() => resolveServeNetwork({ desktop: true, host: "127.0.0.1" }), /--host/);
  assert.deepEqual(resolveServeNetwork({ desktop: true, lan: true }), { host: "0.0.0.0", tls: false, apiOnly: false });
});

test("bind host and public URL parsers reject ambiguous/insecure values", () => {
  for (const host of ["", "0.0.0.0/evil", "crane.example.com", "user@127.0.0.1", "127.0.0.1:7788"])
    assert.throws(() => parseBindHost(host));
  assert.equal(parseBindHost("::1"), "::1");
  assert.equal(parsePublicUrl("https://crane.example.com:8443"), "https://crane.example.com:8443/");
  for (const url of ["http://crane.example.com", "https://user@crane.example.com", "https://crane.example.com/app", "https://crane.example.com/?q=x", "https://crane.example.com/#x"])
    assert.throws(() => parsePublicUrl(url));
});

test("trusted loopback proxy uses the proxy-overwritten client IP for per-address pairing limits", async () => {
  const { home, rolesDir } = tempHome([role]);
  const { server, port } = await startServer(new Crane({ home, rolesDir }), { port: 0, host: "127.0.0.1", trustedProxy: true, recover: false, automations: false });
  try {
    const attempt = (ip: string) => fetch(`http://127.0.0.1:${port}/api/pair`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ code: "wrong" }),
    });
    for (let i = 0; i < 5; i++) assert.equal((await attempt("198.51.100.10")).status, 401);
    assert.equal((await attempt("198.51.100.10")).status, 429, "sixth bad try from this address is blocked");
    assert.equal((await attempt("198.51.100.11")).status, 401, "another public address has an independent limit");
    for (let i = 0; i < 5; i++) assert.equal((await attempt(`bad-ip-${i}`)).status, 401, "invalid forwarded address falls back to the loopback peer bucket");
    assert.equal((await attempt("still-not-an-ip")).status, 429, "the fallback peer bucket enforces its own limit");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("API-only mode never serves browser files but keeps authenticated APIs online", async () => {
  const { home, rolesDir } = tempHome([role]);
  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, host: "127.0.0.1", apiOnly: true, recover: false, automations: false });
  try {
    for (const path of ["/", "/index.html", "/app.js", "/manifest.webmanifest"])
      assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, path);
    const token = devices.create("test").token;
    const status = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).pendingApprovals, 0);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
