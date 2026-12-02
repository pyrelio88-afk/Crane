// NT-perf：只追加 JSONL（用量账本、Bot 投递记录）尾行被撕裂（无换行）后，下一条记录不得与半行粘成一行而丢失。
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageLedger, monthKey } from "../src/usage.ts";
import { BotDelivery } from "../src/bot-delivery.ts";
import { appendJsonlText, endsWithoutNewline } from "../src/fs/append-line.ts";

test("appendJsonlText starts a new line after a torn tail, and leaves clean files alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "crane-ntp-al-"));
  const f = join(dir, "x.jsonl");
  appendJsonlText(f, "{\"a\":1}\n");
  assert.equal(endsWithoutNewline(f), false);
  appendFileSync(f, "{\"b\":"); // torn
  assert.equal(endsWithoutNewline(f), true);
  appendJsonlText(f, "{\"c\":3}\n");
  assert.deepEqual(readFileSync(f, "utf8").split("\n"), ["{\"a\":1}", "{\"b\":", "{\"c\":3}", ""]);
});

test("usage ledger: the first record after a torn last line is kept (not merged into the torn line)", () => {
  const home = mkdtempSync(join(tmpdir(), "crane-ntp-u-"));
  const dir = join(home, "usage"); mkdirSync(dir, { recursive: true });
  const f = join(dir, `${monthKey()}.jsonl`);
  const ok = { role: "r", account: "a", model: "m", status: "ok", input: 1, output: 1, source: "crane" };
  appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), ...ok }) + "\n" + JSON.stringify({ ts: new Date().toISOString(), ...ok }).slice(0, 30));
  const ledger = new UsageLedger(home);
  const before = ledger.lines().length;
  ledger.record("r", { accountId: "a", model: "m", latencyMs: 1, status: "ok", usage: { input: 5, output: 5 } } as any);
  assert.equal(new UsageLedger(home).lines().length, before + 1, "new record readable after restart");
});

test("bot delivery: a record appended after a torn tail survives a reload", () => {
  const home = mkdtempSync(join(tmpdir(), "crane-ntp-d-"));
  const d1 = new BotDelivery(home);
  d1.start("b", "r1", { text: "one" }, { prompt: "one" });
  const file = (d1 as any).file as string;
  appendFileSync(file, "{\"botId\":\"b\",\"requestId\":\"r0\",\"sta"); // torn
  const d2 = new BotDelivery(home);
  d2.start("b", "r2", { text: "two" }, { prompt: "two" });
  const d3 = new BotDelivery(home);
  assert.equal(d3.get("b", "r1")?.prompt, "one");
  assert.equal(d3.get("b", "r2")?.prompt, "two");
});
