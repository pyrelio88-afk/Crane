import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchBrowser, startCore } from "./harness.mjs";

test("长项目：缩放后确认键可见；手动滚回说明时不盲删；仍可明确删除和恢复", async (t) => {
  const core = await startCore();
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await core.stop(); }
  });
  browser = await launchBrowser();
  const wide = { width: 1440, height: 900 };
  const page = await browser.newPage({ viewport: wide, reducedMotion: "reduce" });
  const id = "reflow", primaryRepo = join(core.userHome, id), name = "长中文项目" + "Super123".repeat(17);
  mkdirSync(primaryRepo);
  await core.api("/api/projects", { method: "POST", body: JSON.stringify({ id, name, primaryRepo }) });
  const requests = [];
  page.on("request", (req) => {
    if (req.url().startsWith(core.base + "/api/projects/" + id) && req.method() !== "GET") requests.push(req.method());
  });
  const btn = (label) => page.getByRole("button", { name: label, exact: true });
  const body = page.locator("dialog[open] [data-dialog-body]");
  const focusVisible = async (button) => button.evaluate(async (el) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const r = el.getBoundingClientRect(), parent = el.closest("[data-dialog-body]");
    const bounds = parent.getBoundingClientRect();
    return document.activeElement === el && parent.scrollWidth === parent.clientWidth &&
      r.top >= bounds.top && r.bottom <= bounds.bottom && el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
  });
  await page.goto(core.base);
  await btn("跳过引导").click();
  const row = page.locator('[data-project="reflow"]');
  await row.locator(".crane-sb-project-toggle").hover();
  await row.locator(".crane-sb-project-delete").click();
  await body.getByText("项目内没有会话。").waitFor();
  await page.keyboard.press("Tab");
  const del = btn("删除");
  assert.ok(await focusVisible(del));
  await page.setViewportSize({ width: 320, height: 180 });
  assert.ok(await focusVisible(del));
  for (const key of ["Enter", "Space"]) {
    await body.evaluate((el) => { el.scrollTop = 0; });
    assert.equal(await focusVisible(del), false);
    assert.equal(await body.evaluate((el) => el.scrollTop), 0);
    await page.keyboard.press(key);
    assert.ok(await focusVisible(del));
    assert.deepEqual(requests, []);
  }
  await page.keyboard.press("Enter");
  await row.waitFor({ state: "detached" });
  assert.deepEqual(requests, ["DELETE"]);
  await page.setViewportSize(wide);
  await btn("筛选与分组").click();
  await btn("项目回收区").click();
  const restore = btn("恢复项目 " + name);
  await restore.focus();
  await page.setViewportSize({ width: 280, height: 240 });
  assert.ok(await focusVisible(restore));
  await page.keyboard.press("Space");
  await body.getByRole("status").getByText(/已恢复项目/).waitFor();
  assert.deepEqual(requests, ["DELETE", "POST"]);
  await page.keyboard.press("Escape");
  await body.waitFor({ state: "hidden" });
  assert.ok((await core.api("/api/projects")).projects.some((p) => p.id === id));
});
