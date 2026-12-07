import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DeviceStore, PAIR_TTL_MS, pairCheckCode } from "../src/auth.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

process.env.TEST_KEY_A = "sk-a";
const roleJson = { id: "r", name: "R", persona: "p", runtime: "chat", tools: [], accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKeyEnv: "TEST_KEY_A" }] };

test("pairing codes are single-use, expire, and tokens are stored hashed", () => {
  const { home } = tempHome([]);
  const store = new DeviceStore(home);
  const { code } = store.createPairing();
  assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  const r = store.redeem(code.toLowerCase().replace("-", " "), "iPhone")!;
  assert.ok(r.token.startsWith("crd_"));
  assert.equal(store.redeem(code), null, "single use");
  const raw = readFileSync(join(home, "devices.json"), "utf8");
  assert.ok(!raw.includes(r.token), "token must not be stored in clear");
  assert.ok(!raw.includes(code.replace("-", "")), "code must not be stored in clear");
  assert.equal(store.verify(r.token)!.name, "iPhone");
  assert.equal(store.verify("crd_wrong"), null);

  const expired = store.createPairing(-1);
  assert.equal(store.redeem(expired.code), null, "expired");
  assert.equal(PAIR_TTL_MS, 120_000, "2 minutes");
});

test("revocation and cross-process visibility (CLI writes, server reads)", () => {
  const { home } = tempHome([]);
  const server = new DeviceStore(home);
  const cli = new DeviceStore(home);
  const { code } = cli.createPairing();           // `crane pair` in another process
  const r = server.redeem(code, "Mac")!;          // the running server sees it
  assert.ok(server.verify(r.token));
  assert.equal(cli.list().length, 1);
  assert.ok(cli.revoke(r.deviceId));              // `crane devices revoke`
  assert.equal(server.verify(r.token), null);
});

test("legacy ~/.crane/token migrates to a device and the file is removed", () => {
  const { home } = tempHome([]);
  writeFileSync(join(home, "token"), "old-token-123\n");
  const store = new DeviceStore(home);
  assert.equal(store.migrateLegacy(), true);
  assert.ok(!existsSync(join(home, "token")));
  assert.equal(store.verify("old-token-123")!.legacy, true);
  assert.equal(store.migrateLegacy(), false);
});

test("HTTP: pair → header auth; query-string tokens refused; tickets are one-shot; revoke works", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  writeFileSync(join(home, "token"), "legacy-tok\n");
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const base = `http://127.0.0.1:${port}`;
  const post = (p: string, body: any, h: any = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });

  const badPair = await post("/api/pair", { code: "WRONG-CODE0" });
  assert.equal(badPair.status, 401);
  assert.equal(badPair.headers.get("www-authenticate"), null, "pairing errors must never trigger local-session replay");
  const { code } = new DeviceStore(home).createPairing();
  const pr = await post("/api/pair", { code, name: "Android" });
  assert.equal(pr.status, 200);
  const { token, deviceId, check } = await pr.json();
  assert.equal(check, pairCheckCode(code), "the phone gets the same check code the computer shows");
  assert.equal((await post("/api/pair", { code })).status, 401, "code is single use");

  const auth = { authorization: `Bearer ${token}` };
  assert.equal((await fetch(`${base}/api/roles`, { headers: auth })).status, 200);
  assert.equal((await fetch(`${base}/api/roles?token=${token}`)).status, 401, "no tokens in URLs");
  assert.equal((await fetch(`${base}/api/roles`, { headers: { authorization: "Bearer legacy-tok" } })).status, 200, "migrated legacy token");

  const { ticket } = await (await post("/api/tickets", {}, auth)).json();
  assert.ok(devices.useTicket(ticket));
  assert.equal(devices.useTicket(ticket), null, "ticket is single use");

  const list = await (await fetch(`${base}/api/devices`, { headers: auth })).json();
  assert.ok(list.find((d: any) => d.id === deviceId && d.current));
  assert.ok(!JSON.stringify(list).includes("hash"));
  assert.equal((await fetch(`${base}/api/devices/${deviceId}`, { method: "DELETE", headers: auth })).status, 200);
  const revoked = await fetch(`${base}/api/roles`, { headers: auth });
  assert.equal(revoked.status, 401, "revoked");
  assert.equal(revoked.headers.get("www-authenticate"), 'Bearer realm="Crane Core"');
  server.close();
});

test("HTTP: pairing brute force is rate limited", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const { server, port } = await startServer(new Crane({ home, rolesDir }), { port: 0 });
  let last = 0;
  for (let i = 0; i < 21; i++)
    last = (await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", body: JSON.stringify({ code: `BAD${i}` }) })).status;
  assert.equal(last, 429);
  server.close();
});

test("HTTP: a paired device can be renamed; the name is cleaned and the hash never leaves", async () => {
  const { home, rolesDir } = tempHome([roleJson]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const base = `http://127.0.0.1:${port}`;
  const me = devices.create("Mozilla/5.0 (iPad)");
  const other = devices.create("Android");
  const auth = { authorization: `Bearer ${me.token}`, "content-type": "application/json" };
  const patch = (id: string, body: any) => fetch(`${base}/api/devices/${id}`, { method: "PATCH", headers: auth, body: JSON.stringify(body) });
  const r = await patch(other.deviceId, { name: "  书房\n平板  " });
  assert.equal(r.status, 200);
  const saved = await r.json();
  assert.equal(saved.name, "书房 平板");
  assert.equal(saved.current, false);
  assert.ok(!("hash" in saved));
  assert.equal((await patch(other.deviceId, { name: "   " })).status, 400);
  assert.equal((await patch("nope", { name: "x" })).status, 404);
  const list = await (await fetch(`${base}/api/devices`, { headers: auth })).json();
  assert.ok(list.some((d: any) => d.name === "书房 平板"));
  assert.match(readFileSync(join(home, "audit.jsonl"), "utf8"), /device_renamed/);
  server.close();
});

test("pairing check code: short, stable, bound to the code and the TLS certificate", () => {
  const c = pairCheckCode("ABCDE-FGHJK");
  assert.match(c, /^[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(pairCheckCode("abcde fghjk"), c, "spacing and case do not matter");
  assert.notEqual(pairCheckCode("ABCDE-FGHJL"), c);
  const fp = "AA:BB:CC:" + "00:".repeat(28) + "11";
  assert.notEqual(pairCheckCode("ABCDE-FGHJK", fp), c, "another certificate, another check code");
  assert.equal(pairCheckCode("ABCDE-FGHJK", fp.toLowerCase()), pairCheckCode("ABCDE-FGHJK", fp));
});
