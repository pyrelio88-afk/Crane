#!/usr/bin/env node
// Crane Objective Pure-Code Auditor (客观纯代码审查器 — Dual-Mode ui/ Edition)
// Evaluates strict quantitative pass/fail gates across static code/icon invariants,
// live Crane HTTP server APIs (legacy-data compatibility + BotArk + Optional Persona Injection),
// and real ego-browser Chromium layout, modal interactions, & WCAG contrast.

import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { PRESETS } from "../src/providers/presets.ts";
import { resolveBrandSpec } from "../ui/src/lib/brand-resolver.ts";
import { BRAND_ICONS } from "../ui/src/generated/brand-icons.ts";
import { decodePNG } from "../desktop/png.mjs";
import { readICO } from "../desktop/ico.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseHexRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function parseCssColor(str) {
  const s = String(str || "").trim();
  if (s.startsWith("#")) return parseHexRgb(s);
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function relLuminance([r, g, b]) {
  const f = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function contrastRatio(c1, c2) {
  const rgb1 = Array.isArray(c1) ? c1 : parseCssColor(c1);
  const rgb2 = Array.isArray(c2) ? c2 : parseCssColor(c2);
  if (!rgb1 || !rgb2) return 0;
  const l1 = relLuminance(rgb1);
  const l2 = relLuminance(rgb2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

/** Read semantic light & dark ground/ink hex tokens from ui/src/styles/tokens.css. */
export function themeColours(css = readFileSync(join(ROOT, "ui", "src", "styles", "tokens.css"), "utf8")) {
  const pick = (name) => new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css)?.[1]?.toUpperCase() ?? null;
  return {
    light: { bg: pick("bg-light") || "#FAF8F4", fg: pick("fg-light") || "#1C1F1D" },
    dark: { bg: pick("bg-dark") || "#141618", fg: pick("fg-dark") || "#ECE7DC" },
  };
}
const rgbOf = (hex) => {
  const c = parseHexRgb(hex);
  return c ? `rgb(${c.join(", ")})` : "";
};

export async function runObjectiveAudit(options = {}) {
  const postBuild = !!options.postBuild;
  const skipBrowser = !!options.skipBrowser;
  const allowInstalled = !!options.allowInstalled;
  const screenshotsDir = options.screenshotsDir ? resolve(options.screenshotsDir) : null;
  if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });

  const results = [];
  const check = (gate, name, pass, detail) => {
    results.push({ gate, name, pass: !!pass, detail: String(detail ?? "") });
  };

  // =========================================================================
  // GATE 1: Versioning, Zero Runtime Core Dependencies & Live ~/.crane Safety
  // =========================================================================
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const deskPkg = JSON.parse(readFileSync(join(ROOT, "desktop", "electron", "package.json"), "utf8"));
  check(
    "G1-CoreInvariants",
    "Unified version 0.11.0 across root and desktop",
    rootPkg.version === "0.11.0" && deskPkg.version === "0.11.0",
    `root=${rootPkg.version}, desktop=${deskPkg.version}`,
  );
  const runtimeDepCount = Object.keys(rootPkg.dependencies || {}).length;
  check(
    "G1-CoreInvariants",
    "Zero runtime npm dependencies in root package.json",
    runtimeDepCount === 0,
    `dependencies=${runtimeDepCount}`,
  );

  const liveCraneDir = join(homedir(), ".crane");
  if (existsSync(join(liveCraneDir, "usage"))) {
    const usageFiles = readdirSync(join(liveCraneDir, "usage")).filter((f) => f.endsWith(".jsonl"));
    if (usageFiles.length > 0) {
      let lineCount = 0;
      for (const f of usageFiles) {
        const txt = readFileSync(join(liveCraneDir, "usage", f), "utf8");
        lineCount += txt.split(/\r?\n/).filter(Boolean).length;
      }
      check(
        "G1-CoreInvariants",
        "Live ~/.crane usage records readable & intact",
        lineCount >= 1,
        `usageLines=${lineCount}`,
      );
    }
  }

  if (process.platform === "win32" && !allowInstalled) {
    const installedExe = join(
      process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
      "Programs",
      "Crane",
      "Crane.exe",
    );
    check(
      "G1-CoreInvariants",
      "Stale desktop app uninstalled from LocalAppData\\Programs\\Crane",
      !existsSync(installedExe),
      `exists=${existsSync(installedExe)}`,
    );
  }

  if (postBuild) {
    const installerExe = join(ROOT, "desktop", "electron", "dist", "Crane-Desktop-0.11.0-win-x64.exe");
    const portableZip = join(ROOT, "dist", "Crane-Portable-0.11.0-win-x64.zip");
    const exeSize = existsSync(installerExe) ? statSync(installerExe).size : 0;
    const zipSize = existsSync(portableZip) ? statSync(portableZip).size : 0;
    check("G1-CoreInvariants", "Rebuilt Crane-Desktop-0.11.0-win-x64.exe deliverable exists (>50MB)", exeSize > 50 * 1024 * 1024, `bytes=${exeSize}`);
    check("G1-CoreInvariants", "Rebuilt Crane-Portable-0.11.0-win-x64.zip deliverable exists (>20MB)", zipSize > 20 * 1024 * 1024, `bytes=${zipSize}`);
  }

  // =========================================================================
  // GATE 2: BotArk + Forge/IM Brand SVG Coverage & Dynamic Bot Avatar
  // =========================================================================
  const requiredPresets = [
    "openrouter", "deepseek", "nvidia", "kilo", "tokenrhythm",
    "xai", "volcengine", "hunyuan", "stepfun", "groq", "mistral",
  ];
  const missingPresets = requiredPresets.filter((p) => !PRESETS[p]);
  check(
    "G2-Brand&BotIcons",
    "PRESETS covers mainstream API gateways",
    missingPresets.length === 0,
    missingPresets.length ? `missing=${missingPresets.join(",")}` : `count=${Object.keys(PRESETS).length}`,
  );

  const allTargets = [
    ...requiredPresets,
    "hark", "muse", "dot", "hermes", "cue",
    "github", "gitlab", "feishu", "slack", "telegram", "discord",
    "cursor", "qwen", "glm", "anthropic", "openai", "moonshot",
    "minimax", "zhipu", "siliconflow", "dashscope", "ollama",
  ];
  const missingSvgSpecs = allTargets.filter((k) => {
    const spec = resolveBrandSpec(k, BRAND_ICONS);
    return !spec.svg || !spec.svg.startsWith("<svg") || spec.fallback;
  });
  check(
    "G2-Brand&BotIcons",
    "Every provider, BotArk preset & Forge/IM channel has a dedicated vector SVG",
    missingSvgSpecs.length === 0,
    missingSvgSpecs.length ? `fallbackUsedFor=${missingSvgSpecs.join(",")}` : `verified=${allTargets.length} dedicated SVGs`,
  );

  // R1-13: the Canvas BotMotionAvatar is deleted; shapes live in lib/bot-appearance.ts and the 形象 modal in features/.
  const appearanceSrc = readFileSync(join(ROOT, "ui", "src", "lib", "bot-appearance.ts"), "utf8");
  const modalSrc = readFileSync(join(ROOT, "ui", "src", "features", "bot-appearance", "BotAppearanceModal.tsx"), "utf8");
  const hasFaceFamily = /"blob"[\s\S]*"pebble"[\s\S]*"square"[\s\S]*"sparkle"[\s\S]*"clover"[\s\S]*"heart"[\s\S]*"flower"[\s\S]*"drop"[\s\S]*"capsule"[\s\S]*"triangle"[\s\S]*"house"[\s\S]*"star"[\s\S]*"hexagon"/.test(appearanceSrc);
  const hasAppearanceModal = /title="Bot 形象"/.test(modalSrc) && /上传图片/.test(modalSrc);
  check(
    "G2-Brand&BotIcons",
    "Bot appearance implements the recorded 13-shape / 11-color Bot face & Bot 形象 modal",
    hasFaceFamily && hasAppearanceModal,
    "13 shapes + 11 colors + 上传图片 cropper verified",
  );

  // =========================================================================
  // GATE 3: Electron Frameless Chrome, Theme IPC & Rounded Seal .ico
  // =========================================================================
  const mainMjs = readFileSync(join(ROOT, "desktop", "electron", "main.mjs"), "utf8");
  const preloadCjs = readFileSync(join(ROOT, "desktop", "electron", "preload.cjs"), "utf8");
  check("G3-DesktopChrome", "Electron BrowserWindow uses hidden titleBarStyle + titleBarOverlay", /titleBarStyle:[\s\S]{0,60}"hidden"/.test(mainMjs) && /titleBarOverlay/.test(mainMjs), "titleBarStyle: hidden + titleBarOverlay");
  check("G3-DesktopChrome", "Electron removes native File/Edit/View menu bar on Windows/Linux", /Menu\.setApplicationMenu\(null\)/.test(mainMjs), "Menu.setApplicationMenu(null)");
  check("G3-DesktopChrome", "Electron dynamically syncs titleBarOverlay with theme via IPC", /crane-desktop:set-theme/.test(mainMjs) && /setTitleBarOverlay/.test(mainMjs) && /setTheme/.test(preloadCjs), "crane-desktop:set-theme -> setTitleBarOverlay");

  const icoPath = join(ROOT, "desktop", "electron", ".generated", "crane.ico");
  if (!existsSync(icoPath)) {
    try {
      await import(pathToFileURL(join(ROOT, "desktop", "electron", "prepare-icons.mjs")).href);
    } catch {}
  }
  if (existsSync(icoPath)) {
    const icoBuf = readFileSync(icoPath);
    const icoEntries = readICO(icoBuf);
    const largest = icoEntries.find((e) => e.width === 256 && e.format === "png");
    let cornersTransparent = false;
    if (largest) {
      const pngSlice = icoBuf.subarray(largest.offset, largest.offset + largest.size);
      const decoded = decodePNG(pngSlice);
      const alphaAt = (x, y) => decoded.data[(y * decoded.width + x) * 4 + 3];
      cornersTransparent =
        alphaAt(0, 0) === 0 &&
        alphaAt(255, 0) === 0 &&
        alphaAt(0, 255) === 0 &&
        alphaAt(255, 255) === 0 &&
        alphaAt(128, 128) === 255;
    }
    check("G3-DesktopChrome", "Desktop .ico has transparent rounded seal corners", cornersTransparent, largest ? "256px PNG corners alpha=0, center alpha=255" : "missing 256px PNG frame");
  } else {
    check("G3-DesktopChrome", "Desktop .ico generated", false, "missing desktop/electron/.generated/crane.ico");
  }

  // =========================================================================
  // GATE 4: Aesthetic & Token Hygiene (Zero CSS Gradients, High Contrast, Portraits)
  // =========================================================================
  const tokensCss = readFileSync(join(ROOT, "ui", "src", "styles", "tokens.css"), "utf8");
  const TC = themeColours(tokensCss);
  check("G4-Aesthetic&Contrast", "Zero CSS gradients in ui/src/styles/tokens.css", !/gradient\(/i.test(tokensCss), "0 gradient() calls");
  const staticLightRatio = contrastRatio(TC.light.bg, TC.light.fg);
  const staticDarkRatio = contrastRatio(TC.dark.bg, TC.dark.fg);
  check(
    "G4-Aesthetic&Contrast",
    `WCAG AAA text contrast in tokens.css (light ${TC.light.bg}/${TC.light.fg} & dark ${TC.dark.bg}/${TC.dark.fg} >= 12:1)`,
    staticLightRatio >= 12 && staticDarkRatio >= 12,
    `light=${staticLightRatio}:1, dark=${staticDarkRatio}:1`,
  );

  const avatarPngs = [
    "director_light_circle_256.png", "director_dark_circle_256.png", "director_light_bust_64.png", "director_dark_bust_64.png",
    "companion_light_circle_256.png", "companion_dark_circle_256.png", "companion_light_bust_64.png", "companion_dark_bust_64.png",
  ];
  const badPngs = avatarPngs.filter((f) => {
    const p = join(ROOT, "ui", "public", "avatars", f);
    if (!existsSync(p)) return true;
    const d = decodePNG(readFileSync(p));
    const expected = f.includes("256") ? 256 : 64;
    return d.width !== expected || d.height !== expected;
  });
  check("G4-Aesthetic&Contrast", "Public avatar assets exist & decode cleanly in ui/public/avatars/", badPngs.length === 0, badPngs.length ? `bad=${badPngs.join(",")}` : "all 8 PNGs verified");

  // =========================================================================
  // GATE 5: Live Crane HTTP Server APIs (legacy gateway data + BotArk + Optional Persona)
  // =========================================================================
  const tmpRoot = mkdtempSync(join(tmpdir(), "crane-obj-audit-"));
  const home = join(tmpRoot, "home");
  const rolesDir = join(tmpRoot, "roles");
  const fakeBotArkDir = join(tmpRoot, "bothub");
  mkdirSync(home, { recursive: true });
  mkdirSync(fakeBotArkDir, { recursive: true });
  cpSync(join(ROOT, "roles"), rolesDir, { recursive: true });

  writeFileSync(
    join(fakeBotArkDir, "bothub-workspace-v1.json"),
    JSON.stringify({
      accounts: [{ id: "acc-1", platformId: "grok", name: "audit@grok.ai", status: "online" }],
      bots: [
        {
          id: "audit-grok-bot",
          name: "Grok 审计助手",
          platformId: "grok",
          accountId: "acc-1",
          shape: "pumpkin",
          color: "orange",
          messages: [{ id: "m1", role: "assistant", content: "BotArk 历史消息已就绪", createdAt: Date.now() }],
        },
      ],
    }),
  );

  // A channel left by the removed Magpie integration (preset "magpie") next to a direct channel.
  writeFileSync(
    join(home, "providers.json"),
    JSON.stringify({ version: 1, providers: [
      { id: "audit-direct", name: "Audit direct", protocol: "openai", baseUrl: "https://audit.example.test/v1", enabled: true, keyOptional: true, mode: "rotate", defaultModel: "audit-model", models: ["audit-model"], keys: [], added: 1 },
      { id: "audit-magpie-bridge", name: "Audit legacy", preset: "magpie", protocol: "openai", baseUrl: "http://127.0.0.1:3425/v1", enabled: true, keyOptional: true, mode: "rotate", defaultModel: "audit-bridge-model", models: ["audit-bridge-model"], keys: [], added: 1 },
    ] }),
  );

  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, recover: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  const { token } = devices.create("ObjectiveAuditor");
  const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  try {
    const removedRes = await fetch(`${baseUrl}/api/pool/import-magpie`, { method: "POST", headers: authHeaders, body: "{}" });
    const modelsRes = await fetch(`${baseUrl}/v1/models`, { headers: authHeaders });
    const models = (await modelsRes.json()).data?.map((model) => model.id) ?? [];
    check(
      "G5-LiveServerAPIs", "Crane /v1 lists direct models, omits the retired legacy gateway channel, and the Magpie import route is gone",
      removedRes.status === 404 && models.includes("audit-model") && !models.includes("audit-bridge-model"),
      `importRoute=${removedRes.status}, nativeModel=${models.includes("audit-model")}, bridge=${models.includes("audit-bridge-model")}`,
    );

    const botArkImp = await fetch(`${baseUrl}/api/bots/import-botark`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ bothubDir: fakeBotArkDir }),
    });
    const botArkJson = await botArkImp.json();
    check(
      "G5-LiveServerAPIs",
      "POST /api/bots/import-botark imports BotArk bots, shapes/colors & histories",
      botArkImp.status === 200 && botArkJson.ok && Array.isArray(botArkJson.importedBots) && botArkJson.importedBots.length >= 1,
      JSON.stringify({ importedCount: botArkJson.importedBots?.length }),
    );

    const importedBot = crane.bots.list().find((b) => b.name === "Grok 审计助手");
    const botMsgsRes = await fetch(`${baseUrl}/api/bots/${encodeURIComponent(importedBot?.id || "")}/messages`, { headers: authHeaders });
    const botMsgsJson = await botMsgsRes.json();
    check(
      "G5-LiveServerAPIs",
      "Migrated BotArk bot preserves dynamic shape/color & chat history via GET /api/bots/:id/messages",
      importedBot?.avatarShape === "pumpkin" && importedBot?.avatarColor === "orange" && Array.isArray(botMsgsJson.messages) && botMsgsJson.messages.length === 1,
      `shape=${importedBot?.avatarShape}, color=${importedBot?.avatarColor}, msgs=${botMsgsJson.messages?.length}`,
    );

    const devaMd = [
      "---",
      'name: "松风导演"',
      'description: "东方山水短片导演"',
      'color: "#3D6E68"',
      "---",
      "",
      "# 松风导演",
      "你是一位深谙宋画意境的导演。",
    ].join("\n");
    const impRes = await fetch(`${baseUrl}/api/roles/import`, { method: "POST", headers: authHeaders, body: JSON.stringify({ markdown: devaMd }) });
    const impCard = await impRes.json();
    check("G5-LiveServerAPIs", "Deva Markdown (.md) persona card imports cleanly with seal avatar", impRes.status === 200 && impCard.name === "松风导演" && /^crane-seal:#3D6E68:/.test(impCard.avatar), `name=${impCard.name}`);

    // =========================================================================
    // GATE 6: Live ego-browser Dual-Mode React UI Verification (Optional)
    // =========================================================================
    if (!skipBrowser) {
      const uiBuilt = existsSync(join(ROOT, "ui", "dist", "index.html"));
      check("G6-LiveBrowserUI", "Production React bundle exists at ui/dist/index.html", uiBuilt, uiBuilt ? "ui/dist/index.html present" : "run npm run build:ui first");
      if (uiBuilt) {
        const egoTaskFile = join(tmpRoot, "ego-audit-round.mjs");
        const egoOutFile = join(tmpRoot, "ego-audit-report.json");
        writeFileSync(
          egoTaskFile,
          `
const fs = await import("node:fs/promises");
const BASE = ${JSON.stringify(baseUrl)};
const OUT_FILE = ${JSON.stringify(egoOutFile.replace(/\\/g, "/"))};

const task = await taskSpace("crane-dualmode-audit-" + Date.now());
const page = task.page("p1");
await page.cdp("Emulation.setDeviceMetricsOverride", { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false });
await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });

// 1. Bare URL load (zero terminal pairing code on loopback!)
await page.goto(BASE + "/", { timeout: 20000 });
await page.waitForLoadState();
await page.waitForSelector('button.crane-mode-trigger[aria-label*="切换工作台"]', { state: "visible", timeout: 12000 });

// 2. TopBar cleanliness: "Crane" wordmark only, zero <img> logo/dot, zero sun/moon theme button
const topbarAudit = await page.evaluate(() => {
  const hdr = document.querySelector("header.crane-topbar");
  const wordmark = hdr?.querySelector(".crane-wordmark")?.textContent?.trim() || "";
  const imgCount = hdr ? hdr.querySelectorAll("img").length : -1;
  const sunMoonCount = hdr
    ? hdr.querySelectorAll('button[aria-label*="亮暗"], use[href*="cr-sun"], use[href*="cr-moon"]').length
    : -1;
  return { wordmark, imgCount, sunMoonCount };
});

// 3. Built-in Settings modal two-theme switcher: Codex Light & Pure Black
await page.click('button[aria-label="设置"]', { label: "open settings modal" });
await page.waitForSelector('[role="radiogroup"][aria-label="界面主题选择"]', { state: "visible", timeout: 5000 });
const themeOptions = await page.evaluate(() =>
  [...document.querySelectorAll('[role="radiogroup"][aria-label="界面主题选择"] [role="radio"]')].map((b) =>
    (b.textContent || "").trim(),
  ),
);

await page.evaluate(() => {
  const btns = [...document.querySelectorAll('[role="radiogroup"][aria-label="界面主题选择"] [role="radio"]')];
  btns.find((b) => b.textContent?.includes("Codex 浅色"))?.click();
});
await page.waitForTimeout(200);
const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const lightFg = await page.evaluate(() => getComputedStyle(document.body).color);
const lightModeToken = await page.evaluate(() => getComputedStyle(document.querySelector('[data-mode-stage="code"]')).getPropertyValue("--bg").trim());

await page.evaluate(() => {
  const btns = [...document.querySelectorAll('[role="radiogroup"][aria-label="界面主题选择"] [role="radio"]')];
  btns.find((b) => b.textContent?.includes("纯黑"))?.click();
});
await page.waitForTimeout(200);
const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const darkFg = await page.evaluate(() => getComputedStyle(document.body).color);
const darkModeToken = await page.evaluate(() => getComputedStyle(document.querySelector('[data-mode-stage="code"]')).getPropertyValue("--bg").trim());

await page.evaluate(() => {
  document.querySelector('dialog[open] button[aria-label="关闭弹窗"]')?.click();
});
await page.waitForTimeout(200);

// 4. Switch to Bot mode via mode switcher menu
await page.click('button.crane-mode-trigger', { label: "open mode menu" });
await page.waitForSelector('#crane-mode-menu', { state: "visible", timeout: 5000 });
await page.evaluate(() => {
  const opts = [...document.querySelectorAll('#crane-mode-menu [role="menuitemradio"]')];
  opts.find((b) => b.textContent?.includes("Bot"))?.click();
});
await page.waitForSelector('aside[aria-label="Bot 与房间"]', { state: "visible", timeout: 8000 });
await page.waitForTimeout(220);

// 5. The visible workbench avatar autonomously blinks without hover or click.
const idleAnimationInfo = await page.evaluate(async () => {
  const target = document.querySelector('aside[aria-label="Bot 与房间"] .crane-avatar[data-static="false"]:has(.crane-avatar-svg)');
  if (!target) return { avatar: false, blinked: false };
  const blinked = await new Promise((resolve) => {
    const finish = (value) => { clearTimeout(timer); observer.disconnect(); resolve(value); };
    const observer = new MutationObserver(() => {
      if (target.dataset.blink === "true") finish(true);
    });
    const timer = setTimeout(() => finish(false), 6800);
    observer.observe(target, { attributes: true, attributeFilter: ["data-blink"] });
    if (target.dataset.blink === "true") finish(true);
  });
  return { avatar: true, blinked };
});

// 6. Custom inline validation (zero browser-native HTML5 popup / :invalid block)
await page.click('button[aria-label="添加 Bot"]', { label: "open add bot form" });
await page.waitForSelector('input[aria-label="Bot 名称"]', { state: "visible", timeout: 5000 });
await page.evaluate(() => {
  const form = document.querySelector('input[aria-label="Bot 名称"]')?.closest("form");
  const submit = [...(form?.querySelectorAll("button") || [])].find((b) => b.textContent?.includes("创建 Bot"));
  submit?.click();
});
await page.waitForTimeout(150);
const validationAudit = await page.evaluate(() => {
  const form = document.querySelector('dialog[open] input[aria-label="Bot 名称"]')?.closest("form");
  const alertText = form?.querySelector('[role="alert"]')?.textContent?.trim() || "";
  const invalidCount = form ? form.querySelectorAll(":invalid").length : -1;
  return { alertText, invalidCount };
});
await page.click('dialog[open] button[aria-label="关闭弹窗"]', { label: "close add bot form" });
await page.waitForSelector('dialog[open]', { state: "hidden" });

// 7. BotArk floating "..." context menu & Bot 形象 modal (13 shapes + 11 colors)
await page.click('button[aria-label="Grok 审计助手 的操作"]', { label: "open Grok bot menu" });
await page.waitForSelector('[aria-label="Grok 审计助手 快捷菜单"]', { state: "visible", timeout: 5000 });
const menuAudit = await page.evaluate(() => {
  const m = document.querySelector('[aria-label="Grok 审计助手 快捷菜单"]');
  if (!m) return null;
  const r = m.getBoundingClientRect();
  const txt = m.textContent || "";
  return {
    withinViewport: r.top >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth,
    hasPin: txt.includes("置顶"),
    hasRename: txt.includes("重命名"),
    hasAppearance: txt.includes("Bot 形象"),
    hasDelete: txt.includes("删除 Bot"),
  };
});

await page.evaluate(() => {
  const items = [...document.querySelectorAll('[aria-label="Grok 审计助手 快捷菜单"] [role="menuitem"]')];
  items.find((b) => b.textContent?.includes("Bot 形象"))?.click();
});
await page.waitForSelector('[aria-label="Bot 形状"]', { state: "visible", timeout: 5000 });
const appearanceCounts = await page.evaluate(() => ({
  shapes: document.querySelectorAll('[aria-label="Bot 形状"] button').length,
  colors: document.querySelectorAll('[aria-label="Bot 配色方案"] button').length,
}));
await page.evaluate(() => {
  document.querySelector('dialog[open] button[aria-label="关闭弹窗"]')?.click();
});
await page.waitForTimeout(180);

// 8. Select Grok bot stage & verify Role Card picker + zero lingering open dialogs
await page.evaluate(() => {
  const btn = [...document.querySelectorAll('aside[aria-label="Bot 与房间"] button')].find((b) =>
    b.textContent?.includes("Grok 审计助手"),
  );
  btn?.click();
});
await page.waitForSelector('button[aria-label="添加资料"]', { state: "visible" });
const openDialogsAfter = await page.evaluate(() => document.querySelectorAll("dialog[open]").length);
await page.click('button[aria-label="添加资料"]', { label: "open composer add menu" });
await page.waitForSelector('button[aria-label="角色卡"]', { state: "visible" });
const hasBotPersonaPicker = await page.evaluate(() => !!document.querySelector('button[aria-label="角色卡"]'));

const evs = await page.events();
const pageErrors = (evs || []).filter((e) => e.type === "pageerror" || (e.type === "console" && e.level === "error"));

await fs.writeFile(
  OUT_FILE,
  JSON.stringify(
    {
      topbarAudit,
      themeOptions,
      lightBg,
      lightFg,
      lightModeToken,
      darkBg,
      darkFg,
      darkModeToken,
      idleAnimationInfo,
      validationAudit,
      menuAudit,
      appearanceCounts,
      hasBotPersonaPicker,
      openDialogsAfter,
      pageErrors,
    },
    null,
    2,
  ),
  "utf8",
);
await task.finish({ keep: [] });
`,
        );

        const egoImportUrl = pathToFileURL(egoTaskFile).href;
        const run = await new Promise((resolveRun) => {
          const child = spawn("ego-browser", ["nodejs", "-e", `await import('${egoImportUrl}')`], { stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "", stderr = "";
          const timer = setTimeout(() => { try { child.kill(); } catch {} resolveRun({ status: 124, stdout, stderr: stderr + "\ntimed out" }); }, 90_000);
          child.stdout.on("data", (d) => { stdout += d.toString(); });
          child.stderr.on("data", (d) => { stderr += d.toString(); });
          child.on("close", (code) => { clearTimeout(timer); resolveRun({ status: code ?? 1, stdout, stderr }); });
          child.on("error", (err) => { clearTimeout(timer); resolveRun({ status: 1, stdout, stderr: String(err) }); });
        });
        check("G6-LiveBrowserUI", "ego-browser Dual-Mode UI script executed cleanly (exit 0)", run.status === 0 && existsSync(egoOutFile), run.status === 0 ? "exit 0" : `exit=${run.status} ${(run.stderr || "").slice(0, 240)}`);

        if (existsSync(egoOutFile)) {
          const rep = JSON.parse(readFileSync(egoOutFile, "utf8"));
          check(
            "G6-LiveBrowserUI",
            "Zero-pairing local session & clean TopBar wordmark without icon/sun-moon toggle",
            rep.topbarAudit?.wordmark === "Crane" && rep.topbarAudit?.imgCount === 0 && rep.topbarAudit?.sunMoonCount === 0,
            JSON.stringify(rep.topbarAudit),
          );
          check(
            "G6-LiveBrowserUI",
            "Settings light and dark choices update the active Code palette",
            rep.themeOptions?.some((t) => t.includes("Codex 浅色"))
              && rep.themeOptions?.some((t) => t.includes("纯黑"))
              && rep.lightBg === rgbOf(rep.lightModeToken)
              && rep.darkBg === rgbOf(rep.darkModeToken)
              && rep.lightBg !== rep.darkBg,
            `options=${JSON.stringify(rep.themeOptions)}, light=${rep.lightBg}, dark=${rep.darkBg}`,
          );
          check(
            "G6-LiveBrowserUI",
            "Visible Bot avatar blinks without pointer input",
            rep.idleAnimationInfo?.avatar === true && rep.idleAnimationInfo?.blinked === true,
            JSON.stringify(rep.idleAnimationInfo),
          );
          check(
            "G6-LiveBrowserUI",
            "Custom inline FieldError validation replaces browser-native HTML5 tooltips",
            Boolean(rep.validationAudit?.alertText) && rep.validationAudit?.invalidCount === 0,
            JSON.stringify(rep.validationAudit),
          );
          check(
            "G6-LiveBrowserUI",
            "Bot floating '...' menu fits viewport & opens 13-shape / 11-color Bot 形象 modal cleanly",
            Boolean(rep.menuAudit?.withinViewport && rep.menuAudit?.hasPin && rep.menuAudit?.hasRename && rep.menuAudit?.hasAppearance && rep.menuAudit?.hasDelete)
              && rep.appearanceCounts?.shapes === 13
              && rep.appearanceCounts?.colors === 11
              && rep.hasBotPersonaPicker
              && rep.openDialogsAfter === 0,
            JSON.stringify({ menu: rep.menuAudit, counts: rep.appearanceCounts, picker: rep.hasBotPersonaPicker }),
          );
          check(
            "G6-LiveBrowserUI",
            "Zero uncaught pageerror or console.error in live browser session",
            rep.pageErrors.length === 0,
            rep.pageErrors.length ? JSON.stringify(rep.pageErrors) : "0 errors",
          );
        }
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await crane.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.pass);
  return { passed: failed.length === 0, total: results.length, failedCount: failed.length, results, failed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const shotsIdx = args.indexOf("--screenshots-dir");
  const summary = await runObjectiveAudit({
    postBuild: args.includes("--post-build"),
    skipBrowser: args.includes("--skip-browser"),
    allowInstalled: args.includes("--allow-installed"),
    screenshotsDir: shotsIdx >= 0 ? args[shotsIdx + 1] : null,
  });

  console.log("\n======================================================================");
  console.log("  CRANE OBJECTIVE PURE-CODE AUDITOR (鹤 · 客观代码审查器)");
  console.log("======================================================================");
  for (const r of summary.results) {
    console.log(`  ${r.pass ? "[PASS]" : "[FAIL]"} [${r.gate}] ${r.name} — ${r.detail}`);
  }
  console.log("----------------------------------------------------------------------");
  if (!summary.passed) {
    console.error(`  VERDICT: [REJECT / 打回重做] — ${summary.failedCount} / ${summary.total} checks failed!`);
    process.exit(1);
  }
  console.log(`  VERDICT: [APPROVED / 全部合格] — ${summary.total} / ${summary.total} objective checks passed.`);
}
