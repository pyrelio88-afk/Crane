// UX 第 2 批在真实浏览器里的端到端验证：首次启动三步引导 + 一键导入 Claude Code / Codex 已有配置。
// Core 的用户目录是临时目录，里面放合成的 ~/.claude/settings.json 和 ~/.codex/config.toml；
// Codex 那一项指向本地假模型，所以导入后能真的发出第一条消息、走完三步。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, sendMessage, shot, startCore, writeMetrics } from "./harness.mjs";
import { startFakeModel } from "./fake-model.mjs";

const CLAUDE_KEY = "sk-ant-e2e-synthetic-claude-7001";
const CODEX_KEY = "sk-e2e-synthetic-codex-7002";
let model, core, browser, page;
const metrics = {};
const guide = () => page.getByRole("complementary", { name: "新手引导" });

before(async () => {
  model = await startFakeModel();
  core = await startCore({
    seedUserHome: (dir) => {
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: CLAUDE_KEY, ANTHROPIC_BASE_URL: "https://claude-relay.example.test" } }));
      mkdirSync(join(dir, ".codex"), { recursive: true });
      writeFileSync(join(dir, ".codex", "config.toml"), `model_provider = "custom"\nmodel = "e2e-model"\n\n[model_providers.custom]\nname = "custom"\nbase_url = "${model.url}"\nwire_api = "chat"\nexperimental_bearer_token = "${CODEX_KEY}"\n`);
    },
  });
  browser = await launchBrowser();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
});

after(async () => {
  writeMetrics("ux2", metrics);
  await browser?.close();
  await core?.stop();
  await model?.close();
});

test("新安装：三步引导出现，进度可见", async () => {
  await page.goto(core.base + "/");
  await guide().waitFor();
  assert.equal(await guide().getByRole("progressbar").getAttribute("aria-valuenow"), "0");
  await guide().getByText("还剩 3 步").waitFor();
  await shot(page, "10-first-run-guide");
});

test("一键导入：先预览（只显示 Key 末 4 位），只导入勾选项，Key 不出现在页面和 Crane 的日志里", async () => {
  await guide().getByRole("button", { name: "导入已有配置" }).click();
  const dialog = page.getByRole("dialog", { name: /导入已有配置/ });
  await dialog.getByText("Claude Code 导入").waitFor();
  await dialog.getByText("Codex 导入").waitFor();
  await dialog.getByText(/•••• 7001/).waitFor();
  await dialog.getByText(/•••• 7002/).waitFor();
  const html = await page.content();
  assert.ok(!html.includes(CLAUDE_KEY) && !html.includes(CODEX_KEY), "预览页面里出现了完整 Key");
  await shot(page, "11-import-preview");
  await dialog.getByRole("checkbox", { name: "Claude Code 导入" }).uncheck(); // 只导入能连上的 Codex 那一项
  await dialog.getByRole("button", { name: "导入所选（1）" }).click();
  await dialog.getByText("已导入 1 项").waitFor();
  await shot(page, "12-import-done");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  const pool = await core.api("/api/pool");
  assert.deepEqual(pool.providers.map((p) => [p.name, p.protocol, p.defaultModel]), [["Codex 导入", "openai", "e2e-model"]]);
  assert.deepEqual(pool.providers.map((p) => p.purpose), ["code"], "一键导入的本机配置应归 Code（用户规则）");
  assert.ok(!JSON.stringify(pool).includes(CODEX_KEY));
  await guide().getByText("还剩 2 步").waitFor({ timeout: 10_000 });
  assert.equal(await guide().getByRole("progressbar").getAttribute("aria-valuenow"), "1");
});

