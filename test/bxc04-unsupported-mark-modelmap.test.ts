// BX-C04：「模型不支持」标记按凭据（Key@上游）共享，但键是映射前的模型名；同一 Key、同一上游的两个渠道 modelMap 不同时，
// 一个渠道把 fast 映射到不存在的模型被 404，另一个把 fast 映射到存在的模型的渠道也被判 24 小时不支持。
import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPool } from "../src/accounts.ts";
import { HealthStore } from "../src/pool-health.ts";
import { mock, okJson, failJson, FAKE_A, msg } from "./bxc-common.ts";

test("BX-C04 映射到别的上游模型的槽位不应被同 Key 另一槽位的 model_not_found 连坐", async (t) => {
  const up = await mock(t, (q, res, n) => {
    const model = JSON.parse((q as any).body).model;
    if (model === "bad-model") return failJson(404, "The model `bad-model` does not exist")(q, res, n);
    okJson(`served by ${model}`)(q, res, n);
  });
  const health = new HealthStore();
  const base = { provider: "openai", baseUrl: up.url, apiKey: FAKE_A, model: "fast" };
  const pool = new AccountPool([
    { ...base, id: "chanA.k", poolProvider: "chanA", priority: 0, modelMap: { fast: "bad-model" } },
    { ...base, id: "chanB.k", poolProvider: "chanB", priority: 1, modelMap: { fast: "good-model" } },
  ] as any, { health });
  const r1 = await pool.complete(msg, { model: "fast" });
  assert.equal(r1.text, "served by good-model", "第一回合：A 404 后转移到 B");
  // 第二回合：A 被标记不支持理所应当；B 映射到的 good-model 刚刚还成功过
  const r2 = await pool.complete(msg, { model: "fast" }).catch((e) => e);
  assert.equal(r2?.text, "served by good-model", `渠道 B（fast→good-model）被渠道 A 的 404 连坐 24h：${String(r2?.message ?? r2?.text).slice(0, 200)}`);
});
