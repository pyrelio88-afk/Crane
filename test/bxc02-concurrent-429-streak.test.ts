// BX-C02：同一把 Key 上并发在途的请求一起吃 429，每个失败都把共享 streak +1 → 冷却按并发数指数放大。
import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPool, REST } from "../src/accounts.ts";
import { HealthStore } from "../src/pool-health.ts";
import { mock, failJson, FAKE_A, msg } from "./bxc-common.ts";

test("BX-C02 一次 429 事件（5 个并发请求同时被拒）只应让 Key 休息基础时长", async (t) => {
  // 上游：攒齐 5 个请求后一起回 429（无 Retry-After）
  const pending: Array<() => void> = [];
  const up = await mock(t, (q, res) => { pending.push(() => failJson(429, "rate limited")(q, res, 0)); if (pending.length === 5) for (const f of pending) f(); });
  const health = new HealthStore();
  const cfg = { id: "s1", provider: "openai", baseUrl: up.url, model: "m", apiKey: FAKE_A } as any;
  const pools = Array.from({ length: 5 }, () => new AccountPool([cfg], { health })); // 5 个角色/网关/Bot 共享同一凭据
  const t0 = Date.now();
  await Promise.allSettled(pools.map((p) => p.complete(msg, { model: "m" })));
  assert.equal(up.hits(), 5);
  const rest = pools[0].status()[0].cooldownMs;
  const wait = rest - (Date.now() - t0);
  assert.ok(rest <= REST.rateBaseMs + 1000, `一次限流事件被记成 streak=${pools[0].slots[0].st.streak}，冷却 ${Math.round(rest / 60000)} 分钟（应为 1 分钟），wait=${wait}`);
});
