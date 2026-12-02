import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { tempHome } from "./helpers.ts";
import { WebhookAdapter, parseApprovalReply, webhookPayload } from "../src/channels/webhook.ts";
import { ChannelManager, type ChannelHost } from "../src/channels/manager.ts";
import type { AnyEvent } from "../src/session.ts";

const body = (req: IncomingMessage) => new Promise<any>((r) => { let s = ""; req.on("data", (c) => s += c); req.on("end", () => r(s ? JSON.parse(s) : {})); });
async function sink() {
  const got: any[] = [];
  const srv = createServer(async (req, res) => { got.push(await body(req)); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ errcode: 0 })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { got, url: `http://127.0.0.1:${(srv.address() as any).port}/robot/send?key=fake`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
const wait = async (cond: () => boolean, ms = 6000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };

test("payload shapes for Slack, 企业微信, 钉钉 and plain JSON; typed approval answers parse", () => {
  assert.deepEqual(webhookPayload("slack", "c", "hi"), { text: "hi" });
  assert.deepEqual(webhookPayload("wecom", "c", "hi"), { msgtype: "text", text: { content: "hi" } });
  assert.deepEqual(webhookPayload("dingtalk", "c", "hi"), { msgtype: "text", text: { content: "hi" } });
  assert.deepEqual(webhookPayload("json", "c", "hi"), { chatId: "c", text: "hi" });
  assert.deepEqual(parseApprovalReply("批准 A1B2C3"), { choice: "once", ref: "a1b2c3" });
  assert.deepEqual(parseApprovalReply("总是 a1b2c3"), { choice: "always", ref: "a1b2c3" });
  assert.deepEqual(parseApprovalReply("deny a1b2c3"), { choice: "deny", ref: "a1b2c3" });
  assert.equal(parseApprovalReply("批准一下吧"), null);
});

test("final-only reply goes out once; a typed short id answers the right approval", async (t) => {
  const s = await sink(); t.after(s.close);
  const { home } = tempHome([]);
  const subs = new Set<(e: AnyEvent) => void>();
  const decided: any[] = [];
  const host: ChannelHost = {
    roleExists: () => true, isRunning: () => false, enqueue: () => ({ started: true }),
    session: () => ({ lastId: 0, subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); } }),
    decide: (id, a) => { decided.push({ id, ...a }); return true; },
  };
  const emit = (e: any) => { for (const f of subs) f(e); };
  const ad = new WebhookAdapter({ url: s.url, format: "wecom" });
  const mgr = new ChannelManager(home, host, () => ad);
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "webhook", role: "coder", token: s.url, mode: "edit" });
  await wait(() => mgr.view(c).health.state === "connected");
  const hook = mgr.view(c).hook!;
  const key = hook.split("/").pop()!;
  assert.equal((await mgr.webhook(c.id, "nope", {}, {})).status, 404);
  assert.equal((await mgr.webhook(c.id, key, { text: "" }, {})).status, 400);
  mgr.get(c.id)!.allow.push({ userId: "u1", at: 0 });
  assert.equal((await mgr.webhook(c.id, key, { chatId: "room", userId: "u1", text: "跑一下测试" }, {})).status, 200);
  emit({ type: "user", text: "跑一下测试" });
  emit({ type: "delta", text: "正在" });
  emit({ type: "approval", requestId: "abcdef12-3456-7890-aaaa-bbbbbbbbbbbb", call: { id: "1", name: "bash", args: { command: "npm test" } }, risk: "exec", resources: [], suggested: [], reason: "" });
  await wait(() => s.got.length === 1);
  assert.match(s.got[0].text.content, /批准 abcdef/);
  await mgr.webhook(c.id, key, { chatId: "room", userId: "u1", text: "批准 abcdef" }, {});
  assert.deepEqual(decided, [{ id: "abcdef12-3456-7890-aaaa-bbbbbbbbbbbb", allow: true, scope: "once" }]);
  emit({ type: "approval_decision", requestId: "abcdef12-3456-7890-aaaa-bbbbbbbbbbbb", allow: true, scope: "once" });
  emit({ type: "assistant", text: "测试都过了" });
  emit({ type: "done", text: "测试都过了", status: "done" });
  await wait(() => s.got.some((g) => g.text.content === "测试都过了"));
  // no placeholder, no edits: the approval, its outcome, and the one final reply
  // The outcome note and the final reply are independent posts, so only the set is fixed, not their order.
  await wait(() => s.got.length === 3);
  assert.equal(s.got[0].text.content.split("\n")[0], "需要你批准：bash · npm test");
  assert.deepEqual(s.got.slice(1).map((g) => g.text.content).sort(), ["bash · npm test → 已允许一次", "测试都过了"].sort());
});
