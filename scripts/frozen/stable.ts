// 冻结截图的“连续两次一致才接受”（R1-33，ADR-0003 §确定性）。纯逻辑，与 Playwright 无关，test/frozen-stable.test.ts 覆盖。
// 时钟暂停后页面不应再变化；若两次截图字节不同，说明还有未完成的解码/光栅化或漏冻结的计时源，
// 重拍直到连续两次相同；max 次内不收敛则抛错（调用方归为工具失败 rc=2），绝不挑一张“看起来对”的。

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** 反复调用 shoot()，返回第一组连续两次字节相同的结果；attempts = 实际拍摄次数（正常为 2）。 */
export async function captureStable(shoot: () => Promise<Uint8Array>, max = 5): Promise<{ bytes: Uint8Array; attempts: number }> {
  if (max < 2) throw new Error("captureStable: max 至少为 2");
  let prev = await shoot();
  for (let attempts = 2; attempts <= max; attempts++) {
    const cur = await shoot();
    if (same(prev, cur)) return { bytes: cur, attempts };
    prev = cur;
  }
  throw new Error(`连续 ${max} 次截图两两不同：页面在冻结时钟下仍在变化（未完成的解码/光栅化或未冻结的计时源）`);
}
