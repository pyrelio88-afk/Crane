// RB1 / BC-11（BUG-AUDIT-CORE.md，改写自 bc-date.ts）：系统提示的 `Current date` 和记忆条目的日期按用户本机日期，
// 并带时区：`Current date: YYYY-MM-DD (<IANA>, UTC±hh:mm)`。修复前：TZ=Asia/Shanghai 本地 2026-12-01 01:30 时提示写 2026-11-30（UTC 日期）。
// 本文件自己设 TZ（Node 在给 process.env.TZ 赋值时重置时区），并用 mock timers 固定「现在」。
process.env.TZ = "Asia/Shanghai";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { systemPrompt } from "../src/runtimes/index.ts";
import { Memory } from "../src/memory.ts";
import { currentDateLine, localDayKey, utcOffsetLabel } from "../src/local-date.ts";
import { dayKey } from "../src/usage.ts";

const SHANGHAI_0130 = Date.UTC(2026, 10, 30, 17, 30); // 2026-12-01 01:30 in Asia/Shanghai, still 2026-11-30 in UTC

test("BC-11: at 01:30 Beijing time the system prompt says today's local date with its zone, not the UTC day", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: SHANGHAI_0130 });
  const mem = new Memory(mkdtempSync(join(tmpdir(), "rb1-bc11-")), "r");
  const prompt = systemPrompt({ id: "r", name: "R", persona: "p", memory: { enabled: false } } as any, mem, []);
  const line = prompt.split("\n").find((l) => l.startsWith("Current date"));
  assert.equal(line, "Current date: 2026-12-01 (Asia/Shanghai, UTC+08:00)");
});

test("BC-11: a memory note is dated with the local day, the same day usage.ts counts it under", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: SHANGHAI_0130 });
  const mem = new Memory(mkdtempSync(join(tmpdir(), "rb1-bc11-")), "r");
  mem.remember("prefers tea in the morning");
  assert.match(readFileSync(mem.notesPath, "utf8"), /^- 2026-12-01 prefers tea in the morning$/m);
  assert.equal(dayKey(new Date()), "2026-12-01");
});

test("BC-11 unit: offsets west of UTC and half-hour zones", () => {
  const d = new Date(SHANGHAI_0130);
  assert.equal(localDayKey(d), "2026-12-01");
  assert.equal(utcOffsetLabel(d), "UTC+08:00");
  process.env.TZ = "America/Los_Angeles";
  try {
    assert.equal(localDayKey(d), "2026-11-30");
    assert.equal(currentDateLine(d), "Current date: 2026-11-30 (America/Los_Angeles, UTC-08:00)");
    process.env.TZ = "Asia/Kolkata";
    assert.equal(utcOffsetLabel(d), "UTC+05:30");
  } finally {
    process.env.TZ = "Asia/Shanghai";
  }
});
