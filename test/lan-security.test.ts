import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { execFile } from "node:child_process";
import { statSync, mkdtempSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DeviceStore, PAIR_TTL_MS } from "../src/auth.ts";
import { Crane } from "../src/engine.ts";
import { startServer, lanAddresses } from "../src/server.ts";
import { ensureCert, findOpenssl } from "../src/tls.ts";
import { tempHome } from "./helpers.ts";

process.env.TEST_KEY_A = "sk-a";
const roleJson = { id: "r", name: "R", persona: "p", runtime: "chat", tools: [], accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKeyEnv: "TEST_KEY_A" }] };
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

function post(port: number, path: string, body: unknown, opts: { hostname?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpRequest({ hostname: opts.hostname ?? "127.0.0.1", port, path, method: "POST", agent: false, headers: { "content-type": "application/json", host: `127.0.0.1:${port}`, ...(opts.headers ?? {}) }, signal: AbortSignal.timeout(5000) }, (res) => {
      let t = ""; res.setEncoding("utf8"); res.on("data", (c) => (t += c));
      res.on("end", () => { let j: any = t; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode!, body: j }); });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("pairing codes last 2 minutes and pairing any device retires every other outstanding code", () => {
  const { home } = tempHome([]);
  const store = new DeviceStore(home);
  assert.equal(PAIR_TTL_MS, 2 * 60_000);
  const a = store.createPairing(), b = store.createPairing();
  assert.ok(a.expires - Date.now() <= PAIR_TTL_MS && a.expires - Date.now() > PAIR_TTL_MS - 5000);
  store.create("cli-minted device"); // minting directly does not touch codes
  assert.ok(store.redeem(a.code, "phone", "192.168.1.20"));
  assert.equal(store.redeem(b.code, "intruder", "192.168.1.66"), null, "rotated after use");
  const d = store.list().find((x) => x.name === "phone")!;
  assert.equal(d.ip, "192.168.1.20", "pairing address is recorded");
  const c = store.createPairing();
  assert.ok(store.redeem(c.code, "mapped", "::ffff:192.168.1.21"));
  assert.equal(store.list().find((x) => x.name === "mapped")!.ip, "192.168.1.21");
});

test("a code bound to this computer cannot be redeemed from another address, and is not burnt by trying", () => {
  const { home } = tempHome([]);
  const store = new DeviceStore(home);
  const { code } = store.createPairing(undefined, { bindIp: "loopback" });
  assert.equal(store.redeem(code, "lan", "192.168.1.30"), null);
  assert.equal(store.redeem(code, "lan6", "fe80::1"), null);
  assert.ok(store.redeem(code, "window", "::ffff:127.0.0.1"));
});

test("HTTP pairing: 5 failures per address lock that address out, even with a valid code", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, automations: false });
  for (let i = 0; i < 5; i++) assert.equal((await post(port, "/api/pair", { code: `BAD${i}` })).status, 401);
  const { code } = devices.createPairing();
  assert.equal((await post(port, "/api/pair", { code })).status, 429);
  // A forwarded header does not buy a fresh budget.
  assert.equal((await post(port, "/api/pair", { code }, { headers: { "x-forwarded-for": "10.9.9.9" } })).status, 429);
  server.close();
});

test("HTTP: {local:true} pairing codes are redeemable from this computer only", async (t) => {
  const { home, rolesDir } = tempHome([roleJson]);
  const lan = lanAddresses()[0];
  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, host: lan ? "0.0.0.0" : "127.0.0.1", automations: false });
  t.after(() => server.close());
  const { token } = devices.create("desk");
  const auth = { authorization: `Bearer ${token}` };
  const local = (await post(port, "/api/devices/pair", { local: true }, { headers: auth })).body.code;
  if (lan) assert.equal((await post(port, "/api/pair", { code: local, name: "phone" }, { hostname: lan })).status, 401, "LAN peer refused");
  const ok = await post(port, "/api/pair", { code: local, name: "window" });
  assert.equal(ok.status, 200);
  assert.equal(devices.list().find((d) => d.id === ok.body.deviceId)!.ip, "127.0.0.1");
  const open = (await post(port, "/api/devices/pair", {}, { headers: auth })).body.code;
  if (lan) assert.equal((await post(port, "/api/pair", { code: open, name: "phone" }, { hostname: lan })).status, 200, "unbound code works from the LAN");
});

