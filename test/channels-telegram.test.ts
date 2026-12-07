import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { TelegramAdapter, parseCallback, approvalKeyboard } from "../src/channels/telegram.ts";
import { RateLimited, type ChannelState, type InboundMessage, type ActionEvent } from "../src/channels/types.ts";

const TOKEN = "123456:FAKE-test-token-not-real-aaaaaaaaaa";
const body = (req: IncomingMessage) => new Promise<any>((r) => { let s = ""; req.on("data", (c) => s += c); req.on("end", () => r(s ? JSON.parse(s) : {})); });

/** A fake Bot API: queued updates, recorded calls, scriptable failures. No network. */
async function fakeTelegram() {
  const calls: { method: string; body: any }[] = [];
  const updates: any[] = [];
  const fail: Record<string, { status: number; body: any }[]> = {};
  let n = 100;
  const srv = createServer(async (req, res) => {
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? "");
    const b = await body(req);
    const send = (status: number, data: any) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
    if (!m || m[1] !== TOKEN) return send(401, { ok: false, description: "Unauthorized" });
    const method = m[2];
    calls.push({ method, body: b });
    const f = fail[method]?.shift();
    if (f) return send(f.status, f.body);
    if (method === "getMe") return send(200, { ok: true, result: { id: 1, is_bot: true, username: "crane_test_bot" } });
    if (method === "getUpdates") {
      const out = updates.filter((u) => u.update_id >= (b.offset ?? 0));
      if (!out.length) { await new Promise((r) => setTimeout(r, 30)); return send(200, { ok: true, result: [] }); }
      return send(200, { ok: true, result: out });
    }
    if (method === "sendMessage") return send(200, { ok: true, result: { message_id: ++n, chat: { id: b.chat_id }, text: b.text } });
    return send(200, { ok: true, result: true });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  return { calls, updates, fail, apiBase: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
const wait = async (cond: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };

test("callback data round-trips and rejects anything else", () => {
  const kb = approvalKeyboard("req-1");
  assert.deepEqual(kb.inline_keyboard[0].map((b) => parseCallback(b.callback_data)?.choice), ["once", "always", "deny"]);
  assert.equal(parseCallback("ap:sudo:x"), null);
  assert.equal(parseCallback(42), null);
});

test("receives messages and button presses by long polling, skips bots, advances the offset", async (t) => {
  const tg = await fakeTelegram(); t.after(tg.close);
  const a = new TelegramAdapter({ token: TOKEN, apiBase: tg.apiBase, pollTimeoutSec: 0 }); t.after(() => a.close());
  const msgs: InboundMessage[] = [], acts: ActionEvent[] = [], states: ChannelState[] = [];
  tg.updates.push(
    { update_id: 7, message: { text: "你好", chat: { id: 42, type: "private" }, from: { id: 9, username: "lin" } } },
    { update_id: 8, message: { text: "spam", chat: { id: 42, type: "private" }, from: { id: 5, is_bot: true } } },
    { update_id: 9, callback_query: { id: "cq1", data: "ap:always:req-1", from: { id: 9 }, message: { chat: { id: 42 } } } },
  );
  await a.connect({ onMessage: (m) => msgs.push(m), onAction: (x) => acts.push(x), onState: (s) => states.push(s) });
  await wait(() => acts.length > 0);
  assert.deepEqual(msgs, [{ chatId: "42", userId: "9", userName: "lin", text: "你好", dm: true }]);
  assert.deepEqual(acts, [{ chatId: "42", userId: "9", requestId: "req-1", choice: "always" }]);
  assert.equal(states[0], "connecting"); assert.ok(states.includes("connected"));
  await wait(() => tg.calls.some((c) => c.method === "getUpdates" && c.body.offset === 10));
  assert.ok(tg.calls.some((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cq1"));
});

test("send, edit in place, approval keyboard, settled approval; 'not modified' is not an error", async (t) => {
  const tg = await fakeTelegram(); t.after(tg.close);
  const a = new TelegramAdapter({ token: TOKEN, apiBase: tg.apiBase });
  const id = await a.sendDraft("42", "…");
  await a.editDraft("42", id, "Hello");
  tg.fail.editMessageText = [{ status: 400, body: { ok: false, description: "Bad Request: message is not modified" } }];
  await a.finalize("42", id, "Hello");
  const ap = await a.askApproval("42", { requestId: "r1", title: "运行 bash", detail: "rm -rf build" });
  await a.settleApproval("42", ap, { requestId: "r1", title: "运行 bash" }, "已允许一次");
  const edits = tg.calls.filter((c) => c.method === "editMessageText");
  assert.equal(edits[0].body.message_id, Number(id));
  assert.equal(edits[0].body.text, "Hello");
  const ask = tg.calls.filter((c) => c.method === "sendMessage")[1].body;
  assert.equal(ask.reply_markup.inline_keyboard[0].length, 3);
  assert.match(edits.at(-1)!.body.text, /已允许一次/);
  assert.deepEqual(edits.at(-1)!.body.reply_markup, { inline_keyboard: [] });
  assert.ok(!("parse_mode" in ask), "plain text, no markup parsing");
});

test("429 becomes RateLimited with retry_after; errors never carry the token", async (t) => {
  const tg = await fakeTelegram(); t.after(tg.close);
  const a = new TelegramAdapter({ token: TOKEN, apiBase: tg.apiBase });
  tg.fail.editMessageText = [{ status: 429, body: { ok: false, description: "Too Many Requests", parameters: { retry_after: 3 } } }];
  await assert.rejects(a.editDraft("42", "1", "x"), (e: unknown) => e instanceof RateLimited && e.retryAfterMs === 3000);
  const bad = new TelegramAdapter({ token: "999:WRONG-token-xxxxxxxxxxxxxxxxxxxx", apiBase: tg.apiBase });
  await assert.rejects(bad.sendDraft("42", "x"), (e: Error) => !e.message.includes("WRONG-token"));
});

test("no network: state goes offline instead of throwing, and close stops the loop", async () => {
  const a = new TelegramAdapter({ token: TOKEN, apiBase: "http://127.0.0.1:9", retryMs: 20 });
  const states: [ChannelState, string?][] = [];
  await a.connect({ onMessage() {}, onAction() {}, onState: (s, e) => states.push([s, e]) });
  await wait(() => states.filter(([s]) => s === "offline").length >= 2);
  assert.ok(states.every(([, e]) => !e || !e.includes(TOKEN)));
  await a.close();
});
