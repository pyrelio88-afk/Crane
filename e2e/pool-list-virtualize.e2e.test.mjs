// 算力舱长列表虚拟化在真实浏览器里的验证：渠道很多时，API 渠道页只挂载滚动窗口附近的卡片，
// 页面元素数与渠道数基本无关；滚到底能看到最后一个渠道，滚回顶能看到第一个；列表总高度照真实卡片撑开。
// Key 是合成占位值，渠道指向不可达的本地端口，不出网。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser, shot, startCore, writeMetrics } from "./harness.mjs";

const N = 120; // 超过虚拟化阈值（40）三倍；300 渠道的耗时与元素数由性能探针量（见 deeptest-report）
let core, browser, page;
const metrics = {};

before(async () => {
  core = await startCore();
  for (let i = 0; i < N; i++) {
    await core.api("/api/pool", { method: "POST", body: JSON.stringify({ name: `渠道 ${String(i).padStart(3, "0")}`, protocol: "openai", baseUrl: `http://127.0.0.1:9/v${i}`, key: `sk-e2e-synthetic-virt-${String(i).padStart(6, "0")}`, defaultModel: "m", purpose: i % 3 ? "code" : "bot" }) });
  }
  browser = await launchBrowser();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
});

after(async () => {
  writeMetrics("pool-list-virtualize", metrics);
  await browser?.close();
  await core?.stop();
});

test(`${N} 个渠道：API 渠道页只挂载窗口附近的卡片，滚到底能看到最后一个渠道`, async () => {
  await page.goto(core.base + "/");
  await page.getByText("设置", { exact: true }).first().waitFor();
  await page.keyboard.press("Control+u");
  const dialog = page.getByRole("dialog", { name: /算力舱/ });
  await dialog.waitFor();
  const t0 = Date.now();
  await dialog.getByRole("tab", { name: /API 渠道/ }).click();
  const list = dialog.getByRole("list", { name: "API 渠道" });
  await list.getByText("渠道 000", { exact: true }).waitFor();
  metrics.apiTabMs = Date.now() - t0;
  assert.equal(await list.getAttribute("data-virtual-list"), String(N));
  metrics.mountedCards = await list.getByRole("listitem").count();
  metrics.domNodes = await page.evaluate(() => document.querySelectorAll("*").length);
  assert.ok(metrics.mountedCards < 40, `挂载了 ${metrics.mountedCards} 张卡片`);
  assert.ok(metrics.domNodes < 5000, `页面有 ${metrics.domNodes} 个元素`);
  const listHeight = await list.evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(listHeight > N * 60, `列表总高度只有 ${listHeight}px，占位块没有撑开`);

  const body = dialog.locator("[data-dialog-body]");
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await list.getByText(`渠道 ${String(N - 1).padStart(3, "0")}`, { exact: true }).waitFor();
  assert.equal(await list.getByText("渠道 000", { exact: true }).count(), 0, "滚到底后第一个渠道还挂着");
  assert.ok(await list.getByRole("listitem").count() < 40);
  await shot(page, "21-pool-list-virtualized-bottom");
  await body.evaluate((el) => { el.scrollTop = 0; });
  await list.getByText("渠道 000", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
});
