import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchBrowser, startCore } from "./harness.mjs";

const a = "proj-0c202010", b = "proj-0c202011", group = "proj-0c202012";
const center = (locator) => locator.evaluate((node) => {
  const r = node.getBoundingClientRect();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  return { x, y, reachable: node.contains(document.elementFromPoint(x, y)) };
});

async function setup(t) {
  const core = await startCore();
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await core.stop(); }
  });
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  const post = (path, data) => core.api("/api/" + path, { method: "POST", body: JSON.stringify(data) });
  const name = "春运线路运力与旅客出行安排及车站指导工作小组年度复核记录第十二版";
  for (const id of ["proj-0c202013", b, group, a]) {
    const primaryRepo = join(core.userHome, id);
    mkdirSync(primaryRepo);
    await post("projects", { id, primaryRepo, name: id === group ? "业务查询组" : name });
  }
  for (let i = 0; i < 7; i++) await post("roles/coder/sessions", { projectId: i < 6 ? group : a, worktree: false, greet: false });
  const restores = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/restore")) restores.push(new URL(req.url()).pathname);
  });
  const nav = page.locator("#crane-nav-trigger");
  const row = (id) => page.locator(`[data-project="${id}"] .crane-sb-project-delete`);
  const undo = (id) => page.locator(".crane-toast").filter({ hasText: id }).getByRole("button", { name: "恢复", exact: true });
  const remove = async (id) => {
    await nav.tap();
    await row(id).tap();
    await page.locator("dialog[open]").getByText(/项目内没有会话|将同时删除项目内/).waitFor();
    await page.getByRole("button", { name: "删除", exact: true }).tap();
    await row(id).waitFor({ state: "detached" });
    await undo(id).waitFor();
  };
  await page.goto(core.base);
  await page.locator(".crane-first-run").waitFor();
  await remove(a);
  return { page, nav, row, undo, remove, restores, core };
}

test("恢复结果留在侧栏内，不挡住下一项目的首次点按", async (t) => {
  const { page, nav, row, undo, restores } = await setup(t);
  await undo(a).tap();
  await page.locator(".crane-toast").filter({ hasText: "已恢复项目" }).waitFor();
  await row(a).waitFor({ state: "attached" });
  await nav.tap();
  await row(b).waitFor();
  const target = await center(row(b));
  assert.ok(target.reachable);
  assert.ok(await page.locator('.crane-shell-nav[aria-modal="true"] [role="status"]').filter({ hasText: a }).isVisible());
  await page.touchscreen.tap(target.x, target.y);
  await page.locator("dialog[open]").getByText(b).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "hidden" });
  assert.ok(await row(b).evaluate((el) => el === document.activeElement));
  assert.deepEqual(await center(row(b)), target);
  assert.deepEqual(restores, [`/api/projects/${a}/restore`]);
});

test("同位置连点只恢复原项目，另一个同名项目可直接独立操作", async (t) => {
  const { page, undo, remove, restores, core } = await setup(t);
  await remove(b);
  const first = await center(undo(a)), second = await center(undo(b));
  assert.ok(first.reachable && second.reachable);
  await page.touchscreen.tap(first.x, first.y);
  await page.locator(".crane-toast").filter({ hasText: "已恢复项目" }).waitFor();
  await page.touchscreen.tap(first.x, first.y);
  assert.deepEqual(restores, [`/api/projects/${a}/restore`]);
  assert.deepEqual((await core.api("/api/project-trash")).projects.map((item) => item.projectId), [b]);
  assert.deepEqual(await center(undo(b)), second);
  await page.touchscreen.tap(second.x, second.y);
  await page.locator(".crane-toast").filter({ hasText: "已恢复项目" }).filter({ hasText: b }).waitFor();
  assert.deepEqual(restores, [`/api/projects/${a}/restore`, `/api/projects/${b}/restore`]);
  assert.deepEqual((await core.api("/api/project-trash")).projects, []);
});
