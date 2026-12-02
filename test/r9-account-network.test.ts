// R17.7 round 9 · a pool account's shared session has ONE network mode (taken from the account, else the
// global default) for every Bot bound to it, and for its sign-in window. A Bot's own mode only applies to
// its own partition. Also: "always allow" page permissions are only written by the desktop token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

test("account partition: network mode comes from the account, shown read-only on bound Bots", async () => {
  const dirs = tempHome([{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }] as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  try {
    const { token } = devices.create("r9");
    const base = `http://127.0.0.1:${port}/api`;
    // Avoid pooled loopback sockets going idle while parallel test workers hold the CPU.
    const h = { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" };
    const call = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: h });
      return { status: res.status, body: await res.json() };
    };
    const a = (await call("/bots", { method: "POST", body: JSON.stringify({ presetId: "dot", name: "A" }) })).body.id;
    const b = (await call("/bots", { method: "POST", body: JSON.stringify({ presetId: "dot", name: "B" }) })).body.id;
    // Bot A prefers direct, Bot B system — on their OWN partitions that is fine.
    await call(`/bots/${a}`, { method: "PATCH", body: JSON.stringify({ networkMode: "direct" }) });
    await call(`/bots/${b}`, { method: "PATCH", body: JSON.stringify({ networkMode: "system" }) });
    // Both bound to one proxy-less pool account.
    const started = await call("/bot-accounts/login", { method: "POST", body: JSON.stringify({ platformId: "dot", botId: a }) });
    const acc = started.body.account.id;
    await call(`/bot-accounts/${acc}/complete`, { method: "POST", body: JSON.stringify({ displayName: "工作号" }) });
    crane.botAccounts.attachBot(acc, b);

    const wsA = (await call(`/bots/${a}/web-session`)).body;
    const wsB = (await call(`/bots/${b}/web-session`)).body;
    assert.equal(wsA.partition, wsB.partition, "both Bots share the account session");
    assert.equal(wsA.network, "system", "account mode = global default (system), not Bot A's direct");
    assert.equal(wsB.network, wsA.network, "the shared session never gets two different modes");
    let viewA = (await call(`/bots/${a}`)).body;
    assert.equal(viewA.webNetworkSource, "account");
    assert.equal(viewA.webNetworkAccountId, acc);
    assert.equal(viewA.webNetworkAccountName, "工作号");

    // Changing the account mode moves every bound Bot and the sign-in window together.
    assert.equal((await call(`/bot-accounts/${acc}/network`, { method: "PUT", body: JSON.stringify({ mode: "tun" }) })).status, 400);
    assert.equal((await call(`/bot-accounts/${acc}/network`, { method: "PUT", body: JSON.stringify({ mode: "direct" }) })).body.networkMode, "direct");
    assert.equal((await call(`/bots/${a}/web-session`)).body.network, "direct");
    assert.equal((await call(`/bots/${b}/web-session`)).body.network, "direct");
    assert.equal((await call(`/bot-accounts/${acc}/login-session`)).body.network, "direct", "sign-in window uses the account mode");
    viewA = (await call(`/bots/${a}`)).body;
    assert.match(viewA.webSessionKey, /:direct$/);

    // A per-Bot PATCH does not flip the shared session.
    await call(`/bots/${b}`, { method: "PATCH", body: JSON.stringify({ networkMode: "system" }) });
    assert.equal((await call(`/bots/${a}/web-session`)).body.network, "direct");
    assert.equal((await call(`/bots/${b}/web-session`)).body.network, "direct");

    // Back to the default: follows the global default.
    await call(`/bot-accounts/${acc}/network`, { method: "PUT", body: JSON.stringify({ mode: null }) });
    await call("/bots/network-default", { method: "PUT", body: JSON.stringify({ mode: "direct" }) });
    assert.equal((await call(`/bot-accounts/${acc}/login-session`)).body.network, "direct");
    await call("/bots/network-default", { method: "PUT", body: JSON.stringify({ mode: "system" }) });
    assert.equal((await call(`/bots/${b}/web-session`)).body.network, "system");

    // An unbound Bot keeps its own mode.
    const c = (await call("/bots", { method: "POST", body: JSON.stringify({ presetId: "dot", name: "C" }) })).body.id;
    await call(`/bots/${c}`, { method: "PATCH", body: JSON.stringify({ networkMode: "direct" }) });
    const viewC = (await call(`/bots/${c}`)).body;
    assert.equal(viewC.webNetworkSource, "bot");
    assert.equal((await call(`/bots/${c}/web-session`)).body.network, "direct");

    // A bound account proxy still wins and stays fail-closed.
    crane.botAccounts.bindProxy(acc, "http://10.9.9.9:8080");
    assert.equal((await call(`/bots/${a}/web-session`)).body.network, "proxy");
    assert.equal((await call(`/bot-accounts/${acc}/login-session`)).body.network, "proxy");

    // Page permissions: a paired (non-desktop) token can never write "always allow".
    assert.equal((await call(`/bots/${c}/web-permissions`, { method: "POST", body: JSON.stringify({ origin: "https://chatgpt.com", permission: "camera" }) })).status, 403);
    assert.deepEqual((await call(`/bots/${c}/web-permissions`)).body.permissions, []);
  } finally {
    const closed = new Promise<void>((done) => server.close(() => done()));
    server.closeAllConnections();
    await closed;
    await crane.close();
    await rm(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
