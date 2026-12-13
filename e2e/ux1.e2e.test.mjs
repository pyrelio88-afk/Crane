// UX 第 1 批在真实浏览器里的端到端验证：打包后的 Core + 构建后的 UI + 无头 Chromium。
// 覆盖：首屏加载、命令面板与 Ctrl+/、错误的下一步按钮、长对话窗口化（只挂载最新 150 行）、
// 「显示更早」不跳、向上阅读时新消息不顶走视图；并记录冷启动、JS 堆、Core RSS、滚动掉帧。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser, rssKb, sendMessage, shot, startCore, SYNTHETIC_KEY, writeMetrics } from "./harness.mjs";
import { startFakeModel } from "./fake-model.mjs";

const LONG_TURNS = 210; // 每轮一条用户消息 + 一条回复 → 420 行
const metrics = {};
let model, core, browser, page, longSession;

const rows = () => page.locator(".crane-thread-scroll [data-event-id]");
const scrollBox = () => page.locator(".crane-thread-scroll");

async function openThread(title) {
  await page.locator("aside, nav").getByText(title, { exact: true }).first().click();
  await page.locator(".crane-thread-scroll").waitFor();
}

before(async () => {
  model = await startFakeModel();
  core = await startCore();
  metrics.coreListenMs = Math.round(core.listenMs);
  browser = await launchBrowser();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
});

after(async () => {
  metrics.coreRssKb = rssKb(core?.pid);
  metrics.fakeModelRequests = model?.stats.requests;
  writeMetrics("ux1", metrics);
  await browser?.close();
  await core?.stop();
  await model?.close();
});

test("首页加载：冷启动到首屏", async () => {
  const t0 = performance.now();
  await page.goto(core.base + "/");
  await page.getByText("设置", { exact: true }).first().waitFor();
  metrics.firstScreenMsAfterListen = Math.round(performance.now() - t0);
  // 冷启动 = Core 进程启动到监听 + 浏览器（空缓存）打开到首屏可交互；不含 Chromium 本身的启动。
  metrics.coldStartToFirstScreenMs = metrics.coreListenMs + metrics.firstScreenMsAfterListen;
  const paint = await page.evaluate(() => Object.fromEntries(performance.getEntriesByType("paint").map((p) => [p.name, Math.round(p.startTime)])));
  metrics.firstContentfulPaintMs = paint["first-contentful-paint"] ?? null;
  await shot(page, "01-home");
});

test("新手引导可跳过，跳过后刷新不再出现", async () => {
  const guide = page.getByRole("complementary", { name: "新手引导" });
  await guide.waitFor();
  await guide.getByRole("button", { name: "跳过引导" }).click();
  await guide.waitFor({ state: "detached" });
  await page.reload();
  await page.getByText("设置", { exact: true }).first().waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await guide.count(), 0);
});

test("命令面板：Ctrl+K 打开、英文别名可搜、回车执行；Ctrl+/ 打开快捷键页", async () => {
  await page.keyboard.press("Control+k");
  const input = page.getByRole("combobox", { name: "搜索对话或命令" });
  await input.waitFor();
  await input.fill("shortcuts");
  const option = page.getByRole("option", { name: /键盘快捷键一览/ });
  await option.waitFor();
  assert.equal(await page.getByRole("option").count() >= 1, true);
  await shot(page, "02-palette-search-english");
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").getByText("Ctrl+/", { exact: false }).first().waitFor();
  await shot(page, "03-shortcut-sheet-from-palette");
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  // Ctrl+/ 直达
  await page.keyboard.press("Control+/");
  await page.getByRole("dialog").getByText("Ctrl+/", { exact: false }).first().waitFor();
  await shot(page, "04-shortcut-sheet-ctrl-slash");
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
});

