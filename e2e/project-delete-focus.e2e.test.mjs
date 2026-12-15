import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchBrowser, startCore } from "./harness.mjs";

test("删除项目：双击后焦点随进度进入错误提示，重新统计后仍需明确确认", async (t) => {
  const core = await startCore();
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await core.stop(); }
  });
  browser = await launchBrowser();
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const id = "focus-test", primaryRepo = join(core.userHome, id);
  mkdirSync(primaryRepo);
  await core.api("/api/projects", { method: "POST", body: JSON.stringify({ id, name: "校对", primaryRepo }) });

  const target = core.base + "/api/projects/" + id;
  const pending = Promise.withResolvers();
  let deletes = 0, reads = 0;
  await page.route(target, async (route) => {
    if (route.request().method() === "DELETE" && ++deletes === 1) await pending.promise;
    return route.continue();
  });
  await page.route(target + "/contents", (route) => ++reads === 2
    ? route.fulfill({ status: 503, json: { error: "重读失败" } }) : route.continue());

  await page.goto(core.base);
  const opener = page.getByRole("button", { name: "删除项目 校对" });
  await page.locator(`[data-project="${id}"]`).hover();
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "删除项目" });
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const focused = (el) => el.evaluate((node) => node === document.activeElement);
  await dialog.getByText("项目内没有会话。").waitFor();
  await core.api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "新增校对", projectId: id, members: ["writer", "coder"] }) });
  try {
    // A second native pointerdown on a disabled button can focus <dialog> without firing click.
    await button("删除").dblclick({ delay: 12 });
    await dialog.getByText("正在删除…").waitFor();
    assert.ok(await focused(dialog.getByRole("status")));
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    assert.ok(await button("删除").isDisabled());
  } finally {
    pending.resolve();
  }
  await dialog.getByText(/重读失败/).waitFor();
  assert.ok(await focused(dialog.getByRole("alert")));
  assert.equal(await dialog.getByRole("button", { name: /删除/ }).count(), 0);
  // Also model a fast response placing Retry under the trailing press of the double-click.
  await button("重新统计").hover();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  assert.ok(await focused(dialog.getByRole("alert")));
  assert.equal(reads, 2);
  await page.keyboard.press("Tab");
  assert.ok(await focused(button("取消")));
  await page.keyboard.press("Tab");
  assert.ok(await focused(button("重新统计")));
  await page.keyboard.press("Enter");
  await dialog.getByText("新增校对").waitFor();
  assert.ok(await focused(dialog.getByRole("alert")));
  assert.ok(await button("确认删除").isEnabled());
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await focused(opener));
  assert.deepEqual([reads, deletes], [3, 1]);
});
