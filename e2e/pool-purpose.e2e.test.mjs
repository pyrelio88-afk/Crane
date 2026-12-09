// 统一号池用途在真实浏览器里的端到端验证：用户规则是添加 API 渠道 / CLI 账号时必须自己二选一「给 Code 用 / 给 Bot 用」。
// 两个选项都不默认选中；没选就点添加 → 选项旁出现提示、不发请求、号池里没有新渠道；选了才真的加进去，用途照选的锁定。
// Key 是合成占位值。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser, shot, startCore, SYNTHETIC_KEY } from "./harness.mjs";

let core, browser, page;
const requests = [];

before(async () => {
  core = await startCore();
  browser = await launchBrowser();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
  page.on("request", (r) => { if (r.method() === "POST" && /\/api\/(pool|provider-instances)$/.test(new URL(r.url()).pathname)) requests.push(new URL(r.url()).pathname); });
});

after(async () => {
  await browser?.close();
  await core?.stop();
});

const dialog = () => page.getByRole("dialog", { name: /算力舱/ });

test("添加 API 渠道：用途两项都不默认选中，没选不能提交并提示；选了「给 Bot 用」才加进去，用途是 Bot", async () => {
  await page.goto(core.base + "/");
  await page.getByText("设置", { exact: true }).first().waitFor();
  await page.keyboard.press("Control+u");
  await dialog().waitFor();
  await dialog().getByRole("tab", { name: /API 渠道/ }).click();
  const key = dialog().getByPlaceholder("API Key (sk-...)");
  const form = key.locator("xpath=ancestor::form");
  const code = form.getByRole("radio", { name: "给 Code 用" });
  const bot = form.getByRole("radio", { name: "给 Bot 用" });
  assert.equal(await code.isChecked(), false, "「给 Code 用」被默认选中了");
  assert.equal(await bot.isChecked(), false, "「给 Bot 用」被默认选中了");

  await key.fill(SYNTHETIC_KEY);
  await form.getByRole("button", { name: /添加 API 渠道/ }).click();
  await form.getByRole("alert").filter({ hasText: "请先选择用途：给 Code 用，还是给 Bot 用。" }).waitFor();
  await shot(page, "20-pool-purpose-required");
  assert.deepEqual(requests, [], "没选用途也发出了添加请求");
  assert.deepEqual((await core.api("/api/pool")).providers, []);

  await bot.check();
  assert.equal(await form.getByRole("alert").count(), 0, "选了用途后提示还在");
  await form.getByRole("button", { name: /添加 API 渠道/ }).click();
  await dialog().getByText("已添加到 API 渠道").waitFor();
  const pool = await core.api("/api/pool");
  assert.deepEqual(pool.providers.map((p) => p.purpose), ["bot"]);
  assert.equal(await bot.isChecked(), false, "加完以后上一次的用途还选着，下一条会被默认带上");
  assert.equal(await code.isChecked(), false);
});

test("新建 CLI 隔离账号：同样没选用途不能提交并提示，不发请求", async () => {
  await dialog().getByRole("tab", { name: /CLI 多账号/ }).click();
  const create = dialog().getByRole("button", { name: /新建隔离账号/ });
  const form = create.locator("xpath=ancestor::form");
  assert.equal(await form.getByRole("radio", { checked: true }).count(), 0, "CLI 账号的用途被默认选中了");
  const before = requests.length;
  await create.click();
  await form.getByRole("alert").filter({ hasText: "请先选择用途" }).waitFor();
  assert.equal(requests.length, before, "没选用途也发出了新建请求");
  assert.deepEqual((await core.api("/api/provider-instances")).instances, []);
  await page.keyboard.press("Escape");
});
