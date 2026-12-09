import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync, existsSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { startServer, desktopStatePath, lanAddresses } from "../src/server.ts";
import { ensureCert, findOpenssl } from "../src/tls.ts";
import { tempHome } from "./helpers.ts";

process.env.TEST_KEY_A = "sk-a";
const roleJson = { id: "r", name: "R", persona: "p", runtime: "chat", tools: [], accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKeyEnv: "TEST_KEY_A" }] };

type Res = { status: number; body: any };
function get(scheme: "http" | "https", port: number, path: string, opts: { ca?: string; hostname?: string; headers?: Record<string, string> } = {}) {
  return new Promise<Res>((resolve, reject) => {
    const hostname = opts.hostname ?? "127.0.0.1";
    const req = (scheme === "https" ? httpsRequest : httpRequest)({
      hostname, port, path, agent: false, ...(opts.ca ? { ca: opts.ca } : {}),
      headers: { host: `${hostname}:${port}`, ...(opts.headers ?? {}) }, signal: AbortSignal.timeout(5000),
    }, (res) => {
      let s = ""; res.setEncoding("utf8"); res.on("data", (c) => (s += c));
      res.on("end", () => { let j: any = s; try { j = JSON.parse(s); } catch {} resolve({ status: res.statusCode!, body: j }); });
    });
    req.on("error", reject); req.end();
  });
}

test("desktop + TLS: phones get HTTPS on the TLS port, the window a plain listener on 127.0.0.1 only; desktop.json names both", async (t) => {
  if (!findOpenssl()) { t.skip("openssl not installed"); return; }
  const { home, rolesDir } = tempHome([roleJson]);
  const cert = ensureCert(home, []);
  const { server, port, localPort, devices } = await startServer(new Crane({ home, rolesDir }), {
    port: 0, host: "127.0.0.1", desktop: true, automations: false, channels: false, tls: { key: cert.key, cert: cert.cert, fingerprint256: cert.fingerprint256 },
  });
  let closed = false;
  t.after(() => { if (!closed) server.close(); });
  assert.ok(localPort && localPort !== port, `separate loopback port (${localPort} vs ${port})`);

  // The record the desktop shell reads: the window's port, and the phones' port with its scheme.
  const record = JSON.parse(readFileSync(desktopStatePath(home), "utf8"));
  assert.equal(record.pid, process.pid);
  assert.equal(record.port, localPort);
  assert.equal(record.phonePort, port);
  assert.equal(record.phoneTls, true);

  // Each port speaks only its own protocol: no plain HTTP on the TLS port, no TLS on the loopback one.
  assert.deepEqual(await get("https", port, "/api/ping", { ca: cert.cert }), { status: 200, body: { ok: true } });
  assert.deepEqual(await get("http", localPort!, "/api/ping"), { status: 200, body: { ok: true } });
  await assert.rejects(get("http", port, "/api/ping"), "plain HTTP is not served on the TLS port");
  await assert.rejects(get("https", localPort!, "/api/ping", { ca: cert.cert }), "the loopback port is plain HTTP");
  // The plain listener is bound to 127.0.0.1, never to the LAN.
  const lan = lanAddresses()[0];
  if (lan) await assert.rejects(get("http", localPort!, "/api/ping", { hostname: lan }), "plain listener unreachable from the LAN address");

  // Same API on both: the connection info always describes the phone side (TLS port, https), whichever port asked.
  const { token } = devices.create("desk");
  const auth = { authorization: `Bearer ${token}` };
  for (const [scheme, p] of [["http", localPort!], ["https", port]] as const) {
    const conn = await get(scheme, p, "/api/connection", { ca: cert.cert, headers: auth });
    assert.equal(conn.status, 200);
    assert.equal(conn.body.tls, true);
    assert.equal(conn.body.port, port, `phone port reported via ${scheme}`);
    assert.equal(conn.body.tlsFingerprint256, cert.fingerprint256);
    assert.ok(conn.body.addresses.every((a: string) => a.startsWith("https://") && a.endsWith(`:${port}/`)), JSON.stringify(conn.body.addresses));
  }
  // Snippets name the connection they were asked over.
  const viaLocal = await get("http", localPort!, "/api/gateway/snippet?agent=claude", { headers: auth });
  const viaTls = await get("https", port, "/api/gateway/snippet?agent=claude", { ca: cert.cert, headers: auth });
  assert.equal(viaLocal.status, 200);
  assert.equal(viaTls.status, 200);
  assert.match(JSON.stringify(viaLocal.body), new RegExp(`http://127\\.0\\.0\\.1:${localPort}`));
  assert.doesNotMatch(JSON.stringify(viaLocal.body), /https:\/\//);
  assert.match(JSON.stringify(viaTls.body), new RegExp(`https://127\\.0\\.0\\.1:${port}`));

  // Closing the server closes the loopback listener too, and removes the record.
  await new Promise<void>((r) => server.close(() => r()));
  closed = true;
  await assert.rejects(get("http", localPort!, "/api/ping"), "loopback listener closed with the server");
  assert.equal(existsSync(desktopStatePath(home)), false);
});

test("desktop without TLS, and TLS without desktop: one listener, record unchanged", async (t) => {
  const { home, rolesDir } = tempHome([roleJson]);
  const plain = await startServer(new Crane({ home, rolesDir }), { port: 0, host: "127.0.0.1", desktop: true, automations: false, channels: false });
  t.after(() => plain.server.close());
  assert.equal(plain.localPort, undefined);
  const record = JSON.parse(readFileSync(desktopStatePath(home), "utf8"));
  assert.equal(record.port, plain.port);
  assert.equal(record.phonePort, undefined);
  assert.equal(record.phoneTls, undefined);
  if (!findOpenssl()) return;
  const other = tempHome([roleJson]);
  const cert = ensureCert(other.home, []);
  const tls = await startServer(new Crane({ home: other.home, rolesDir: other.rolesDir }), { port: 0, automations: false, channels: false, tls: { key: cert.key, cert: cert.cert } });
  t.after(() => tls.server.close());
  assert.equal(tls.localPort, undefined, "plain loopback listener only for the desktop Core");
});
