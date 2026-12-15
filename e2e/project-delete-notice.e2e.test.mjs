import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchBrowser, startCore } from "./harness.mjs";

test("连续操作：上次删除的恢复入口不遮挡引导或下个项目，退出侧栏后仍可恢复", async (t) => {
  const core = await startCore();
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await core.stop(); }
  });
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  const post = (path, data) => core.api("/api/" + path, { method: "POST", body: JSON.stringify(data) });
  const name = "春运线路运力与旅客出行安排及车站指导工作小组年度复核记录第十二版";
  const first = "proj-0c202010", next = "proj-0c202011", group = "proj-0c202012";
  for (const id of ["proj-0c202013", next, group, first]) {
    const primaryRepo = join(core.userHome, id);
    mkdirSync(primaryRepo);
    await post("projects", { id, primaryRepo, name: id === group ? "业务查询组" : name });
  }
  // A crowded drawer puts the second project's delete control near the lower edge.
  for (let i = 0; i < 10; i++) await post("roles/coder/sessions", { projectId: i < 9 ? group : first, worktree: false, greet: false });
  const nav = page.locator("#crane-nav-trigger");
  const row = (id) => page.locator(`[data-project="${id}"] .crane-sb-project-delete`);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const center = (el) => el.evaluate((node) => {
    const r = node.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    return { x, y, reachable: node.contains(document.elementFromPoint(x, y)) };
  });
  await page.goto(core.base);
  await page.locator(".crane-first-run").waitFor();
  await nav.tap();
  await row(first).tap();
  await page.locator("dialog[open]").getByText(/1 个会话/).waitFor();
  await button("删除").tap();
  await button("恢复").waitFor();
  await row(first).waitFor({ state: "detached" });
  assert.ok((await center(button("收起"))).reachable);
  await button("收起").tap();
  assert.ok((await center(button("展开新手引导"))).reachable);
  await nav.tap();
  await row(next).waitFor();
  const point = await center(row(next));
  assert.ok(point.reachable);
  await page.touchscreen.tap(point.x, point.y);
  const dialog = page.locator("dialog[open]");
  await dialog.getByText(next).waitFor();
  assert.ok(await button("取消").evaluate((el) => el === document.activeElement));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await row(next).evaluate((el) => el === document.activeElement));
  assert.ok((await center(row(next))).reachable);
  assert.ok(!(await core.api("/api/projects")).projects.some((p) => p.id === first));
  await page.keyboard.press("Escape");
  await button("恢复").waitFor();
  assert.ok((await center(button("展开新手引导"))).reachable);
  await button("恢复").tap();
  await page.locator(".crane-toast").filter({ hasText: "已恢复项目" }).waitFor();
  const ids = (await core.api("/api/projects")).projects.map((p) => p.id);
  assert.ok(ids.includes(first) && ids.includes(next));
});
