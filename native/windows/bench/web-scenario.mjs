// 网页界面（Tauri 版里的 WebView2 页面）上的性能门槛场景，与原生版 src/Crane.App/Bench.cs 一一对应。
// Tauri 版：run.mjs 经 CDP（WebView2 的 --remote-debugging-port）连上它的页面后调用；
// 本地自检：local-web-check.mjs 用无头 Chromium 打开 Core 的网页界面调用（只验证脚本本身，不当对照数据）。
// 计时都在页面里用 performance.now() 和 requestAnimationFrame 做，不含 CDP 往返。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面里：点击 → 直到 selector 出现，再等两帧（画出来了）。返回毫秒。 */
async function clickUntil(page, clickSelector, clickText, untilSelector, timeoutMs = 120_000) {
  return page.evaluate(async ({ clickSelector, clickText, untilSelector, timeoutMs }) => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    const target = [...document.querySelectorAll(clickSelector)].find((el) => el.textContent?.trim() === clickText);
    if (!target) throw new Error(`no element ${clickSelector} with text ${clickText}`);
    const t0 = performance.now();
    target.click();
    while (!document.querySelector(untilSelector)) {
      if (performance.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${untilSelector}`);
      await frame();
    }
    await frame();
    await frame();
    return Math.round((performance.now() - t0) * 10) / 10;
  }, { clickSelector, clickText, untilSelector, timeoutMs });
}

export function frameStats(frames) {
  const sorted = frames.slice().sort((a, b) => a - b);
  const p = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0);
  const r1 = (x) => Math.round(x * 10) / 10;
  return {
    frames: frames.length,
    framesOver33ms: frames.filter((d) => d > 33.4).length,
    framesOver50ms: frames.filter((d) => d > 50).length,
    p50FrameMs: r1(p(0.5)), p95FrameMs: r1(p(0.95)), p99FrameMs: r1(p(0.99)),
    maxFrameMs: r1(sorted.at(-1) ?? 0),
  };
}

async function startFrames(page) {
  await page.evaluate(() => {
    window.__bench = { frames: [], long: [], stop: false };
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__bench.long.push(e.duration); }).observe({ type: "longtask" }); } catch { /* 不支持就算了 */ }
    let last = performance.now();
    const tick = (t) => { window.__bench.frames.push(t - last); last = t; if (!window.__bench.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
}

async function stopFrames(page) {
  const perf = await page.evaluate(() => { window.__bench.stop = true; return { frames: window.__bench.frames.slice(1), long: window.__bench.long }; });
  return { ...frameStats(perf.frames), longTasks: perf.long.length, longTaskTotalMs: Math.round(perf.long.reduce((a, b) => a + b, 0)) };
}

const SIDEBAR = "aside *, nav *, [data-testid=unified-sidebar] *";
const rowSel = (id) => `.crane-thread-scroll [data-event-id="${id}"]`;

/**
 * ctx: { manifest, memory: async (label) => object | null, cpu: async () => ms | null, log }
 * 返回与原生版同名的指标。
 */
export async function runWebScenario(page, ctx) {
  const [A, B] = ctx.manifest.sessions;
  const out = { app: ctx.app ?? "web", events: ctx.manifest.events };
  await sleep(1500);
  out.memoryIdle = await ctx.memory("idle");

  // 1. 打开长会话 A：点击 → 最后一行出现（时间线从第 0 页按页读到最后一页，最后一行在最后一页里）
  ctx.log?.("open A");
  out.openLongMs = await clickUntil(page, SIDEBAR, A.title, rowSel(A.lastRowEventId));
  out.openLongDomNodes = await page.evaluate(() => document.getElementsByTagName("*").length);
  await sleep(800);
  out.memoryAfterOpen = await ctx.memory("afterOpen");

  ctx.log?.("scroll");
  // 2. 滚动：与 e2e/ux1 相同（80 次上 + 80 次下，每次 350 px，间隔 16 ms）
  const box = await page.locator(".crane-thread-scroll").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await startFrames(page);
  for (let i = 0; i < 80; i++) { await page.mouse.wheel(0, -350); await sleep(16); }
  for (let i = 0; i < 80; i++) { await page.mouse.wheel(0, 350); await sleep(16); }
  await sleep(300);
  out.scroll = await stopFrames(page);

  ctx.log?.("jump");
  // 3. 跳到最早：网页版没有直接到最早的入口，按「显示更早的 N 条」直到没有，再滚到顶，等第一行画出来
  out.jumpToEarliest = await page.evaluate(async ({ first, cap }) => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    const box = document.querySelector(".crane-thread-scroll");
    const t0 = performance.now();
    let clicks = 0;
    for (;;) {
      const more = [...box.querySelectorAll("button")].find((b) => /^显示更早的 \d+ 条$/.test(b.textContent?.trim() ?? ""));
      if (!more) break;
      more.click();
      clicks++;
      await frame();
      await frame();
      if (performance.now() - t0 > cap) return { ms: null, clicks, timedOut: true };
    }
    box.scrollTop = 0;
    while (!box.querySelector(`[data-event-id="${first}"]`)) { await frame(); if (performance.now() - t0 > cap) return { ms: null, clicks, timedOut: true }; }
    await frame();
    await frame();
    return { ms: Math.round((performance.now() - t0) * 10) / 10, clicks, domNodes: document.getElementsByTagName("*").length };
  }, { first: A.firstRowEventId, cap: 180_000 });
  out.jumpToEarliestMs = out.jumpToEarliest.ms;
  out.memoryAfterJump = await ctx.memory("afterJump");
  out.jumpToLatestMs = await page.evaluate(async () => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    const box = document.querySelector(".crane-thread-scroll");
    const t0 = performance.now();
    box.scrollTop = box.scrollHeight;
    await frame(); await frame();
    return Math.round((performance.now() - t0) * 10) / 10;
  });

  ctx.log?.("switch");
  // 4. 来回切换：第一次打开 B，然后 A、B 之间切 10 次（每次到对方最后一行画出来）
  out.openSecondLongMs = await clickUntil(page, SIDEBAR, B.title, rowSel(B.lastRowEventId));
  const runs = [];
  for (let i = 0; i < 10; i++) {
    const s = i % 2 === 0 ? A : B;
    runs.push(await clickUntil(page, SIDEBAR, s.title, rowSel(s.lastRowEventId)));
    await sleep(100);
  }
  const sorted = runs.slice().sort((a, b) => a - b);
  out.switch = { runs, medianMs: Math.round(((sorted[4] + sorted[5]) / 2) * 10) / 10, maxMs: sorted.at(-1) };
  out.memoryAfterSwitch = await ctx.memory("afterSwitch");

  ctx.log?.("stream");
  // 5. 流式输出：在 A 里发 600 段、每 50 ms 一段；从第一段出现到第 600 段出现，记每帧
  if (runs.length % 2 === 0) await clickUntil(page, SIDEBAR, A.title, rowSel(A.lastRowEventId));
  await page.evaluate(() => { const b = document.querySelector(".crane-thread-scroll"); b.scrollTop = b.scrollHeight; });
  const input = page.getByRole("textbox", { name: "开发指令" });
  await input.fill("BENCH-STREAM:600:50 性能门槛：流式输出");
  const cpu0 = await ctx.cpu();
  const t0 = Date.now();
  await page.getByRole("button", { name: "发送" }).click();
  await page.getByText("第 1 段，这是流式增量", { exact: false }).first().waitFor({ timeout: 30_000 });
  const firstDeltaMs = Date.now() - t0;
  await startFrames(page);
  await page.getByText("流式结束（共 600 段）", { exact: false }).first().waitFor({ timeout: 180_000 });
  await sleep(300);
  const stream = await stopFrames(page);
  const wall = Date.now() - t0;
  const cpu1 = await ctx.cpu();
  stream.sendToFirstDeltaMs = firstDeltaMs;
  stream.streamMs = wall - firstDeltaMs;
  stream.appCpuPercentOfOneCore = cpu0 != null && cpu1 != null ? Math.round(((cpu1 - cpu0) / wall) * 1000) / 10 : null;
  stream.pinnedAtEnd = await page.evaluate(() => { const b = document.querySelector(".crane-thread-scroll"); return b.scrollHeight - b.clientHeight - b.scrollTop < 30; });
  out.stream = stream;
  await sleep(1500); // 等这一轮 done
  out.memoryAfterStream = await ctx.memory("afterStream");

  ctx.log?.("reading");
  // 6. 向上阅读时流式输出（ux1 的同一测法）
  const area = await page.locator(".crane-thread-scroll").boundingBox();
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, -500); await sleep(30); }
  await sleep(600);
  const probe = await page.evaluate(() => {
    const box = document.querySelector(".crane-thread-scroll").getBoundingClientRect();
    const row = [...document.querySelectorAll(".crane-thread-scroll [data-event-id]")].find((el) => { const r = el.getBoundingClientRect(); return r.top > box.top + 40 && r.bottom < box.bottom - 40; });
    return row ? { id: row.getAttribute("data-event-id"), top: row.getBoundingClientRect().top } : null;
  });
  if (probe) {
    await input.fill("BENCH-STREAM:60:50 向上阅读时的流式输出");
    await page.getByRole("button", { name: /发送|补充或排队/ }).click();
    let drift = 0, missing = 0;
    const until = Date.now() + 4000;
    while (Date.now() < until) {
      const top = await page.locator(`[data-event-id="${probe.id}"]`).first().evaluate((el) => el.getBoundingClientRect().top).catch(() => null);
      if (top === null) missing++; else drift = Math.max(drift, Math.abs(top - probe.top));
      await sleep(100);
    }
    out.readingDriftPx = Math.round(drift * 10) / 10;
    out.readingProbeMissingSamples = missing;
  } else {
    out.readingDriftPx = null;
  }
  await sleep(2500);
  out.memoryEnd = await ctx.memory("end");
  return out;
}

/** 页面里等侧栏出现某个标题（冷启动用）。返回 performance.timeOrigin + now（毫秒级 epoch）。 */
export async function waitTitleEpoch(page, title, timeoutMs = 120_000) {
  return page.evaluate(async ({ title, timeoutMs }) => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    const t0 = performance.now();
    const has = () => [...document.querySelectorAll("aside *, nav *, [data-testid=unified-sidebar] *")].some((el) => el.childElementCount === 0 && el.textContent?.trim() === title);
    while (!has()) { if (performance.now() - t0 > timeoutMs) throw new Error("sidebar title timeout"); await frame(); }
    await frame();
    return performance.timeOrigin + performance.now();
  }, { title, timeoutMs });
}
