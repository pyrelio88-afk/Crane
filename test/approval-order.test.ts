import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome } from "./helpers.ts";
import { ChannelManager, outgoingOrder, type ChannelHost } from "../src/channels/manager.ts";
import type { ChannelAdapter, ChannelHandlers, ApprovalPrompt } from "../src/channels/types.ts";

// 审批消息乱序（待办第 2 项）：频道和群组讨论里，审批按钮比它前面的文字先到，两条审批互相超车。
// 平台收到的先后由各次请求的耗时决定；这里让发文字慢、第一条审批慢、第二条审批快，复现最坏的情况。
const TOKEN = "fake-token-for-tests-only-0000";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wait = async (cond: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await sleep(5); } };

function slowAdapter() {
  const landed: string[] = [];
  let n = 0, asks = 0, h!: ChannelHandlers;
  const a: ChannelAdapter & { h: () => ChannelHandlers; landed: string[] } = {
    kind: "telegram", limits: { maxLen: 4096, minEditMs: 5 }, landed, h: () => h,
    async connect(x) { h = x; x.onState("connected"); },
    async sendDraft(_c, text) { const id = String(++n); await sleep(40); landed.push(`text:${text.split("\n")[0]}`); return id; },
    async editDraft() {},
    async finalize() {},
    async askApproval(_c, p: ApprovalPrompt) { const id = String(++n); await sleep(asks++ === 0 ? 30 : 1); landed.push(`ask:${p.requestId}`); return id; },
    async settleApproval(_c, _id, p) { landed.push(`settle:${p.requestId}`); },
    async close() {},
  };
  return a;
}
function fakeLog() {
  const subs: ((e: any) => void)[] = [];
  let id = 0;
  return { lastId: 0, subscribe(fn: (e: any) => void) { subs.push(fn); return () => {}; }, push(e: any) { const ev = { id: ++id, ts: 1000, ...e }; for (const f of subs) f(ev); } };
}
const call = (id: string) => ({ id, name: "shell", args: { command: `echo ${id}` } });

test("outgoingOrder: 先按同一来源的序号，序号缺失回退时间戳，时间戳相同按到达先后", () => {
  const items = [
    { stream: "s", seq: 3, ts: 5, n: 0 }, { stream: "s", seq: 1, ts: 9, n: 1 }, { stream: "s", seq: 2, ts: 9, n: 2 },
    { ts: 7, n: 3 }, { ts: 7, n: 4 },
  ];
  const sorted = [...items].sort(outgoingOrder).map((x) => x.n);
  assert.deepEqual(sorted.filter((n) => n < 3), [1, 2, 0], "同一来源按序号，不看时间戳");
  assert.ok(sorted.indexOf(3) < sorted.indexOf(4), "时间戳相同按到达先后，稳定");
  assert.equal(outgoingOrder({ ts: 2, n: 9 }, { ts: 1, n: 0 }) > 0, true, "没有序号按时间戳");
  assert.equal(outgoingOrder({ stream: "a", seq: 1, ts: 5, n: 0 }, { stream: "b", seq: 9, ts: 2, n: 1 }) > 0, true, "不同来源的序号不可比，按时间戳");
});

test("频道：审批按钮排在它前面的文字之后，两条审批按产生顺序到达，结果也按顺序", async (t) => {
  const { home, rolesDir } = tempHome([]);
  void rolesDir;
  const log = fakeLog();
  const ad = slowAdapter();
  const host: ChannelHost = {
    roleExists: () => true, session: () => log, isRunning: () => false,
    enqueue: () => ({ started: true }), decide: () => true,
  };
  const mgr = new ChannelManager(home, host, () => ad);
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "telegram", role: "coder", token: TOKEN });
  await wait(() => !!(ad as any).h);
  mgr.get(c.id)!.allow.push({ userId: "9", at: 0 });
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "改一下", dm: true });
  log.push({ type: "user", text: "改一下" });
  log.push({ type: "assistant", text: "我先跑两条命令。" });
  log.push({ type: "approval", requestId: "A", call: call("A"), risk: "medium", resources: [], suggested: [], reason: "" });
  log.push({ type: "approval", requestId: "B", call: call("B"), risk: "medium", resources: [], suggested: [], reason: "" });
  log.push({ type: "approval_decision", requestId: "B", allow: true, scope: "once" });
  log.push({ type: "approval_decision", requestId: "A", allow: true, scope: "once" });
  await wait(() => ad.landed.filter((x) => x.startsWith("settle:")).length === 2);
  const order = ad.landed.filter((x) => !x.startsWith("settle:"));
  assert.equal(order[0].startsWith("text:"), true, `文字在审批之前：${order.join(" | ")}`);
  assert.deepEqual(order.filter((x) => x.startsWith("ask:")), ["ask:A", "ask:B"], "审批按产生顺序");
  assert.deepEqual(ad.landed.filter((x) => x.startsWith("settle:")), ["settle:B", "settle:A"], "结果按决定的先后");
});

test("群组讨论：成员的审批按钮排在它的发言之后，两条审批按产生顺序，下一位成员的发言不抢在前一位的审批前面", async (t) => {
  const { home } = tempHome([]);
  const subs: ((u: any) => void)[] = [];
  const emit = (u: any) => { for (const f of subs) f(u); };
  const ad = slowAdapter();
  const host: ChannelHost = {
    roleExists: () => true, session: () => fakeLog(), isRunning: () => false, enqueue: () => ({ started: true }), decide: () => true,
    rooms: { exists: () => true, subscribe: (_id, fn) => { subs.push(fn); return () => {}; }, post: () => ({}), isRunning: () => false, roleName: (id) => ({ coder: "码匠", writer: "文书" } as any)[id] ?? id },
  };
  const mgr = new ChannelManager(home, host, () => ad);
  t.after(() => mgr.stopAll());
  const c = mgr.create({ kind: "telegram", role: "room:r1", token: TOKEN });
  await wait(() => !!(ad as any).h);
  mgr.get(c.id)!.allow.push({ userId: "9", at: 0 });
  await mgr.inbound(c.id, { chatId: "42", userId: "9", text: "@码匠 改一下", dm: false });
  const ev = (seq: number, e: any) => ({ type: "member", role: "coder", sessionId: "s1", event: { id: seq, ts: 1000, ...e } });
  emit({ type: "speaking", role: "coder", to: ["user"] });
  emit(ev(1, { type: "assistant", text: "我先跑两条命令。" }));
  emit(ev(2, { type: "approval", requestId: "A", call: call("A"), risk: "medium", resources: [], suggested: [], reason: "" }));
  emit(ev(3, { type: "approval", requestId: "B", call: call("B"), risk: "medium", resources: [], suggested: [], reason: "" }));
  emit({ type: "speaking", role: "writer", to: ["coder"] });
  await wait(() => ad.landed.length >= 4);
  await sleep(120);
  const order = ad.landed;
  assert.equal(order[0].startsWith("text:【码匠"), true, `码匠的发言在最前：${order.join(" | ")}`);
  assert.deepEqual(order.filter((x) => x.startsWith("ask:")), ["ask:A", "ask:B"], "审批按产生顺序");
  assert.ok(order.indexOf("ask:B") < order.findIndex((x) => x.startsWith("text:【文书")), `文书的发言在码匠的审批之后：${order.join(" | ")}`);
});
