/**
 * A9 (spec step 9) account / proxy / CLI-profile isolation audit.
 * Every test here reproduced a real leak on the unpatched source and is the regression for its fix.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer, connect as netConnect, type Socket } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { tempHome, fakeModel } from "./helpers.ts";
import { fakeConnectProxy } from "./helpers-proxy.ts";
import { BotAccountStore } from "../src/bot-accounts.ts";
import { ProviderInstanceStore } from "../src/provider-instances.ts";
import { ProviderVault } from "../src/vault.ts";
import { makeProvider } from "../src/providers/index.ts";

const roles = [{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }];

function tmp(t: any, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

/** A minimal SOCKS5 proxy (no auth or user/pass) that counts tunnels. */
async function fakeSocks5(user?: string, pass?: string) {
  const seen: string[] = [];
  const relayed = { n: 0 };
  const socks = new Set<Socket>();
  const server = createNetServer((c) => {
    socks.add(c); c.on("close", () => socks.delete(c)); c.on("error", () => {});
    let stage = 0; let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]) {
        const methods = [...buf.subarray(2, 2 + buf[1])];
        buf = buf.subarray(2 + buf[1]);
        if (user) { if (!methods.includes(2)) { c.end(Buffer.from([5, 0xff])); return; } c.write(Buffer.from([5, 2])); stage = 1; }
        else { c.write(Buffer.from([5, 0])); stage = 2; }
      }
      if (stage === 1 && buf.length >= 2) {
        const ul = buf[1]; if (buf.length < 3 + ul) return; const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
        const u = buf.subarray(2, 2 + ul).toString(); const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        if (u !== user || p !== pass) { c.end(Buffer.from([1, 1])); return; }
        c.write(Buffer.from([1, 0])); stage = 2;
      }
      if (stage === 2 && buf.length >= 5) {
        let host = ""; let off = 4;
        if (buf[3] === 1) { if (buf.length < 10) return; host = [...buf.subarray(4, 8)].join("."); off = 8; }
        else if (buf[3] === 3) { const l = buf[4]; if (buf.length < 7 + l) return; host = buf.subarray(5, 5 + l).toString(); off = 5 + l; }
        else { c.destroy(); return; }
        const port = buf.readUInt16BE(off);
        const rest = buf.subarray(off + 2);
        c.off("data", onData);
        seen.push(`${host}:${port}`);
        const up = netConnect(port, host, () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          c.on("data", (d: Buffer) => { relayed.n += d.length; });
          if (rest.length) { relayed.n += rest.length; up.write(rest); }
          c.pipe(up); up.pipe(c);
        });
        socks.add(up); up.on("close", () => socks.delete(up)); up.on("error", () => c.destroy());
      }
    };
    c.on("data", onData);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port as number;
  const close = () => new Promise<void>((r) => { for (const s of socks) s.destroy(); server.close(() => r()); });
  return { port, seen, relayed, close };
}

const ask = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [] } as any;

test("A9-1 Code pool: every API-key slot reaches the model only through its own 1:1 proxy (never the real IP)", async (t) => {
  const model = await fakeModel([{ text: "one", json: true }, { text: "two" }]);
  const pa = await fakeConnectProxy();
  const pb = await fakeConnectProxy();
  t.after(async () => { await pa.close(); await pb.close(); });
  const { home } = tempHome(roles as any);
  const vault = new ProviderVault(home);
  const prov = vault.add({ name: "Proxied", baseUrl: model.url, defaultModel: "m",
    proxies: [`http://ua:pa@127.0.0.1:${pa.port}`, `http://ub:pb@127.0.0.1:${pb.port}`] });
  vault.addKey(prov.id, "sk-slot-a-1111111111", "A");
  vault.addKey(prov.id, "sk-slot-b-2222222222", "B");
  const slots = vault.expand({ id: "acc", use: prov.id }, "r");
  assert.equal(slots.length, 2);
  const byKey = new Map(slots.map((s: any) => [s.apiKey, s]));
  const a = byKey.get("sk-slot-a-1111111111");
  const b = byKey.get("sk-slot-b-2222222222");
  assert.ok(a.proxyUrl && b.proxyUrl && a.proxyUrl !== b.proxyUrl, "vault assigns one distinct proxy per slot");

  const ra = await makeProvider(a, a.apiKey).complete({ ...ask });
  assert.equal(ra.text, "one");
  const viaA = a.proxyUrl.includes(String(pa.port)) ? pa : pb;
  const viaB = viaA === pa ? pb : pa;
  assert.equal(viaA.seen.length, 1, "slot A tunnelled through its own proxy");
  assert.equal(viaB.seen.length, 0, "slot A never touched slot B's proxy");
  assert.ok(viaA.seen[0].relayed > 0, "the HTTP request itself flowed through the tunnel");
  assert.equal(viaA.seen[0].auth, `Basic ${Buffer.from(viaA === pa ? "ua:pa" : "ub:pb").toString("base64")}`);

  const rb = await makeProvider(b, b.apiKey).complete({ ...ask });
  assert.equal(rb.text, "two");
  assert.equal(viaB.seen.length, 1, "slot B tunnelled through its own proxy");
  assert.equal(viaA.seen.length, 1);
  assert.ok(viaB.seen[0].relayed > 0);
  assert.equal(model.requests.length, 2);
  for (const r of model.requests) assert.equal(r.headers.host, new URL(model.url).host);
  assert.equal(model.requests[0].headers.authorization, "Bearer sk-slot-a-1111111111");
  assert.equal(model.requests[1].headers.authorization, "Bearer sk-slot-b-2222222222");
  for (const r of model.requests) assert.equal(r.headers["proxy-authorization"], undefined, "proxy credentials never reach the model server");
});

