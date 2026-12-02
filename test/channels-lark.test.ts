import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { LarkAdapter, larkCard, parseLarkToken } from "../src/channels/lark.ts";
import { RateLimited, type InboundMessage, type ActionEvent, type ChannelState } from "../src/channels/types.ts";
import { DraftStreamer } from "../src/channels/stream.ts";

const TOKEN = "cli_fake:fake-secret-not-real:verify-me";
const body = (req: IncomingMessage) => new Promise<any>((r) => { let s = ""; req.on("data", (c) => s += c); req.on("end", () => r(s ? JSON.parse(s) : {})); });

async function fakeLark() {
  const calls: { method: string; path: string; body: any; auth?: string }[] = [];
  const fail: any[] = [];
  let n = 0, auths = 0;
  const srv = createServer(async (req, res) => {
    const b = await body(req);
    const send = (d: any, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
    if (req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
      auths++;
      return b.app_id === "cli_fake" && b.app_secret === "fake-secret-not-real" ? send({ code: 0, tenant_access_token: "t-123", expire: 7200 }) : send({ code: 10014, msg: "app secret invalid" });
    }
    calls.push({ method: req.method!, path: req.url!, body: b, auth: req.headers.authorization });
    const f = fail.shift(); if (f) return send(f);
    if (req.method === "POST") return send({ code: 0, data: { message_id: `om_${++n}` } });
    return send({ code: 0, data: {} });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { calls, fail, auths: () => auths, apiBase: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
const msgEvent = (id: string, text: string, chat_type = "p2p") => ({
  schema: "2.0", header: { event_id: id, event_type: "im.message.receive_v1", token: "verify-me" },
  event: { sender: { sender_id: { open_id: "ou_9" }, sender_type: "user" }, message: { chat_id: "oc_1", chat_type, message_type: "text", content: JSON.stringify({ text }) } },
});

test("token parts and card shape: streaming note only while writing", () => {
  assert.deepEqual(parseLarkToken(TOKEN), { appId: "cli_fake", appSecret: "fake-secret-not-real", verify: "verify-me" });
  assert.equal(larkCard("hi", true).elements.length, 2);
  assert.equal(larkCard("hi", false).elements.length, 1);
  assert.equal(larkCard("hi", false).config.update_multi, true);
});

test("events: verification, token check, dedupe, @ placeholders stripped, card buttons, encrypted refused", async (t) => {
  const lk = await fakeLark(); t.after(lk.close);
  const a = new LarkAdapter({ token: TOKEN, apiBase: lk.apiBase });
  const msgs: InboundMessage[] = [], acts: ActionEvent[] = [], states: ChannelState[] = [];
  await a.connect({ onMessage: (m) => msgs.push(m), onAction: (x) => acts.push(x), onState: (s) => states.push(s) });
  assert.equal(states.at(-1), "connected");
  assert.deepEqual(a.handleWebhook({ type: "url_verification", challenge: "abc", token: "verify-me" }), { status: 200, body: { challenge: "abc" } });
  assert.equal(a.handleWebhook({ type: "url_verification", challenge: "abc", token: "nope" }).status, 403);
  a.handleWebhook(msgEvent("e1", "@_user_1 帮我查一下", "group"));
  a.handleWebhook(msgEvent("e1", "@_user_1 帮我查一下", "group"));
  assert.deepEqual(msgs, [{ chatId: "oc_1", userId: "ou_9", text: "帮我查一下", dm: false }]);
  a.handleWebhook({ header: { event_id: "e2", event_type: "card.action.trigger", token: "verify-me" }, event: { operator: { open_id: "ou_9" }, action: { value: { ap: "once", rid: "req-3" } }, context: { open_chat_id: "oc_1" } } });
  assert.deepEqual(acts, [{ chatId: "oc_1", userId: "ou_9", choice: "once", requestId: "req-3" }]);
  assert.equal(a.handleWebhook({ encrypt: "xxx" }).status, 400);
});

test("streams by patching one card, finalize drops the note; tenant token cached; rate limit code → RateLimited", async (t) => {
  const lk = await fakeLark(); t.after(lk.close);
  const a = new LarkAdapter({ token: TOKEN, apiBase: lk.apiBase });
  const s = new DraftStreamer({ send: (x, f) => a.sendDraft("oc_1", x, f), edit: (id, x) => a.editDraft("oc_1", id, x), finalize: (id, x) => a.finalize("oc_1", id, x) }, { maxLen: 8000, minEditMs: 10 });
  await s.start(); s.update("第一段"); await new Promise((r) => setTimeout(r, 40)); await s.finish("第一段，第二段");
  assert.equal(lk.auths(), 1, "tenant token fetched once");
  assert.ok(lk.calls.every((c) => c.auth === "Bearer t-123"));
  const last = JSON.parse(lk.calls.at(-1)!.body.content);
  assert.equal(lk.calls.at(-1)!.method, "PATCH");
  assert.equal(last.elements.length, 1);
  assert.equal(last.elements[0].content, "第一段，第二段");
  assert.equal(lk.calls[0].body.msg_type, "interactive");
  lk.fail.push({ code: 99991400, msg: "too many" });
  await assert.rejects(a.editDraft("oc_1", "om_1", "x"), (e: unknown) => e instanceof RateLimited);
  const bad = new LarkAdapter({ token: "cli_fake:wrong:verify-me", apiBase: lk.apiBase });
  const st: [ChannelState, string?][] = [];
  await bad.connect({ onMessage() {}, onAction() {}, onState: (x, e) => st.push([x, e]) });
  assert.equal(st.at(-1)![0], "error");
  assert.ok(!String(st.at(-1)![1]).includes("wrong"));
});

test("server hook: only the channel's secret path reaches the adapter", async (t) => {
  const lk = await fakeLark(); t.after(lk.close);
  const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat", accounts: [] }]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  t.after(() => new Promise((r) => server.close(r)));
  const tok = devices.create("test").token;
  const call = (path: string, init: any = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" } });
  const c = await (await call("/channels", { method: "POST", body: JSON.stringify({ kind: "lark", role: "coder", token: TOKEN, options: { apiBase: lk.apiBase } }) })).json();
  assert.match(c.hook, new RegExp(`^/api/hooks/channels/${c.id}/[\\w-]{20,}$`));
  const post = (path: string, b: any) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  for (let i = 0; i < 50 && (await (await call("/channels")).json())[0].health.state !== "connected"; i++) await new Promise((r) => setTimeout(r, 20));
  const ok = await post(c.hook, { type: "url_verification", challenge: "xyz", token: "verify-me" });
  assert.deepEqual(await ok.json(), { challenge: "xyz" });
  assert.equal((await post(`/api/hooks/channels/${c.id}/wrong-key-aaaaaaaaaaaaaaaaaaa`, { type: "url_verification", challenge: "x", token: "verify-me" })).status, 404);
});
