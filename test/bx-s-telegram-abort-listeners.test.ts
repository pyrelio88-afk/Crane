// BX-S: Telegram 长轮询失败退避时，每次都往同一个 AbortSignal 上加一个 abort 监听且从不移除（once 只在真正 abort 时生效）。
// 断网数小时 → 监听器线性累积（默认 2s 起、60s 封顶 ≈ 每小时 60 个），并触发 MaxListenersExceededWarning。连本机关闭端口，不调用真实上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { TelegramAdapter } from "../src/channels/telegram.ts";

test("BX-S telegram: retry back-off must not accumulate abort listeners", async () => {
  const a = new TelegramAdapter({ token: "123:local-test", apiBase: "http://127.0.0.1:9", retryMs: 1 });
  await a.connect({ onState: () => {}, onMessage: () => {}, onAction: () => {} } as any);
  await new Promise((r) => setTimeout(r, 1500));
  const n = getEventListeners((a as any).ac.signal, "abort").length;
  await a.close();
  assert.ok(n <= 2, `${n} abort listeners piled up on the adapter's signal`);
});