test("A9-1b a slot whose proxy is down fails closed: no direct request to the model", async () => {
  const model = await fakeModel([{ text: "should-not-happen" }]);
  const dead = createNetServer();
  await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
  const deadPort = (dead.address() as any).port;
  await new Promise<void>((r) => dead.close(() => r()));
  const cfg = { id: "x", provider: "openai", baseUrl: model.url, model: "m", proxyUrl: `http://127.0.0.1:${deadPort}` } as any;
  await assert.rejects(makeProvider(cfg, "sk-dead-proxy-1111").complete({ ...ask }), (e: any) => {
    assert.equal(e.status, 503);
    assert.doesNotMatch(String(e.message), /sk-dead/);
    return true;
  });
  assert.equal(model.requests.length, 0, "a dead proxy must not fall back to the real IP");
});

test("A9-1c SOCKS5 (with user/pass) slots are tunnelled too, for openai and anthropic wire formats", async (t) => {
  const model = await fakeModel([{ text: "s1" }, { text: "s2" }]);
  const s5 = await fakeSocks5("su", "sp");
  t.after(() => s5.close());
  const proxyUrl = `socks5://su:sp@127.0.0.1:${s5.port}`;
  const o = await makeProvider({ id: "o", provider: "openai", baseUrl: model.url, model: "m", proxyUrl } as any, "sk-socks-o-1111").complete({ ...ask });
  assert.equal(o.text, "s1");
  const an = await makeProvider({ id: "a", provider: "anthropic", baseUrl: model.url, model: "m", proxyUrl } as any, "sk-socks-a-1111").complete({ ...ask });
  assert.equal(an.text, "s2");
  assert.equal(s5.seen.length, 2);
  assert.ok(s5.relayed.n > 0, "the requests flowed through the SOCKS5 tunnel");
  assert.equal(model.requests.length, 2);
});

test("A9-2 Bot pool: a rejected proxy at beginLogin leaves no half-made account behind", () => {
  const dirs = tempHome(roles as any);
  const store = new BotAccountStore(dirs.home);
  const first = store.beginLogin({ platformId: "grok", proxyUrl: "socks5://u:p@10.0.0.9:1080" }).account;
  assert.throws(() => store.beginLogin({ platformId: "grok", proxyUrl: "socks5://other:pw@10.0.0.9:1080" }), /一号一 IP/);
  assert.deepEqual(store.list().map((a) => a.id), [first.id], "the rejected login must not stay in memory");
  store.completeLogin(first.id); // any later save
  const disk = JSON.parse(readFileSync(store.file, "utf8"));
  assert.deepEqual(disk.accounts.map((a: any) => a.id), [first.id], "nor be persisted by the next save");
  assert.deepEqual(new BotAccountStore(dirs.home).list().map((a) => a.id), [first.id]);
});

test("A9-3 Bot pool one-account-one-IP: the same proxy endpoint under another scheme is the same IP", () => {
  const dirs = tempHome(roles as any);
  const store = new BotAccountStore(dirs.home);
  const a = store.beginLogin({ platformId: "muse" }).account;
  const b = store.beginLogin({ platformId: "muse" }).account;
  store.bindProxy(a.id, "socks5://u:p@10.0.0.7:1080");
  for (const alias of ["socks5h://u:p@10.0.0.7:1080", "http://10.0.0.7:1080", "SOCKS5://U:P@10.0.0.7:1080"]) {
    assert.throws(() => store.bindProxy(b.id, alias), /一号一 IP/, alias);
  }
  assert.equal(store.get(b.id)?.hasProxy, false);
  store.bindProxy(b.id, "socks5://u:p@10.0.0.8:1080");
  assert.equal(store.get(b.id)?.hasProxy, true);
});

