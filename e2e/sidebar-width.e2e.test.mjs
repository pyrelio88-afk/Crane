import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchBrowser, startCore } from "./harness.mjs";

test("窄窗口临时限制侧栏：搜索仍可用，未改变宽度的操作不覆盖已保存的偏好", async (t) => {
  const core = await startCore();
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await core.stop(); }
  });
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 640 }, reducedMotion: "reduce" });
  const primaryRepo = join(core.userHome, "wide-project");
  mkdirSync(primaryRepo);
  const project = { id: "wide-project", primaryRepo, name: "春运线路运力与旅客出行安排及车站指导工作小组年度复核记录" };
  await core.api("/api/projects", { method: "POST", body: JSON.stringify(project) });
  await page.goto(core.base);
  await page.getByRole("button", { name: "跳过引导" }).click();
  const handle = page.getByRole("separator", { name: "调整侧栏宽度" });
  const nav = page.locator(".crane-shell-nav");
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("crane_layout_v1")).code.side);
  const resize = (width) => page.setViewportSize({ width, height: 640 });
  const drag = async (width) => {
    const box = await handle.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const dx = width - (await nav.boundingBox()).width;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y);
    await page.mouse.up();
    assert.equal(await saved(), width);
  };

  await drag(160);
  await resize(761);
  await page.reload();
  const search = page.getByRole("searchbox", { name: "搜索对话" });
  await search.click();
  await search.fill("春运");
  assert.ok((await search.boundingBox()).width > 0);
  await page.getByRole("button", { name: "清除搜索", exact: true }).click();
  assert.equal(await search.inputValue(), "");
  await resize(1440);
  await page.waitForFunction(() => Number(document.querySelector(".crane-left-resize [role=separator]").getAttribute("aria-valuemax")) >= 501);
  await drag(501);
  await resize(761);
  await page.waitForFunction(() => document.querySelector(".crane-shell-nav").offsetWidth < 501);
  assert.ok((await page.locator(".crane-shell-stage").boundingBox()).width >= 260);
  await handle.click();
  assert.equal(await saved(), 501);
  await handle.press("ArrowRight");
  await handle.press("End");
  assert.equal(await saved(), 501);
  await resize(1440);
  await page.waitForFunction(() => document.querySelector(".crane-shell-nav").offsetWidth === 501);
  await drag(420);
});