function cli(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    execFile(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, ...args], { env: { ...process.env, ...env }, timeout: 30_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err as any).code ?? 1 : 0, out: String(stdout) + String(stderr) }));
  });
}

test("`crane pair --lan` states plainly that LAN mode is for a fully trusted home network", async () => {
  const home = mkdtempSync(join(tmpdir(), "crane-lan-"));
  const r = await cli(["pair", "--lan"], { CRANE_HOME: home });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /expires in 2 minutes/);
  assert.match(r.out, /完全信任的家庭网络/);
  assert.match(r.out, /home network you fully trust/);
  assert.match(r.out, /public, office, school or hotel/);
  assert.match(r.out, /--tls/);
});

test("--tls fails closed without openssl (never falls back to plain HTTP)", async () => {
  const { home } = tempHome([]);
  assert.throws(() => ensureCert(home, [], { openssl: null }), /needs openssl/);
  const r = await cli(["serve", "--lan", "--tls", "--port", "0"], { CRANE_HOME: mkdtempSync(join(tmpdir(), "crane-tls-")), CRANE_OPENSSL: "/nonexistent/openssl" });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /needs openssl/);
  assert.doesNotMatch(r.out, /Crane is running/);
});

test("--tls: self-signed certificate via openssl, key 0600, SAN covers the hosts, HTTPS works, reused", async (t) => {
  if (!findOpenssl()) { t.skip("openssl not installed"); return; }
  const { home, rolesDir } = tempHome([roleJson]);
  const cert = ensureCert(home, ["192.168.50.7"]);
  assert.equal(cert.created, true);
  if (process.platform !== "win32") assert.equal(statSync(join(cert.dir, "key.pem")).mode & 0o777, 0o600);
  const x = new X509Certificate(cert.cert);
  assert.match(x.subjectAltName ?? "", /IP Address:127\.0\.0\.1/);
  assert.match(x.subjectAltName ?? "", /IP Address:192\.168\.50\.7/);
  assert.match(x.subjectAltName ?? "", /DNS:localhost/);
  assert.ok(new Date(x.validTo).getTime() - Date.now() < 398 * 86400_000);
  assert.equal(ensureCert(home, ["192.168.50.7"]).created, false, "reused while it covers the hosts");
  assert.equal(ensureCert(home, ["192.168.50.7"]).fingerprint256, cert.fingerprint256);
  const moved = ensureCert(home, ["192.168.50.8"]);
  assert.equal(moved.created, true, "a new LAN address gets a new certificate");

  const { server, port, devices } = await startServer(new Crane({ home, rolesDir }), { port: 0, automations: false, tls: { key: moved.key, cert: moved.cert } });
  t.after(() => server.close());
  const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpsRequest({ hostname: "127.0.0.1", port, path, ca: moved.cert, agent: false, headers, signal: AbortSignal.timeout(5000) }, (res) => {
      let s = ""; res.setEncoding("utf8"); res.on("data", (c) => (s += c)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(s) }));
    });
    req.on("error", reject); req.end();
  });
  assert.deepEqual(await get("/api/ping"), { status: 200, body: { ok: true } }, "certificate verifies against itself for 127.0.0.1");
  const { token } = devices.create("t");
  const conn = await get("/api/connection", { authorization: `Bearer ${token}` });
  assert.equal(conn.body.tls, true);
  assert.ok(conn.body.addresses.every((a: string) => a.startsWith("https://")));
  await assert.rejects(post(port, "/api/pair", { code: "X" }), "plain HTTP is not served on the TLS port");
});
