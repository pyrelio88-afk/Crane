import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchBrowser, startCore } from "./harness.mjs";

// An enabled button behind a receipt is still "visible" to a locator. Check the
// actual hit targets, including the draft that kept focus during the late reply.
test("删除甲项目后，恢复入口和甲会话的发送失败提示不遮挡乙会话的编辑与发送", async (t) => {
  const core = await startCore();
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await core.stop(); }
  });
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  const api = (path, data, method = "POST") => core.api("/api/" + path, { method, body: JSON.stringify(data) });
  const threads = new Map();
  for (const [id, name] of [["a", "甲项目"], ["b", "乙项目"]]) {
    const primaryRepo = join(core.userHome, id);
    mkdirSync(primaryRepo);
    await api("projects", { id, name, primaryRepo });
    const session = await api("roles/coder/sessions", { projectId: id, worktree: false, greet: false });
    const path = "roles/coder/sessions/" + session.id;
    await api(path, { title: name + "草案" }, "PATCH");
    threads.set(id, path);
  }
  const nav = page.locator("#crane-nav-trigger");
  const row = (id) => page.locator(`[data-project="${id}"]`);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const editor = page.getByRole("textbox", { name: "开发指令" });
  const openThread = async (id, title) => {
    await nav.tap();
    const toggle = row(id).locator(".crane-sb-project-toggle");
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.tap();
    await row(id).getByText(title, { exact: true }).tap();
    await page.getByRole("heading", { name: title, exact: true }).first().waitFor();
  };
  const reachable = async () => {
    for (const target of [nav, editor, button("附件和文件"), button("发送"), button("恢复")]) {
      assert.ok(await target.isEnabled(), String(target));
      assert.ok(await target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), String(target));
    }
  };
  await page.goto(core.base);
  await button("跳过引导").tap();
  await openThread("a", "甲项目草案");
  const endpoint = core.base + "/api/" + threads.get("a") + "/messages";
  const release = Promise.withResolvers();
  await page.route(endpoint, async (route) => {
    if (await release.promise) await route.continue();
    else await route.abort();
  });
  try {
    await editor.fill("尚未送达的甲稿");
    await Promise.all([page.waitForRequest(endpoint), button("发送").tap()]);
    await openThread("b", "乙项目草案");
    await editor.fill("乙稿不变");
    await nav.tap();
    await row("a").locator(".crane-sb-project-delete").tap();
    await page.locator("dialog[open]").getByText(/1 个会话/).waitFor();
    await button("删除").tap();
    await button("恢复").waitFor();
    await reachable();
    await editor.tap();
    const response = page.waitForResponse(endpoint);
    release.resolve(true);
    assert.equal((await response).status(), 410);
    const refusal = page.locator('.crane-toast[data-tone="error"][role="status"]');
    await refusal.waitFor();
    assert.equal(await refusal.count(), 1);
    assert.equal(await editor.inputValue(), "乙稿不变");
    assert.ok(await editor.evaluate((el) => document.activeElement === el));
    await reachable();
    await page.keyboard.press("Tab");
    assert.ok(await button("附件和文件").evaluate((el) => document.activeElement === el));
    await refusal.waitFor({ state: "hidden" });
    await reachable();
    await button("恢复").tap();
    await page.locator(".crane-toast").filter({ hasText: "已恢复项目" }).waitFor();
    assert.equal(await editor.inputValue(), "乙稿不变");
  } finally {
    release.resolve(false);
  }
});
