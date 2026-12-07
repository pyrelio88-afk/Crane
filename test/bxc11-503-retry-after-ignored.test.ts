// BX-C11：5xx（503/529 过载）带 Retry-After 时，冷却仍按 1 分钟起翻倍，忽略上游明确要求的等待时长（只有 429 才读 Retry-After）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPool } from "../src/accounts.ts";
import { HealthStore } from "../src/pool-health.ts";
import { mock, FAKE_A, msg } from "./bxc-common.ts";

test("BX-C11 503 + Retry-After: 600 应至少休息 10 分钟", async (t) => {
  const up = await mock(t, (_q, res) => { res.writeHead(503, { "content-type": "application/json", "retry-after": "600" }); res.end(JSON.stringify({ error: { message: "overloaded, retry later" } })); });
  const pool = new AccountPool([{ id: "s1", provider: "openai", baseUrl: up.url, model: "m", apiKey: FAKE_A }] as any, { health: new HealthStore() });
  await pool.complete(msg, { model: "m" }).catch(() => {});
  const ms = pool.status()[0].cooldownMs;
  assert.ok(ms >= 590_000, `只休息了 ${Math.round(ms / 1000)}s，上游要求 600s`);
});