test("长对话：只挂载最新 150 行；「显示更早」后视图不跳", async () => {
  await core.api("/api/pool", { method: "POST", body: JSON.stringify({ name: "E2E 假模型", purpose: "code", baseUrl: model.url, defaultModel: "e2e-model", models: ["e2e-model"], key: SYNTHETIC_KEY }) });
  longSession = (await core.api("/api/roles/coder/sessions", { method: "POST", body: JSON.stringify({ greet: false }) })).id;
  const t0 = performance.now();
  for (let i = 0; i < LONG_TURNS; i++) await sendMessage(core, "coder", longSession, i === 0 ? "长对话起点" : `第 ${i} 条消息`);
  metrics.longThreadSeedMs = Math.round(performance.now() - t0);
  await page.reload();
  const tOpen = performance.now();
  await openThread("长对话起点");
  // 时间线按页到达：等 420 行全部到齐（按钮显示 270 条）再数挂载了几行
  await page.getByRole("button", { name: "显示更早的 270 条" }).waitFor();
  metrics.longThreadOpenMs = Math.round(performance.now() - tOpen);
  assert.equal(await rows().count(), 150, "只挂载最新 150 行");
  await shot(page, "05-long-thread-newest-150");

  // 滚到顶，记下第一行的位置，点「显示更早」，同一行应停在原处
  await scrollBox().evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(200);
  const firstId = await rows().first().getAttribute("data-event-id");
  const before = await page.locator(`[data-event-id="${firstId}"]`).evaluate((el) => el.getBoundingClientRect().top);
  await page.getByRole("button", { name: /显示更早的 \d+ 条/ }).click();
  await page.waitForFunction(() => document.querySelectorAll(".crane-thread-scroll [data-event-id]").length === 300);
  await page.waitForTimeout(2000); // 等新插入的行全部从占位高度落定，再量
  const afterTop = await page.locator(`[data-event-id="${firstId}"]`).evaluate((el) => el.getBoundingClientRect().top);
  metrics.showEarlierJumpPx = Math.round(Math.abs(afterTop - before));
  assert.ok(Math.abs(afterTop - before) <= 2, `「显示更早」后原来的首行移动了 ${afterTop - before}px`);
  await shot(page, "06-long-thread-after-show-earlier");
});

test("长对话滚动：掉帧与长任务、JS 堆", async () => {
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    window.__perf = { frames: [], long: [] };
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__perf.long.push(e.duration); }).observe({ type: "longtask" });
    let last = performance.now();
    const tick = (t) => { window.__perf.frames.push(t - last); last = t; if (!window.__perf.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  const box = await scrollBox().boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await scrollBox().evaluate((el) => { el.scrollTop = el.scrollHeight; });
  for (let i = 0; i < 80; i++) { await page.mouse.wheel(0, -350); await page.waitForTimeout(16); }
  for (let i = 0; i < 80; i++) { await page.mouse.wheel(0, 350); await page.waitForTimeout(16); }
  const perf = await page.evaluate(() => { window.__perf.stop = true; return window.__perf; });
  const frames = perf.frames.slice(1);
  metrics.scroll = {
    frames: frames.length,
    framesOver33ms: frames.filter((d) => d > 33.4).length,
    framesOver50ms: frames.filter((d) => d > 50).length,
    p95FrameMs: Math.round(frames.slice().sort((a, b) => a - b)[Math.floor(frames.length * 0.95)] ?? 0),
    maxFrameMs: Math.round(Math.max(0, ...frames)),
    longTasks: perf.long.length,
    longTaskTotalMs: Math.round(perf.long.reduce((a, b) => a + b, 0)),
  };
  await cdp.send("HeapProfiler.collectGarbage");
  const heap = await cdp.send("Runtime.getHeapUsage");
  metrics.jsHeapUsedMB = +(heap.usedSize / 1048576).toFixed(1);
  metrics.domNodes = await page.evaluate(() => document.getElementsByTagName("*").length);
  await cdp.detach();
});

