// LV-C09 / LV-R08（live-code、live-rooms 12-04，同源）：智谱业务错误码分类错。
// 官方错误码表 https://docs.bigmodel.cn/cn/api/api-code （2026-12-06 核对）：1308/1310/1316–1321 带「将在 YYYY-MM-DD HH:MM:SS 重置」，
// 时间无时区、为北京时间；1309 套餐到期；1311 套餐未开放该模型；1313 公平使用限流；均为 HTTP 429。
// 原实现：重置时间要求时区 → 只休 1 分钟；1309 不停用；1311 当限流；报错为原始 JSON + 英文前缀。本机合成上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import "./helpers.ts";
import { AccountPool, classify } from "../src/accounts.ts";
import { HttpError } from "../src/types.ts";
import { extractRetryAfterMs, upstreamBodyError, vendorStatus } from "../src/vendor-error.ts";

process.env.LV_R08_KEY = "sk-lv-r08-synthetic";
const pad = (n: number) => String(n).padStart(2, "0");
/** A Beijing wall-clock time `ms` from now, written the way Zhipu does (no zone). */
const bj = (ms: number, now = Date.now()) => { const d = new Date(now + ms + 8 * 3600e3); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const H = 3600e3, D = 86400e3;
const near = (actual: number | undefined, expected: number, slack = 5_000) => assert.ok(actual !== undefined && Math.abs(actual - expected) <= slack, `expected ≈${expected}ms, got ${actual}`);

test("LV-R08 官方表里的 1308–1321 都有 HTTP 语义", () => {
  for (const code of [1308, 1310, 1313, 1316, 1317, 1318, 1319, 1320, 1321]) assert.equal(vendorStatus(code), 429, String(code));
  assert.equal(vendorStatus(1309), 403, "plan expired: the key is unusable until renewed");
  assert.equal(vendorStatus(1311), 404, "the plan does not serve this model");
});

test("LV-R08 无时区的「将在 … 重置」按北京时间（Asia/Shanghai）解析", () => {
  const now = Date.UTC(2026, 11, 6, 0, 30, 0); // 08:30 北京时间
  near(extractRetryAfterMs({ text: "您的限额将在 2026-12-06 11:30:00 重置", now }), 3 * H, 0);
  near(extractRetryAfterMs({ text: "已达到 5 小时的使用上限。您的限额将在 2026-12-07 03:00:00 重置。", now }), 18.5 * H, 0);
  // 带时区的仍按其时区
  near(extractRetryAfterMs({ text: "将在 2026-12-06 01:30:00 UTC 重置", now }), 1 * H, 0);
});

const body = (code: string, message: string) => `openai 429: ${JSON.stringify({ error: { code, message } })}`;

test("LV-R08 classify：1308 / 1310 休息到重置时间，报错为中文、不是原始 JSON", () => {
  const c8 = classify(new HttpError(429, body("1308", `已达到 5 小时的使用上限。您的限额将在 ${bj(3 * H)} 重置。`))) as any;
  assert.equal(c8.kind, "rate_limit");
  near(c8.resetAtMs - Date.now(), 3 * H);
  assert.doesNotMatch(c8.message, /^openai 429|\{"error"/, c8.message);
  assert.match(c8.message, /1308/);
  assert.match(c8.message, /重置/);
  const c10 = classify(new HttpError(429, body("1310", `您已达到每周/每月使用上限，您的限额将在 ${bj(2 * D)} 重置`))) as any;
  assert.equal(c10.kind, "rate_limit");
  near(c10.resetAtMs - Date.now(), 2 * D);
  for (const code of ["1316", "1317", "1318", "1319", "1320", "1321"]) {
    const c = classify(new HttpError(429, body(code, `已达到 5 小时使用上限。主账号余额不足，无法使用超额按量付费。您的限额将在 ${bj(H)} 重置。`))) as any;
    assert.equal(c.kind, "rate_limit", code);
    near(c.resetAtMs - Date.now(), H);
  }
});

test("LV-R08 classify：1309 停用 Key、1311 走模型不支持、1313 限流", () => {
  assert.equal(classify(new HttpError(429, body("1309", "您的 GLM Coding Plan 套餐已到期，暂无法使用，前往官方续订后即可恢复 https://bigmodel.cn/claude-code"))).kind, "auth");
  assert.equal(classify(new HttpError(429, body("1311", "当前订阅套餐暂未开放glm-4.6权限"))).kind, "model_not_found");
  assert.equal(classify(new HttpError(429, body("1313", "您的账户当前使用模式不符合公平使用策略，请求频率已受到限制。"))).kind, "rate_limit");
  // HTTP 200 + 智谱信封也一样
  const e = upstreamBodyError("openai", "openai", { code: 1308, msg: `已达到 5 小时的使用上限。您的限额将在 ${bj(2 * H)} 重置。`, success: false })!;
  assert.equal(e.status, 429);
  const c = classify(e) as any;
  assert.equal(c.kind, "rate_limit");
  near(c.resetAtMs - Date.now(), 2 * H);
});

async function zhipu(t: TestContext, code: string, message: string) {
  const s = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(429, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code, message } })); }); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections(); s.close(); });
  const pool = new AccountPool([{ id: "z", provider: "openai", poolProvider: "zhipu", baseUrl: `http://127.0.0.1:${(s.address() as any).port}/v1`, model: "glm-4.6", apiKeyEnv: "LV_R08_KEY" }] as any);
  const err: any = await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] } as any, { execution: { kind: "pool", providerId: "zhipu", model: "glm-4.6" } }).then(() => undefined, (x) => x);
  return { pool, err, st: pool.slots[0].st };
}

test("LV-C09 号池：1308 让这把 Key 休息到北京时间的重置时刻（不是 60 秒、也不被 1 小时上限截断），报错中文", async (t) => {
  const { err, st } = await zhipu(t, "1308", `已达到 5 小时的使用上限。您的限额将在 ${bj(3 * H)} 重置。`);
  assert.ok(err);
  near(st.cooldownUntil - Date.now(), 3 * H);
  assert.equal(st.restKind, "rate_limit");
  assert.match(String(err.message), /1308/);
  assert.doesNotMatch(String(err.message), /^openai 429|\{"error"/, err.message);
  assert.match(String(err.message), /[\u4e00-\u9fff]/);
});

test("LV-C09 号池：1310 休息到两天后的重置时刻", async (t) => {
  const { st } = await zhipu(t, "1310", `您已达到每周/每月使用上限，您的限额将在 ${bj(2 * D)} 重置`);
  near(st.cooldownUntil - Date.now(), 2 * D);
});

test("LV-C09 号池：1309 套餐到期 → Key 停用；1311 → 标记该模型不支持", async (t) => {
  const a = await zhipu(t, "1309", "您的 GLM Coding Plan 套餐已到期，暂无法使用，前往官方续订后即可恢复 https://bigmodel.cn/claude-code");
  assert.ok(a.st.disabled, "expired plan disables the key");
  assert.match(String(a.err.message), /套餐已到期/);
  const b = await zhipu(t, "1311", "当前订阅套餐暂未开放glm-4.6权限");
  assert.ok(b.st.unsupported["glm-4.6"] > Date.now(), JSON.stringify(b.st));
  assert.ok(!(b.st.cooldownUntil > Date.now()), "not a rate-limit rest");
});
