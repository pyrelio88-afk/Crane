import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser, shot, startCore, writeMetrics } from "./harness.mjs";

let core, browser;
before(async () => { core = await startCore(); browser = await launchBrowser(); });
after(async () => { await browser?.close(); await core?.stop(); });

// isVisible() alone also passes when a scroll container clips half of the button.
function bounds(node) {
  if (!node) {
    const panel = document.querySelector("dialog[open] .crane-parallel");
    if (!panel || panel.querySelectorAll(".crane-eval-role").length < 6) return false;
    node = panel.querySelector("button.crane-ui-button--primary");
    if (!node) return false;
  }
  const box = node.getBoundingClientRect();
  const body = node.closest("[data-dialog-body]");
  const clip = body.getBoundingClientRect();
  const x = box.x + box.width / 2;
  return {
    top: box.top, bottom: box.bottom, bodyBottom: clip.bottom, scrollTop: body.scrollTop,
    fullyVisible: box.width > 0 && box.height > 0 &&
      box.left >= Math.max(clip.left, 0) && box.right <= Math.min(clip.right, innerWidth) &&
      box.top >= Math.max(clip.top, 0) && box.bottom <= Math.min(clip.bottom, innerHeight) &&
      [box.top + 2, box.bottom - 2].every((y) => node.contains(document.elementFromPoint(x, y))),
    focused: node === document.activeElement,
  };
}

for (const [width, height, colorScheme] of [[320, 568, "light"], [320, 640, "dark"], [360, 640, "dark"], [1440, 900, "light"]]) {
  const id = `parallel-${width}x${height}`;
  test(`${id}: first populated frame, worktree boundaries, keyboard reachability`, async (t) => {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme, reducedMotion: "reduce" });
    t.after(() => page.close());
    page.setDefaultTimeout(6000);
    await page.route("**/api/projects", (route) => route.fulfill({ json: {
      projects: [{ id: "p", name: "Atlas", primaryRepo: "/synthetic", repos: ["/synthetic"], scripts: [] }],
    }}));
    await page.goto(core.base);
    await page.getByRole("heading", { name: "开始一个开发线程" }).waitFor();
    const open = page.getByRole("button", { name: "并行工作台" });
    const firstFrame = page.waitForFunction(bounds, null, { polling: "raf" });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "并行工作台" });
    const run = dialog.getByRole("button", { name: "开始并行对比" });
    const prompt = dialog.getByLabel("并行评测提示词");
    const first = await (await firstFrame).jsonValue();
    assert.match(await dialog.innerText(), /默认目录可能重叠/);
    const initialPrompt = await prompt.evaluate(bounds);
    await shot(page, id);
    await dialog.getByLabel("运行目录").selectOption("p");
    const isolated = await run.evaluate(bounds);
    const warning = await dialog.getByText(/创建失败不会回退到原目录/).evaluate(bounds);
    await shot(page, id + "-project");
    await prompt.fill("检查项目");
    await page.keyboard.press("Tab");
    const tabbed = await run.evaluate(bounds);
    await page.keyboard.press("Shift+Tab");
    const returned = await prompt.evaluate(bounds);
    const states = { first, initialPrompt, isolated, warning, tabbed, returned };
    writeMetrics(id, states);
    for (const [label, value] of Object.entries(states)) {
      assert.ok(value.fullyVisible, `${label} clipped: ${JSON.stringify(value)}`);
      assert.equal(value.scrollTop, 0, label);
    }
    assert.ok(tabbed.focused && returned.focused);
    assert.match(await dialog.innerText(), /仅包含已提交内容/);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await open.evaluate((node) => document.activeElement === node));
  });
}
