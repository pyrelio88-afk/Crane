// 回归测试 BX-H14：频道令牌的脱敏——Slack 应用令牌（xapp-）要被规则识别，频道令牌要登记为「已知密钥」。
// 在 291d241 上全部失败，修复后通过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome } from "./helpers.ts";
import { redactText, knownSecretValues, clearKnownSecrets } from "../src/security/redact.ts";
import { ChannelManager, type ChannelHost } from "../src/channels/manager.ts";

const XAPP = "xapp-1-AFAKE0000-000000-fake-app-token-for-tests";
const LARK = "cli_fakeapp:fakeLarkSecretNotReal0000000000AB:verifytokenfake";

test("BX-H14 redactText 识别 xapp- 应用令牌（与 xoxb- 一样）", () => {
  assert.notEqual(redactText(`我的 Slack 令牌是 xoxb-fake-bot-token-for-tests`), `我的 Slack 令牌是 xoxb-fake-bot-token-for-tests`);
  const s = `我的 Slack 应用令牌是 ${XAPP}`;
  assert.notEqual(redactText(s), s, "xapp- 令牌原样留在会话日志 / 审计里");
});

test("BX-H14b 保存频道后，频道令牌（飞书 appSecret、Slack xapp）登记为已知密钥，重启后已有令牌同样登记", async (t) => {
  const { home } = tempHome([]);
  const host: ChannelHost = { roleExists: () => true, session: () => ({ lastId: 0, subscribe: () => () => {} }), isRunning: () => false, enqueue: () => ({ started: true }), decide: () => true };
  const mgr = new ChannelManager(home, host, () => ({ kind: "lark", limits: { maxLen: 100, minEditMs: 1 }, async connect() {}, async sendDraft() { return ""; }, async editDraft() {}, async finalize() {}, async askApproval() { return ""; }, async settleApproval() {}, async close() {} }));
  t.after(() => mgr.stopAll());
  mgr.create({ kind: "lark", role: "coder", token: LARK, enabled: false });
  mgr.create({ kind: "slack-socket", role: "coder", token: XAPP, enabled: false });
  const known = knownSecretValues();
  const missing = [LARK.split(":")[1], XAPP].filter((v) => !known.some((k) => k.includes(v)));
  assert.deepEqual(missing, [], "频道令牌没有 registerSecret");
  assert.ok(!redactText(`secret=${LARK.split(":")[1]}`).includes(LARK.split(":")[1]));
  assert.ok(!known.includes("cli_fakeapp"), "飞书 appId 不是密钥，不应登记");
  clearKnownSecrets();
  const again = new ChannelManager(home, host, () => ({ kind: "lark", limits: { maxLen: 100, minEditMs: 1 }, async connect() {}, async sendDraft() { return ""; }, async editDraft() {}, async finalize() {}, async askApproval() { return ""; }, async settleApproval() {}, async close() {} }));
  t.after(() => again.stopAll());
  assert.ok(knownSecretValues().includes(XAPP), "重启后已保存的频道令牌也要登记");
});