test("走完三步：导入的渠道真的能用，引导显示完成，之后不再出现", async () => {
  const sid = (await core.api("/api/roles/coder/sessions", { method: "POST", body: JSON.stringify({ greet: false }) })).id;
  await guide().getByText("还剩 1 步").waitFor({ timeout: 10_000 });
  await sendMessage(core, "coder", sid, "第一条消息");
  await guide().getByText("三步都完成了").waitFor({ timeout: 10_000 });
  await shot(page, "13-first-run-complete");
  await guide().getByRole("button", { name: "完成" }).click();
  await guide().waitFor({ state: "detached" });
  await page.reload();
  await page.getByText("设置", { exact: true }).first().waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await guide().count(), 0, "完成后刷新又出现了引导");
  const events = await core.api(`/api/roles/coder/sessions/${sid}/events?stream=0&since=0&limit=50`);
  assert.ok(events.events.some((e) => e.type === "assistant" && /第一条消息/.test(e.text ?? "")), "导入的渠道没有真正回复");
});

test("Key 只在 Crane 的密钥库里：日志、审计、状态文件、Core 输出都没有", async () => {
  const leaks = [];
  const scan = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (p === core.userHome || name === "secrets") continue;
      if (statSync(p).isDirectory()) scan(p);
      else if (statSync(p).size < 5_000_000) { const t = readFileSync(p, "utf8"); if (t.includes(CODEX_KEY) || t.includes(CLAUDE_KEY)) leaks.push(p.slice(core.home.length)); }
    }
  };
  scan(core.home);
  assert.deepEqual(leaks, []);
  assert.ok(!core.log().includes(CODEX_KEY) && !core.log().includes(CLAUDE_KEY));
  metrics.keyLeakFiles = leaks.length;
});

test("360px 浅色和深色：空导入可重试，开启 API 渠道不经过网关", async () => {
  const empty = await startCore();
  try {
    for (const colorScheme of ["light", "dark"]) {
      const view = await browser.newPage({ viewport: { width: 360, height: 640 }, colorScheme, reducedMotion: "reduce" });
      try {
        const forbidden = [];
        let scans = 0;
        view.on("request", (req) => {
          const path = new URL(req.url()).pathname;
          if (req.method() === "GET" && path === "/api/import/local-configs") scans++;
          if (req.method() !== "GET" && (path.includes("gateway") || path === "/api/import/local-configs")) forbidden.push(path);
        });
        await view.goto(empty.base);
        const firstRun = view.getByRole("complementary", { name: "新手引导" });
        await firstRun.getByRole("button", { name: "API 渠道", exact: true }).waitFor();
        await firstRun.getByRole("button", { name: "原生账号", exact: true }).waitFor();
        await firstRun.getByRole("button", { name: "导入已有配置" }).click();
        const preview = view.getByRole("dialog", { name: "导入已有配置" });
        await preview.getByText("没有找到可导入的配置。").waitFor();
        await preview.getByRole("button", { name: "重新查找" }).press("Enter");
        await preview.getByText("没有找到可导入的配置。").waitFor();
        assert.equal(scans, 2);
        assert.equal(await preview.getByRole("status").evaluate((el) => document.activeElement === el), true);
        await preview.getByRole("button", { name: "添加 API 渠道" }).press("Enter");
        const pool = view.getByRole("dialog", { name: /算力舱/ });
        const formSubmit = pool.getByRole("button", { name: "添加 API 渠道", exact: true });
        await formSubmit.waitFor();
        assert.equal(await pool.getByRole("tab", { name: /API 渠道/ }).getAttribute("aria-selected"), "true");
        const tabs = pool.getByRole("tablist");
        assert.equal(await tabs.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
        for (const tab of await tabs.getByRole("tab").all()) {
          const visibleLabel = (await tab.innerText()).trim();
          assert.ok((await tab.getAttribute("aria-label"))?.includes(visibleLabel), visibleLabel);
        }
        assert.equal(await formSubmit.evaluate((el) => {
          const purpose = el.closest("form")?.querySelector("fieldset");
          return Boolean(purpose && purpose.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        }), true);
        assert.deepEqual(forbidden, []);
        assert.equal(await view.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        await shot(view, `16-empty-import-to-api-${colorScheme}`);
      } finally {
        await view.close();
      }
    }
  } finally {
    await empty.stop();
  }
});
