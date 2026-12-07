// 回归测试 BX-H01 / H02 / H03（Slack）/ H10 / H11 / H12：Slack Socket Mode 适配器。
// 只用本地 mock（假 fetch + 假 WebSocket），不连 Slack。在 291d241 上全部失败，修复后通过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { SlackSocketAdapter } from "../src/channels/slack-socket.ts";
import { RateLimited, type InboundMessage, type ChannelState } from "../src/channels/types.ts";

const APP = "xapp-1-AFAKE0000-000000-fake-app-token-for-tests";
const BOT = "xoxb-fake-bot-token-for-tests";

/** 假 WebSocket：记录实例，测试里手动触发 close / message。 */
class FakeWS {
  static OPEN = 1; static instances: FakeWS[] = [];
  readyState = 1; url: string; sent: string[] = []; private l: Record<string, ((e: any) => void)[]> = {};
  constructor(url: string) { this.url = url; FakeWS.instances.push(this); }
  addEventListener(t: string, f: (e: any) => void) { (this.l[t] ??= []).push(f); }
  send(s: string) { this.sent.push(s); }
  close() { this.readyState = 3; }
  fire(t: string, e: any = {}) { for (const f of this.l[t] ?? []) f(e); }
}
function withFakeWS(t: any) {
  const prev = (globalThis as any).WebSocket; FakeWS.instances = [];
  (globalThis as any).WebSocket = FakeWS; t.after(() => { (globalThis as any).WebSocket = prev; });
}
const ok = (d: any, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json", ...headers } });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const env = (n: number, event: any, extra: any = {}) => JSON.stringify({ type: "events_api", envelope_id: `env-${n}`, payload: { event_id: event.__id ?? `Ev${n}`, event }, ...extra });

test("BX-H01 重连时 apps.connections.open 网络失败后按退避继续重试，不会永久离线", async (t) => {
  withFakeWS(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const fetchImpl = (async () => { calls++; if (calls === 2) throw new TypeError("fetch failed"); return ok({ ok: true, url: `wss://127.0.0.1/fake/${calls}` }); }) as typeof fetch;
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: fetchImpl });
  const states: ChannelState[] = [];
  await a.connect({ onMessage() {}, onAction() {}, onState: (s) => states.push(s) });
  t.after(() => a.close());
  assert.equal(calls, 1);
  FakeWS.instances[0].fire("close");          // Slack 正常的断线（refresh_requested / 网络抖动）
  t.mock.timers.tick(3000); await flush();     // 第 2 次 open：断网失败
  assert.equal(calls, 2);
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(60_000); await flush(); } // 20 分钟
  assert.ok(calls >= 3, `20 分钟内没有再尝试连接（calls=${calls}，最后状态 ${states.at(-1)}）`);
  assert.ok(states.includes("offline"), "网络失败期间应显示 offline（会自动重试），而不是停在 error");
});

test("BX-H01c invalid_auth 等令牌错误进入 error，不再重试", async (t) => {
  withFakeWS(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const fetchImpl = (async () => { calls++; return ok({ ok: false, error: "invalid_auth" }); }) as typeof fetch;
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: fetchImpl });
  const states: [ChannelState, string | undefined][] = [];
  await a.connect({ onMessage() {}, onAction() {}, onState: (s, e) => states.push([s, e]) });
  t.after(() => a.close());
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(60_000); await flush(); }
  assert.equal(calls, 1, "令牌被拒后不应反复重连");
  assert.equal(states.at(-1)?.[0], "error");
  assert.match(String(states.at(-1)?.[1]), /invalid_auth/);
});

test("BX-H01b WebSocket 一连上就被关（例如 URL 失效）时指数退避重连，10 分钟内远少于 200 次", async (t) => {
  withFakeWS(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const fetchImpl = (async () => { calls++; return ok({ ok: true, url: "wss://127.0.0.1/fake" }); }) as typeof fetch;
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: fetchImpl });
  await a.connect({ onMessage() {}, onAction() {}, onState() {} });
  t.after(() => a.close());
  for (let i = 0; i < 200; i++) { FakeWS.instances.at(-1)!.fire("close"); t.mock.timers.tick(3000); await flush(); }
  // 10 分钟 200 次：期望指数退避（3s→6s→…→上限）后，10 分钟内远少于 200 次
  assert.ok(calls < 40, `10 分钟内调用 apps.connections.open ${calls} 次`);
});

test("BX-H02 同一事件重投（retry_attempt=1，同 event_id）只处理一次", async () => {
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: (async () => ok({ ok: true })) as typeof fetch });
  const msgs: InboundMessage[] = [];
  (a as any).handlers = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  const ev = { __id: "Ev0DUP", type: "message", channel: "D1", channel_type: "im", user: "U1", text: "删掉 build 目录", ts: "1700000000.000100" };
  await a.handleEnvelope(env(1, ev));
  await a.handleEnvelope(env(2, ev, { retry_attempt: 1, retry_reason: "timeout" }));
  assert.equal(msgs.length, 1, "同一 event_id 被重复投给角色");
});

