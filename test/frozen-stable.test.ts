// R1-33：冻结截图“连续两次一致才接受”（scripts/frozen/stable.ts）。真实截图由 `npm run test:frozen` 覆盖。
import { test } from "node:test";
import assert from "node:assert/strict";
import { captureStable } from "../scripts/frozen/stable.ts";

const seq = (...shots: number[][]) => { let i = 0; const calls = () => i; return { calls, shoot: async () => Uint8Array.from(shots[Math.min(i++, shots.length - 1)]) }; };

test("captureStable: 首两次相同即接受（2 次拍摄）", async () => {
  const s = seq([1, 2, 3], [1, 2, 3], [9]);
  const r = await captureStable(s.shoot);
  assert.deepEqual([...r.bytes], [1, 2, 3]);
  assert.equal(r.attempts, 2);
  assert.equal(s.calls(), 2);
});

test("captureStable: 先变化后收敛，返回收敛后的那张而不是第一张", async () => {
  const s = seq([1], [2], [3, 3], [3, 3]);
  const r = await captureStable(s.shoot);
  assert.deepEqual([...r.bytes], [3, 3]);
  assert.equal(r.attempts, 4);
});

test("captureStable: 长度不同或任一字节不同都不算一致", async () => {
  const s = seq([1, 2], [1, 2, 0], [1, 3, 0], [1, 3, 0]);
  const r = await captureStable(s.shoot);
  assert.deepEqual([...r.bytes], [1, 3, 0]);
  assert.equal(r.attempts, 4);
});

test("captureStable: max 次内不收敛则抛错（不挑一张凑数）", async () => {
  let n = 0;
  await assert.rejects(captureStable(async () => Uint8Array.of(n++), 3), /连续 3 次截图两两不同/);
  assert.equal(n, 3);
  await assert.rejects(captureStable(async () => Uint8Array.of(0), 1), /max 至少为 2/);
});

test("captureStable: 不传 max 时默认最多拍 5 次后抛错", async () => {
  let n = 0;
  await assert.rejects(captureStable(async () => Uint8Array.of(n++)), /连续 5 次截图两两不同/);
  assert.equal(n, 5);
});
