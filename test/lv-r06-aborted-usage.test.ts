// LV-R06：用户停止的回合，账本只记一行 aborted，没有 token、没有 outcome。已经流出的输出（上游已计费）不计入，
// 角色的 token 预算因此可以靠反复「停止」绕过。修复后：已流出内容的中止尝试记 outcome "accepted"，并按已流出的文本
// 估算 output（输入按请求估算），标 estimated（与 LV-C11 同一字段）；预算把它算进去。本机 fakeModel，不联网。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountPool, type AttemptRecord } from "../src/accounts.ts";
import { UsageLedger } from "../src/usage.ts";
import { fakeModel } from "./helpers.ts";

test("LV-R06 中止的流式回合按已流出用量记账（outcome accepted + 估算 token），并计入 token 预算", async (t) => {
  const text = "这是一段已经流出的回答。".repeat(20); // 240 个汉字
  const model = await fakeModel([{ text, chunk: 8, hangAfter: 12 }]);
  t.after(() => model.close());
  const records: AttemptRecord[] = [];
  const ledger = new UsageLedger(mkdtempSync(join(tmpdir(), "lv-r06-")));
  const pool = new AccountPool([{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "lv-r06-fixture-key" }] as any,
    { onAttempt: (r) => { records.push(r); ledger.record("role-x", r); } });
  const ac = new AbortController();
  let streamed = "";
  await assert.rejects(pool.complete({ system: "你是助手", messages: [{ role: "user", content: "请写一段话" }], signal: ac.signal } as any, {
    onDelta: (d) => { streamed += d.text; if (streamed.length >= 40) ac.abort(); },
  }));
  assert.equal(records.length, 1);
  const r = records[0];
  assert.equal(r.status, "aborted");
  assert.equal(r.outcome, "accepted", `已流出 ${streamed.length} 字的中止尝试应标 accepted：${JSON.stringify(r)}`);
  assert.ok((r.usage?.output ?? 0) >= 40, `output 估算应覆盖已流出的 ${streamed.length} 字：${JSON.stringify(r.usage)}`);
  assert.ok((r.usage?.input ?? 0) > 0);
  assert.equal(r.estimated, true);
  assert.throws(() => ledger.checkBudget({ id: "role-x", budget: { dailyTokens: 40 } } as any), /token budget/);
});

test("LV-R06 还没有任何输出就中止：不臆造用量", async (t) => {
  const model = await fakeModel([{ text: "x", stallMs: 2_000 }]);
  t.after(() => model.close());
  const records: AttemptRecord[] = [];
  const pool = new AccountPool([{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "lv-r06-fixture-key" }] as any, { onAttempt: (r) => records.push(r) });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(pool.complete({ messages: [{ role: "user", content: "hi" }], signal: ac.signal } as any, {}));
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "aborted");
  assert.equal(records[0].usage, undefined);
  assert.equal(records[0].outcome, undefined);
});