test("向上阅读时，新的流式回复不把视图顶走", async () => {
  await page.reload();
  await openThread("长对话起点");
  await page.getByRole("button", { name: "显示更早的 270 条" }).waitFor();
  // 用户用滚轮往上读到中间某一行（真实输入，不是程序设置 scrollTop）
  const area = await scrollBox().boundingBox();
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, -500); await page.waitForTimeout(30); }
  await page.waitForTimeout(400);
  const probe = await page.evaluate(() => {
    const box = document.querySelector(".crane-thread-scroll").getBoundingClientRect();
    const row = [...document.querySelectorAll(".crane-thread-scroll [data-event-id]")].find((el) => { const r = el.getBoundingClientRect(); return r.top > box.top + 40 && r.bottom < box.bottom - 40; });
    return { id: row.getAttribute("data-event-id"), top: row.getBoundingClientRect().top };
  });
  const sending = sendMessage(core, "coder", longSession, "E2E-SLOW:30");
  let maxDrift = 0;
  const samples = [];
  const until = performance.now() + 2500;
  while (performance.now() < until) {
    const top = await page.locator(`[data-event-id="${probe.id}"]`).evaluate((el) => el.getBoundingClientRect().top).catch(() => null);
    samples.push(top);
    if (top !== null) maxDrift = Math.max(maxDrift, Math.abs(top - probe.top));
    await page.waitForTimeout(100);
  }
  await sending;
  await page.waitForTimeout(500);
  const finalTop = await page.locator(`[data-event-id="${probe.id}"]`).evaluate((el) => el.getBoundingClientRect().top).catch(() => null);
  metrics.readingDriftPx = Math.round(Math.max(maxDrift, finalTop === null ? Infinity : Math.abs(finalTop - probe.top)));
  await shot(page, "07-reading-while-streaming");
  assert.ok(samples.every((t) => t !== null) && finalTop !== null, "正在阅读的那一行被移出了 DOM");
  assert.ok(metrics.readingDriftPx <= 2, `向上阅读时视图移动了 ${metrics.readingDriftPx}px`);
  // 「回到最新」按钮应出现，点击后到底
  await page.getByRole("button", { name: "回到最新" }).click();
  await page.waitForFunction(() => { const el = document.querySelector(".crane-thread-scroll"); return el.scrollHeight - el.clientHeight - el.scrollTop < 30; });
  await page.getByText("流式第 30 段。").waitFor();
});

test("错误给出下一步：401 → 「账号鉴权失败」+「打开算力舱」按钮可用", async () => {
  const sid = (await core.api("/api/roles/coder/sessions", { method: "POST", body: JSON.stringify({ greet: false }) })).id;
  await sendMessage(core, "coder", sid, "E2E-AUTH-FAIL 触发鉴权错误");
  await page.reload();
  await openThread("E2E-AUTH-FAIL 触发鉴权错误");
  const banner = page.getByRole("alert").filter({ hasText: "鉴权失败" });
  await banner.waitFor();
  await shot(page, "08-error-next-step");
  const text = await banner.innerText();
  assert.ok(!text.includes(SYNTHETIC_KEY), "错误提示里出现了 Key");
  await banner.getByRole("button", { name: "打开算力舱" }).click();
  await page.getByRole("dialog").first().waitFor();
  await shot(page, "09-error-opened-compute");
  await page.keyboard.press("Escape");
});

test("命令面板：中文组词不执行命令，搜索失败可重试并保留键盘焦点", async () => {
  const view = await browser.newPage({ viewport: { width: 360, height: 640 }, colorScheme: "dark" });
  try {
    let calls = 0;
    await view.route("**/api/search?*", (route) => {
      calls++;
      return calls === 1 ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({ json: [{ title: "合成会话".repeat(80), snippet: "长文本".repeat(80) }] });
    });
    await view.goto(core.base);
    await view.getByRole("button", { name: "搜索与命令" }).click();
    const input = view.getByRole("combobox", { name: "搜索对话或命令" });
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.ok(await input.isVisible());
    await input.fill("zzzzzz");
    await input.press("ArrowDown");
    await view.getByRole("alert").filter({ hasText: "对话搜索失败" }).waitFor();
    await view.getByRole("button", { name: "重试" }).press("Enter");
    const selected = view.getByRole("option", { selected: true });
    await selected.waitFor();
    assert.equal(await input.getAttribute("aria-activedescendant"), await selected.getAttribute("id"));
    assert.ok(await input.evaluate((node) => document.activeElement === node));
    assert.equal(calls, 2);
    await shot(view, "15-palette-recovery");
  } finally {
    await view.close();
  }
});
