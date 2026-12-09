import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { toDesktopWebProxy } from "../src/net/desktop-web-proxy.ts";
import { tempHome } from "./helpers.ts";

// The desktop shell gives a Bot's dedicated proxy to the system WebView itself (no local relay), so Core hands
// the upstream proxy — credentials included — to the desktop device only. Synthetic proxies and passwords only.

/** Raw node:http request like the Rust shell's own client (Node's fetch adds sec-fetch-* headers). */
function raw(port: number, path: string, token: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

test("desktop proxy: the WebView form of a stored proxy URL", () => {
  assert.deepEqual(toDesktopWebProxy("http://u%40x:p%3Aw@10.0.0.2:3128"), { scheme: "http", host: "10.0.0.2", port: 3128, username: "u@x", password: "p:w" });
  assert.deepEqual(toDesktopWebProxy("socks5h://proxy.example:1080"), { scheme: "socks5", host: "proxy.example", port: 1080 });
  assert.deepEqual(toDesktopWebProxy("https://[2001:db8::1]:8443"), { scheme: "https", host: "2001:db8::1", port: 8443 });
  assert.equal(toDesktopWebProxy("http://h.example").port, 8080);
  assert.throws(() => toDesktopWebProxy("ftp://h.example:21"), /Unsupported/);
  assert.throws(() => toDesktopWebProxy("not a url"), /Invalid/);
});

test("desktop proxy: only the desktop shell reads a Bot's or an account's upstream proxy", async () => {
  const dirs = tempHome([{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }] as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  try {
    const { token } = devices.create("phone");
    const desk = devices.replaceDesktop();
    const base = `http://127.0.0.1:${port}/api`;
    const call = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
      return { status: res.status, body: await res.json() };
    };
    const bot = (await call("/bots", { method: "POST", body: JSON.stringify({ name: "P", url: "https://chat.example", transport: "webview", proxyUrl: "http://alice:s3cret-synthetic@10.9.8.7:3128" }) })).body;
    const plain = (await call("/bots", { method: "POST", body: JSON.stringify({ name: "Q", url: "https://chat.example", transport: "webview" }) })).body;
    const ws = await call(`/bots/${bot.id}/web-session`);
    assert.equal(ws.body.network, "proxy");
    assert.equal(ws.body.proxyPath, `/api/bots/${bot.id}/desktop-proxy`);
    assert.doesNotMatch(JSON.stringify(ws.body), /s3cret-synthetic/, "the web session never carries the password");

    const got = await raw(port, `/api/bots/${bot.id}/desktop-proxy`, desk.token);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body.proxy, { scheme: "http", host: "10.9.8.7", port: 3128, username: "alice", password: "s3cret-synthetic" });

    // Anyone else — a paired device, a page (Origin / Fetch metadata), a forwarded request — is refused.
    assert.equal((await raw(port, `/api/bots/${bot.id}/desktop-proxy`, token)).status, 403);
    assert.equal((await raw(port, `/api/bots/${bot.id}/desktop-proxy`, desk.token, { origin: `http://127.0.0.1:${port}` })).status, 403);
    assert.equal((await raw(port, `/api/bots/${bot.id}/desktop-proxy`, desk.token, { "sec-fetch-site": "same-origin" })).status, 403);
    assert.equal((await raw(port, `/api/bots/${bot.id}/desktop-proxy`, desk.token, { "x-forwarded-for": "10.0.0.5" })).status, 403);
    const viaFetch = await fetch(`${base}/bots/${bot.id}/desktop-proxy`, { method: "POST", headers: { authorization: `Bearer ${desk.token}` } });
    assert.equal(viaFetch.status, 403, "a fetch() (browser-style metadata) never gets it");
    assert.doesNotMatch(await viaFetch.text(), /s3cret-synthetic/);

    assert.equal((await raw(port, `/api/bots/${plain.id}/desktop-proxy`, desk.token)).status, 400, "no dedicated proxy");

    const started = await call("/bot-accounts/login", { method: "POST", body: JSON.stringify({ platformId: "grok", proxyUrl: "socks5://bob:pw-synthetic@10.1.1.1:1080" }) });
    const aid = started.body.account.id;
    const session = await call(`/bot-accounts/${aid}/login-session`);
    assert.equal(session.body.network, "proxy");
    assert.equal(session.body.proxyPath, `/api/bot-accounts/${encodeURIComponent(aid)}/desktop-proxy`);
    const acc = await raw(port, `/api/bot-accounts/${encodeURIComponent(aid)}/desktop-proxy`, desk.token);
    assert.deepEqual(acc.body.proxy, { scheme: "socks5", host: "10.1.1.1", port: 1080, username: "bob", password: "pw-synthetic" });
    assert.equal((await raw(port, `/api/bot-accounts/${encodeURIComponent(aid)}/desktop-proxy`, token)).status, 403);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
