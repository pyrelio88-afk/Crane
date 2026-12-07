import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { DiscordAdapter, DISCORD_INTENTS, approvalComponents, type GatewaySocket } from "../src/channels/discord.ts";
import { RateLimited, type ChannelState, type InboundMessage, type ActionEvent } from "../src/channels/types.ts";

const TOKEN = "FAKE.discord.token-not-real";
const body = (req: IncomingMessage) => new Promise<any>((r) => { let s = ""; req.on("data", (c) => s += c); req.on("end", () => r(s ? JSON.parse(s) : {})); });

async function fakeRest() {
  const calls: { method: string; path: string; body: any }[] = [];
  const fail: { status: number; body: any }[] = [];
  let n = 500;
  const srv = createServer(async (req, res) => {
    const b = await body(req);
    const send = (s: number, d: any) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
    if (req.headers.authorization !== `Bot ${TOKEN}`) return send(401, { message: "401: Unauthorized" });
    calls.push({ method: req.method!, path: req.url!, body: b });
    const f = fail.shift(); if (f) return send(f.status, f.body);
    if (req.url === "/users/@me") return send(200, { id: "777", username: "crane" });
    if (req.method === "POST" && /\/messages$/.test(req.url!)) return send(200, { id: String(++n) });
    return send(200, {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { calls, fail, apiBase: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
function fakeGateway() {
  const sent: any[] = [];
  let sock!: GatewaySocket;
  const open = () => { sock = { send: (d) => sent.push(JSON.parse(d)), close: () => sock.onclose?.({ code: 1000 }), onmessage: null, onclose: null, onerror: null }; return sock; };
  return { sent, open, push: (p: any) => sock.onmessage!({ data: JSON.stringify(p) }), drop: (code: number) => sock.onclose!({ code }) };
}
const wait = async (cond: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };

test("gateway: hello → identify with message-content intents; DMs and @mentions come in, other chatter does not", async (t) => {
  const rest = await fakeRest(); t.after(rest.close);
  const gw = fakeGateway();
  const a = new DiscordAdapter({ token: TOKEN, apiBase: rest.apiBase, openSocket: gw.open }); t.after(() => a.close());
  const msgs: InboundMessage[] = [], acts: ActionEvent[] = [], states: ChannelState[] = [];
  await a.connect({ onMessage: (m) => msgs.push(m), onAction: (x) => acts.push(x), onState: (s) => states.push(s) });
  gw.push({ op: 10, d: { heartbeat_interval: 60000 } });
  assert.equal(gw.sent[0].op, 2);
  assert.equal(gw.sent[0].d.intents, DISCORD_INTENTS);
  gw.push({ op: 0, s: 1, t: "READY", d: {} });
  assert.equal(states.at(-1), "connected");
  gw.push({ op: 0, s: 2, t: "MESSAGE_CREATE", d: { channel_id: "c1", content: "hi", author: { id: "9", username: "lin" } } });
  gw.push({ op: 0, s: 3, t: "MESSAGE_CREATE", d: { guild_id: "g", channel_id: "c2", content: "chatter", author: { id: "9" } } });
  gw.push({ op: 0, s: 4, t: "MESSAGE_CREATE", d: { guild_id: "g", channel_id: "c2", content: "<@777> 帮我看看", author: { id: "9", username: "lin" } } });
  gw.push({ op: 0, s: 5, t: "MESSAGE_CREATE", d: { channel_id: "c1", content: "bot", author: { id: "8", bot: true } } });
  assert.deepEqual(msgs, [
    { chatId: "c1", userId: "9", userName: "lin", text: "hi", dm: true },
    { chatId: "c2", userId: "9", userName: "lin", text: "帮我看看", dm: false },
  ]);
  gw.push({ op: 0, s: 6, t: "INTERACTION_CREATE", d: { id: "i1", token: "itok", channel_id: "c1", data: { custom_id: "ap:deny:req-9" }, user: { id: "9" } } });
  assert.deepEqual(acts, [{ chatId: "c1", userId: "9", choice: "deny", requestId: "req-9" }]);
  await wait(() => rest.calls.some((c) => c.path === "/interactions/i1/itok/callback" && c.body.type === 6));
});

test("REST: post, patch in place, approval buttons, settled approval drops them; 429 → RateLimited", async (t) => {
  const rest = await fakeRest(); t.after(rest.close);
  const a = new DiscordAdapter({ token: TOKEN, apiBase: rest.apiBase });
  const id = await a.sendDraft("c1", "…");
  await a.editDraft("c1", id, "Hello");
  const ap = await a.askApproval("c1", { requestId: "r1", title: "bash · ls" });
  await a.settleApproval("c1", ap, { requestId: "r1", title: "bash · ls" }, "已拒绝");
  assert.deepEqual(rest.calls.map((c) => `${c.method} ${c.path}`), ["POST /channels/c1/messages", `PATCH /channels/c1/messages/${id}`, "POST /channels/c1/messages", `PATCH /channels/c1/messages/${ap}`]);
  assert.deepEqual(rest.calls[2].body.components, approvalComponents("r1"));
  assert.deepEqual(rest.calls[3].body.components, []);
  assert.deepEqual(rest.calls[0].body.allowed_mentions, { parse: [] }, "a reply can never ping @everyone");
  rest.fail.push({ status: 429, body: { message: "You are being rate limited.", retry_after: 0.75 } });
  await assert.rejects(a.editDraft("c1", id, "x"), (e: unknown) => e instanceof RateLimited && e.retryAfterMs === 750);
});

test("a rejected token (4004) stops with an error; a dropped gateway goes offline and reconnects", async (t) => {
  const rest = await fakeRest(); t.after(rest.close);
  const gw = fakeGateway(); let opens = 0;
  const a = new DiscordAdapter({ token: TOKEN, apiBase: rest.apiBase, openSocket: () => { opens++; return gw.open(); }, retryMs: 10 }); t.after(() => a.close());
  const states: [ChannelState, string?][] = [];
  await a.connect({ onMessage() {}, onAction() {}, onState: (s, e) => states.push([s, e]) });
  gw.drop(1006);
  assert.equal(states.at(-1)![0], "offline");
  await wait(() => opens === 2);
  gw.drop(4004);
  assert.deepEqual(states.at(-1), ["error", "token rejected"]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(opens, 2);
});
