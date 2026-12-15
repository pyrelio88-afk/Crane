import assert from "node:assert/strict";
import { test } from "node:test";
import { launchBrowser, startCore } from "./harness.mjs";

test("Bot 长草稿从宽屏缩至横向短屏，顶栏、输入和发送仍可同时操作", async (t) => {
  const core = await startCore({ env: { PATH: "", CRANE_NO_TERMINAL: "1" } });
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { await core.stop(); }
  });
  const name = "小鹤" + "LongUnbrokenName".repeat(3);
  await core.api("/api/bots", { method: "POST", body: JSON.stringify({ name, transport: "native" }) });
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", serviceWorkers: "block" });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === core.base ? route.continue() : route.abort());
  const button = (name) => page.getByRole("button", { name, exact: true });
  const editor = page.getByRole("textbox", { name: "Bot 消息" });
  const send = button("发送 Bot 消息");
  const drawer = button("切换右侧工作台抽屉");
  await page.goto(core.base);
  await button("跳过引导").click();
  await page.getByTestId("unified-sidebar").getByRole("button", { name, exact: true }).click();
  await editor.waitFor();
  if (await drawer.getAttribute("aria-expanded") === "true") await drawer.click();
  const draft = "长草稿ABCDEFGHIJK0123456789".repeat(42);
  await editor.fill(draft);

  // A clipped control still passes isVisible(); focusing it first also scrolls
  // overflow:hidden ancestors and masks the off-screen send button.
  async function check() {
    for (const item of [button("编辑 Bot 头像"), editor, send]) {
      assert.ok(await item.isEnabled());
      assert.ok(await item.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return [r.top + 3, r.bottom - 3].every((y) => el.contains(document.elementFromPoint(r.x + r.width / 2, y)));
      }), String(item) + " " + JSON.stringify(page.viewportSize()));
    }
    assert.equal(await editor.inputValue(), draft);
    assert.ok(await editor.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth + 1));
  }

  for (const [width, height] of [[360, 225], [320, 160], [640, 240], [280, 480], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await check();
    await editor.press("Control+End");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.ok(await send.evaluate((el) => document.activeElement === el));
    await check();
    await editor.press("Control+Home");
  }
});