test("A9-4 CLI profiles: two provider instances can never share one config dir", (t) => {
  const home = tmp(t, "crane-a9-home-");
  const userHome = tmp(t, "crane-a9-user-");
  const store = new ProviderInstanceStore(home, { userHome });
  const shared = join(userHome, "shared-codex-profile");
  const a = store.create({ id: "codex-a", agent: "codex", profileDir: shared, sharedFromPrimary: false });
  assert.equal(a.profileDir, shared);
  assert.throws(() => store.create({ id: "codex-b", agent: "codex", profileDir: shared, sharedFromPrimary: false }), /profileDir/);
  assert.throws(() => store.create({ id: "codex-c", agent: "codex", profileDir: shared + "/", sharedFromPrimary: false }), /profileDir/);
  if (process.platform === "win32") {
    assert.throws(() => store.create({ id: "codex-w1", agent: "codex", profileDir: shared.toUpperCase(), sharedFromPrimary: false }), /profileDir/);
    assert.throws(() => store.create({ id: "codex-w2", agent: "codex", profileDir: shared.replace(/\\/g, "/"), sharedFromPrimary: false }), /profileDir/);
    assert.throws(() => store.create({ id: "codex-w3", agent: "codex", profileDir: `\\\\?\\${shared}`, sharedFromPrimary: false }), /profileDir/);
  }
  assert.equal(store.get("codex-b"), undefined);
  const c = store.create({ id: "codex-d", agent: "codex", sharedFromPrimary: false });
  assert.notEqual(c.profileDir, shared);
  assert.throws(() => store.update("codex-d", { profileDir: shared }), /profileDir/);
  assert.equal(store.get("codex-d")?.profileDir, c.profileDir, "a rejected update keeps the instance's own dir");
  // Its own dir again is fine (no-op update).
  assert.equal(store.update("codex-a", { profileDir: shared }).profileDir, shared);
  // Two instances provisioned without a profileDir each get their own.
  const e = store.create({ agent: "codex", sharedFromPrimary: false });
  const f = store.create({ agent: "codex", sharedFromPrimary: false });
  assert.notEqual(e.profileDir, f.profileDir);
});

test("A9-5 CLI profiles: a primary Claude settings.json that carries credentials is never shared into an isolated profile", async (t) => {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  const { provisionCliProfile } = await import("../src/profiles.ts");
  const home = tmp(t, "crane-a9-home-");
  const userHome = tmp(t, "crane-a9-user-");
  mkdirSync(join(userHome, ".claude"), { recursive: true });
  const settings = join(userHome, ".claude", "settings.json");
  for (const bad of [
    { env: { ANTHROPIC_API_KEY: "sk-ant-primary-0000000000" } },
    { env: { ANTHROPIC_AUTH_TOKEN: "tok-primary" } },
    { apiKeyHelper: "~/bin/print-key.sh" },
    { env: { CLAUDE_CODE_OAUTH_TOKEN: "oat-primary" } },
  ]) {
    writeFileSync(settings, JSON.stringify({ theme: "dark", ...bad }));
    const id = `cc-${Math.random().toString(36).slice(2, 8)}`;
    const r = provisionCliProfile({ home, agent: "claude-code", instanceId: id, userHome, syncMcp: false });
    assert.equal(existsSync(join(r.profileDir, "settings.json")), false, `${JSON.stringify(bad)} must not reach the isolated profile`);
    const item = r.linked!.items.find((i) => i.name === "settings.json")!;
    assert.equal(item.status, "skipped_credential");
  }
  writeFileSync(settings, JSON.stringify({ theme: "dark", env: { DISABLE_TELEMETRY: "1" } }));
  const ok = provisionCliProfile({ home, agent: "claude-code", instanceId: "cc-clean", userHome, syncMcp: false });
  assert.equal(existsSync(join(ok.profileDir, "settings.json")), true, "credential-free settings are still shared");
});

test("A9-6 proxiedFetch tunnels https through CONNECT proxy and cancels cleanly during TLS handshake", async (t) => {
  const { proxiedFetch } = await import("../src/net/proxied-fetch.ts");
  const held: Socket[] = [];
  const stall = createNetServer((c) => { held.push(c); c.on("error", () => {}); });
  await new Promise<void>((r) => stall.listen(0, "127.0.0.1", r));
  const stallPort = (stall.address() as any).port as number;
  const px = await fakeConnectProxy();
  t.after(async () => {
    for (const s of held) s.destroy();
    await new Promise<void>((r) => stall.close(() => r()));
    await px.close();
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("tls-abort")), 80);
  await assert.rejects(
    proxiedFetch(`https://127.0.0.1:${stallPort}/v1/chat/completions`, { method: "POST", headers: {}, body: "{}", signal: ac.signal }, `http://127.0.0.1:${px.port}`),
    (e: any) => e instanceof Error && e.message === "tls-abort",
  );
  assert.equal(px.seen.length, 1);
  assert.equal(px.seen[0].target, `127.0.0.1:${stallPort}`);
});