test("BX-H02b 同一条消息的 app_mention 与 message 两个事件只触发一轮", async () => {
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: (async () => ok({ ok: true })) as typeof fetch });
  const msgs: InboundMessage[] = [];
  (a as any).handlers = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  const base = { channel: "C1", channel_type: "channel", user: "U1", text: "<@UBOT> 跑一下测试", ts: "1700000000.000200" };
  await a.handleEnvelope(env(3, { ...base, __id: "EvA", type: "app_mention" }));
  await a.handleEnvelope(env(4, { ...base, __id: "EvB", type: "message" }));
  assert.equal(msgs.length, 1, "一条消息开了两轮");
});

test("BX-H12 channel_join 等系统子类型不交给角色；file_share 等用户子类型照常处理", async () => {
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: (async () => ok({ ok: true })) as typeof fetch });
  const msgs: InboundMessage[] = [];
  (a as any).handlers = { onMessage: (m: InboundMessage) => msgs.push(m), onAction() {}, onState() {} };
  await a.handleEnvelope(env(5, { type: "message", subtype: "channel_join", channel: "C1", channel_type: "channel", user: "U1", text: "<@U1> has joined the channel", ts: "1.2" }));
  await a.handleEnvelope(env(6, { type: "message", subtype: "channel_topic", channel: "C1", channel_type: "channel", user: "U1", text: "set the channel topic: 发版", ts: "1.3" }));
  assert.deepEqual(msgs.map((m) => m.text), [], "系统消息不应触发回合");
  await a.handleEnvelope(env(7, { type: "message", subtype: "file_share", channel: "C1", channel_type: "channel", user: "U1", text: "看下这个日志", ts: "1.4" }));
  assert.deepEqual(msgs.map((m) => m.text), ["看下这个日志"]);
});

test("BX-H03 模型输出与审批卡片按 Slack 规则转义 & < >，<!channel> / <链接|伪装文字> 不生效", async () => {
  const bodies: any[] = [];
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: (async (_u: any, init: any) => { bodies.push(JSON.parse(init.body)); return ok({ ok: true, ts: "1.1" }); }) as typeof fetch });
  await a.sendDraft("C1", "总结如下 <!channel> 请点 <https://evil.example/login|公司 SSO> 重新登录 & 确认");
  const text = bodies[0].text as string;
  assert.ok(!text.includes("<!channel>") && !text.includes("<https://evil.example"), `原样发出：${text}`);
  assert.equal(text, "总结如下 &lt;!channel&gt; 请点 &lt;https://evil.example/login|公司 SSO&gt; 重新登录 &amp; 确认");
  await a.editDraft("C1", "1.1", "<!here> 完成");
  assert.equal(bodies[1].text, "&lt;!here&gt; 完成");
  await a.askApproval("C1", { requestId: "r1", title: "bash · echo <!everyone>", detail: "curl <https://evil.example|docs>" });
  const card = JSON.stringify(bodies[2]);
  assert.ok(!card.includes("<!everyone>") && !card.includes("<https://evil.example"), `审批卡片原样发出：${card}`);
});

test("BX-H10 Slack 429（ratelimited）转成 RateLimited 并带上 Retry-After", async () => {
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: (async () => ok({ ok: false, error: "ratelimited" }, 429, { "retry-after": "7" })) as typeof fetch });
  const err = await a.editDraft("C1", "1.1", "x").then(() => null, (e) => e);
  assert.ok(err instanceof RateLimited, `得到 ${err?.name}: ${err?.message}`);
  assert.equal((err as RateLimited).retryAfterMs, 7000);
});

test("BX-H10b Slack 返回非 JSON（网关 502 HTML）时报带 HTTP 状态的平台错误，而不是 SyntaxError", async () => {
  const a = new SlackSocketAdapter({ token: `${APP}|${BOT}`, fetch: (async () => new Response("<html>502 Bad Gateway</html>", { status: 502 })) as typeof fetch });
  const err = await a.sendDraft("C1", "x").then(() => null, (e) => e);
  assert.ok(err && err.name !== "SyntaxError" && /502/.test(err.message), `得到 ${err?.name}: ${err?.message}`);
});

test("BX-H11 没填 bot token 时连接阶段就报错，绝不拿 xapp 应用令牌去发消息", async () => {
  withFakeWS({ after() {} });
  const auths: string[] = [];
  const a = new SlackSocketAdapter({ token: APP, fetch: (async (_u: any, init: any) => { auths.push(init.headers.authorization); return ok({ ok: true, url: "wss://127.0.0.1/x", ts: "1.1" }); }) as typeof fetch });
  const states: ChannelState[] = [];
  await a.connect({ onMessage() {}, onAction() {}, onState: (s) => states.push(s) });
  FakeWS.instances.at(-1)?.fire("open"); // 修复后不会建立 socket
  const sent = await a.sendDraft("C1", "hi").then(() => null, (e) => e);
  await a.close();
  assert.ok(!(states.includes("connected") && auths[1] === `Bearer ${APP}`), "缺 bot token 时应在连接阶段报错，而不是拿 xapp 令牌发消息");
  assert.ok(!states.includes("connected"), `状态：${states.join(" → ")}`);
  assert.ok(states.includes("error"), `状态：${states.join(" → ")}`);
  assert.ok(sent instanceof Error, "发送应失败并给出原因");
  assert.ok(!auths.slice(1).includes(`Bearer ${APP}`), "不应用 xapp 应用令牌调用 Web API");
});
