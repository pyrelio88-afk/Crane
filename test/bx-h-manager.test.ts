// 回归测试 BX-H04 / H09：频道管理层（所有渠道共用）——投递失败要反映到频道健康，配对码错误计数并作废。
// 在 291d241 上全部失败，修复后通过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome } from "./helpers.ts";
import { ChannelManager, type ChannelHost } from "../src/channels/manager.ts";
import { PlatformError } from "../src/channels/http.ts";
import type { ChannelAdapter, ChannelHandlers } from "../src/channels/types.ts";
import type { AnyEvent } from "../src/session.ts";

const TOKEN = "fake-token-for-tests-only-0000";
const wait = async (cond: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };
function fakeHost() {
  const subs = new Set<(e: AnyEvent) => void>(); const sent: string[] = [];
  const host: ChannelHost = {
    roleExists: () => true,
    session: () => ({ lastId: 0, subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); } }),
    isRunning: () => false, enqueue: (_r, _s, text) => { sent.push(text); return { started: true }; }, decide: () => true,
  };
  return { host, sent, emit: (e: any) => { for (const f of subs) f(e); } };
}
function adapter(fail: (text: string) => boolean) {
  let h!: ChannelHandlers; const posted: string[] = [];
  const a: ChannelAdapter & { h: () => ChannelHandlers; posted: string[]; attempts: number } = {
    kind: "lark", limits: { maxLen: 4000, minEditMs: 5 }, h: () => h, posted, attempts: 0,
    async connect(x) { h = x; x.onState("connected"); },
    async sendDraft(_c, text) { a.attempts++; if (fail(text)) throw new PlatformError(400, "飞书：Bot is NOT the member of the chat"); posted.push(text); return String(posted.length); },
    async editDraft(_c, _id, text) { if (fail(text)) throw new PlatformError(400, "飞书：Bot is NOT the member of the chat"); },
    async finalize(_c, _id, text) { if (fail(text)) throw new PlatformError(400, "飞书：Bot is NOT the member of the chat"); },
    async askApproval() { return "a"; }, async settleApproval() {}, async close() {},
  };
  return a;
}

test("BX-H04 回复发不出去（平台 400）时不空转重试，频道健康显示错误；下一条发出去后错误清掉", async (t) => {
  const { home } = tempHome([]);
  let failing = true;
  const fh = fakeHost(); const ad = adapter(() => failing);
  const mgr = new ChannelManager(home, fh.host, () => ad);
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "lark", role: "coder", token: TOKEN, mode: "final" });
  await wait(() => !!ad.h());
  mgr.get(c.id)!.allow.push({ userId: "ou_9", at: 0 });
  await mgr.inbound(c.id, { chatId: "oc_1", userId: "ou_9", text: "在吗", dm: true });
  fh.emit({ type: "user", text: "在吗" });
  fh.emit({ type: "assistant", text: "在的，这是回复" });
  fh.emit({ type: "done", text: "在的，这是回复", status: "done" });
  await new Promise((r) => setTimeout(r, 1500)); // 5 次重试（每次约 50ms）早已结束
  const v = mgr.view(mgr.get(c.id)!);
  assert.ok(v.health.state !== "connected" || v.health.error, `回复丢失但健康状态是 ${JSON.stringify(v.health)}`);
  assert.match(String(v.health.error), /回复没发出去/);
  assert.equal(ad.attempts, 1, "平台 400（不在群里等）不会因为重试而变好，不应重试 5 次");
  failing = false;
  fh.emit({ type: "user", text: "再试" });
  fh.emit({ type: "done", text: "这次好了", status: "done" });
  await wait(() => ad.posted.length === 1);
  await wait(() => !mgr.view(mgr.get(c.id)!).health.error);
});

test("BX-H09 配对码错误计数：连续输错 5 次作废，频道健康给出提示；输错不到 5 次时正确的码仍可配对", async (t) => {
  const { home } = tempHome([]);
  const fh = fakeHost(); const ad = adapter(() => false);
  const mgr = new ChannelManager(home, fh.host, () => ad);
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "lark", role: "coder", token: TOKEN });
  await wait(() => !!ad.h());
  const p = mgr.pair(c.id);
  const wrong = (Number(p.code) + 1) % 1_000_000;
  for (let i = 0; i < 300; i++) await mgr.inbound(c.id, { chatId: "oc_x", userId: "ou_attacker", text: String((wrong + i) % 1_000_000).padStart(6, "0") === p.code ? "000000" : String((wrong + i) % 1_000_000).padStart(6, "0"), dm: true });
  await mgr.inbound(c.id, { chatId: "oc_x", userId: "ou_attacker", text: p.code, dm: true });
  assert.equal(mgr.get(c.id)!.allow.length, 0, "300 次错误尝试之后，第 301 次仍可配对成功");
  assert.match(String(mgr.view(mgr.get(c.id)!).health.error), /配对码已作废/);
  assert.equal(mgr.view(mgr.get(c.id)!).pairing, null);
  const p2 = mgr.pair(c.id);
  const bad = p2.code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 4; i++) await mgr.inbound(c.id, { chatId: "oc_y", userId: "ou_owner", text: bad, dm: true });
  await mgr.inbound(c.id, { chatId: "oc_y", userId: "ou_owner", text: p2.code, dm: true });
  assert.deepEqual(mgr.get(c.id)!.allow.map((x) => x.userId), ["ou_owner"]);
});
