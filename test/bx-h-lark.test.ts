// 回归测试 BX-H03b / H05 / H08 / H13：飞书 / Lark 适配器。
// 本地假开放平台（127.0.0.1），不连 open.feishu.cn。在 291d241 上全部失败，修复后通过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LarkAdapter, larkApprovalCard, larkCard } from "../src/channels/lark.ts";
import type { InboundMessage } from "../src/channels/types.ts";

const TOKEN = "cli_fake:fake-secret-not-real:verify-me";
const raw = (req: IncomingMessage) => new Promise<string>((r) => { let s = ""; req.on("data", (c) => s += c); req.on("end", () => r(s)); });

async function fakeLark(opts: { invalidOnce?: boolean } = {}) {
  let auths = 0, invalid = !!opts.invalidOnce, n = 0;
  const calls: { path: string; auth?: string; bytes: number }[] = [];
  const srv = createServer(async (req, res) => {
    const s = await raw(req);
    const send = (d: any) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
    if (req.url === "/open-apis/auth/v3/tenant_access_token/internal") { auths++; return send({ code: 0, tenant_access_token: `t-fake-${auths}`, expire: 7200 }); }
    const bytes = Buffer.byteLength(s);
    calls.push({ path: req.url!, auth: req.headers.authorization, bytes });
    // 真实平台：令牌失效 99991663；卡片请求体 > 30 KB → 230025
    if (req.headers.authorization === "Bearer t-fake-1" && invalid) return send({ code: 99991663, msg: "Invalid access token for authorization" });
    if (bytes > 30 * 1024) return send({ code: 230025, msg: "The length of the message content reaches its limit." });
    return send({ code: 0, data: { message_id: `om_${++n}` } });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { calls, auths: () => auths, setInvalid: (v: boolean) => { invalid = v; }, apiBase: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
const msgEvent = (id: string, text: string, create_time = String(Date.now())) => ({
  schema: "2.0", header: { event_id: id, event_type: "im.message.receive_v1", token: "verify-me", create_time },
  event: { sender: { sender_id: { open_id: "ou_9" }, sender_type: "user" }, message: { chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }) } },
});

test("BX-H05 tenant_access_token 被平台判失效（99991663）后作废缓存、重取令牌并重试一次", async (t) => {
  const lk = await fakeLark({ invalidOnce: true }); t.after(lk.close);
  const a = new LarkAdapter({ token: TOKEN, apiBase: lk.apiBase });
  await a.connect({ onMessage() {}, onAction() {}, onState() {} });
  await a.sendDraft("oc_1", "第一条").catch(() => {});
  await a.sendDraft("oc_1", "第二条").catch(() => {});
  await a.sendDraft("oc_1", "第三条").catch(() => {});
  assert.ok(lk.auths() >= 2, `只取过 ${lk.auths()} 次令牌；3 次调用都带 ${lk.calls.map((c) => c.auth).join(", ")}`);
  assert.equal(await a.sendDraft("oc_1", "第四条"), "om_4", "重取令牌后发送应成功");
  assert.deepEqual(lk.calls.map((c) => c.auth), ["Bearer t-fake-1", "Bearer t-fake-2", "Bearer t-fake-2", "Bearer t-fake-2", "Bearer t-fake-2"]);
});

test("BX-H05b 同时到达的多个调用共用一次令牌请求", async (t) => {
  const lk = await fakeLark(); t.after(lk.close);
  const a = new LarkAdapter({ token: TOKEN, apiBase: lk.apiBase });
  await Promise.all([a.sendDraft("oc_1", "a"), a.sendDraft("oc_1", "b"), a.sendDraft("oc_1", "c")]);
  assert.equal(lk.auths(), 1);
});

test("BX-H08 事件去重覆盖重试窗口、拒绝过期事件，重启后仍认得已处理的事件；校验令牌错误返回 403", async () => {
  const a = new LarkAdapter({ token: TOKEN, apiBase: "http://127.0.0.1:9" });
  const msgs: InboundMessage[] = [];
  (a as any).h = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  a.handleWebhook(msgEvent("ev-first", "把 dist 删了重新构建"));
  for (let i = 0; i < 200; i++) a.handleWebhook(msgEvent(`ev-${i}`, `闲聊 ${i}`));
  a.handleWebhook(msgEvent("ev-first", "把 dist 删了重新构建"));          // 平台重试或第三方重放
  const stale = String(Date.now() - 3 * 86400_000);
  a.handleWebhook(msgEvent("ev-old", "三天前的命令", stale));
  const again = msgs.filter((m) => m.text === "把 dist 删了重新构建").length;
  const problems = [again !== 1 && `同一 event_id 被执行了 ${again} 次`, msgs.some((m) => m.text === "三天前的命令") && "3 天前的事件仍被接受"].filter(Boolean);
  assert.deepEqual(problems, []);
  assert.equal(a.handleWebhook({ ...msgEvent("ev-bad", "x"), header: { ...msgEvent("ev-bad", "x").header, token: "verify-mf" } }).status, 403);
  assert.equal(a.handleWebhook({ ...msgEvent("ev-bad2", "x"), header: { ...msgEvent("ev-bad2", "x").header, token: "short" } }).status, 403);
});

test("BX-H08b 去重记录落盘：重启后同一事件不会再执行", () => {
  const seenFile = join(mkdtempSync(join(tmpdir(), "crane-lark-")), "lark-seen.json");
  const first = new LarkAdapter({ token: TOKEN, apiBase: "http://127.0.0.1:9", seenFile });
  const msgs: InboundMessage[] = [];
  (first as any).h = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  first.handleWebhook(msgEvent("ev-restart", "重启前的命令"));
  assert.ok(existsSync(seenFile));
  const second = new LarkAdapter({ token: TOKEN, apiBase: "http://127.0.0.1:9", seenFile });
  (second as any).h = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  second.handleWebhook(msgEvent("ev-restart", "重启前的命令"));
  assert.equal(msgs.length, 1);
});

test("BX-H03b 飞书卡片 markdown 中和 <at> 标签，伪装链接显示真实域名", () => {
  const card = larkCard('部署完成 <at id=all></at> 详情见 [内网](https://evil.example)', false);
  const md = (card.elements[0] as any).content as string;
  assert.ok(!/<at id=["']?all/.test(md), `卡片内容：${md}`);
  assert.ok(md.includes("evil.example") && /\[内网（evil\.example）\]/.test(md), `链接应显示真实域名：${md}`);
  const approval = JSON.stringify(larkApprovalCard({ requestId: "r1", title: "bash · echo <at id=\"all\"></at>" }));
  assert.ok(!/<at id=/.test(approval), `审批卡片：${approval}`);
});

test("BX-H13 富文本（post）消息解析成文字交给角色", async () => {
  const a = new LarkAdapter({ token: TOKEN, apiBase: "http://127.0.0.1:9" });
  const msgs: InboundMessage[] = [];
  (a as any).h = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  const ev = msgEvent("ev-post", "");
  ev.event.message.message_type = "post";
  ev.event.message.content = JSON.stringify({ title: "", content: [[{ tag: "text", text: "帮我看下这段报错" }], [{ tag: "code_block", language: "", text: "TypeError: x is undefined" }]] });
  const r = a.handleWebhook(ev);
  assert.equal(r.status, 200);
  assert.equal(msgs.length, 1, "富文本消息没有任何去处");
  assert.match(msgs[0].text, /帮我看下这段报错/);
  assert.match(msgs[0].text, /TypeError: x is undefined/);
});

test("BX-H13b 图片等暂不支持的私聊消息：每个会话回一次提示，不静默", async (t) => {
  const lk = await fakeLark(); t.after(lk.close);
  const a = new LarkAdapter({ token: TOKEN, apiBase: lk.apiBase });
  const msgs: InboundMessage[] = [];
  (a as any).h = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  for (const id of ["ev-img-1", "ev-img-2"]) {
    const ev = msgEvent(id, "");
    ev.event.message.message_type = "image";
    ev.event.message.content = JSON.stringify({ image_key: "img_fake" });
    assert.equal(a.handleWebhook(ev).status, 200);
  }
  for (let i = 0; i < 100 && lk.calls.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(msgs.length, 0);
  assert.equal(lk.calls.length, 1, "同一会话只提示一次");
});
