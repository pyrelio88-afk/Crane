import { app, BrowserWindow, Menu, Tray, nativeImage, nativeTheme, dialog, ipcMain, utilityProcess, shell, screen } from "electron";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, appendFileSync, chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import https from "node:https";
import { WebContentsViewManager, accountPartitionAllowed, botPartitionAllowed, botWebPreferences, createGoogleOAuthHandoff, decidePopup, googleOAuthMessage, hardenBotSession, identityProviderRefusal, importSessionCookies, isGoogleOAuthUrl, topLevelUrlAllowed } from "./bot-views.mjs";
import { PersistentPtyHost } from "./pty-host.mjs";
import { decideMountProxy } from "./proxy-policy.mjs";
import { applyDesktopGpuSwitches, glassFromGpuStatus } from "./gpu-policy.mjs";
import { redactLogText } from "./redact.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const displayName = "Crane";
const isSmokeTest = process.env.CRANE_DESKTOP_SMOKE_TEST === "1";
if (isSmokeTest && process.env.CRANE_HOME) {
  const smokeProfile = resolve(process.env.CRANE_HOME, "electron-smoke-profile");
  mkdirSync(smokeProfile, { recursive: true });
  app.setPath("userData", smokeProfile);
}
// Chromium flags must be set before ready (and preferably before taking the lock).
// On Linux hosts without /dev/dri this requests ANGLE SwiftShader so compositing
// can be *enabled* and CSS backdrop-filter can run. Solid fallback remains if
// gpu_compositing is still not enabled. CRANE_DESKTOP_GPU=off|hw|swiftshader.
const desktopGpuMode = applyDesktopGpuSwitches({ app });
const gotLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotLock) app.quit();

let win;
let tray;
let core;
let coreExitCode;
let coreLastError = "";
let coreStderrLines = [];
let coreStderrTail = "";
let coreStdoutTail = "";
let corePort;
let coreTls = false;
let desktopToken;
let phoneAccess = false;
let phoneTls = false;
let currentTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
let zoomFactor = 1.0;
const ptyHost = new PersistentPtyHost();
// Last-resort guard (B02): a stray async error in the main process is logged, never fatal for the whole app.
function reportRuntimeError(kind, err) {
  console.error(`[crane-desktop] ${kind} (app keeps running):`, redactLogText(String(err?.stack ?? err)));
}
process.on("uncaughtException", (err) => { reportRuntimeError("uncaught exception", err); });
process.on("unhandledRejection", (err) => { reportRuntimeError("unhandled rejection", err); });
const botViews = new WebContentsViewManager(() => win, {
  // Ask the user in the shell's permission bar; a missing window means "deny".
  promptPermission: (payload) => {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) throw new Error("no window");
    botViews.emitPermission(payload);
  },
  // "Always allow for this Bot" is stored by Core (listed and revocable in the Bot inspector).
  persistGrant: async (botId, origin, permissions) => {
    let stored;
    for (const permission of permissions) {
      stored = (await requestJSON(`/api/bots/${encodeURIComponent(botId)}/web-permissions`, "POST", desktopToken, { origin, permission }))?.permissions;
    }
    return stored;
  },
});
const NETWORK_MODES = new Set(["proxy", "system", "direct"]);
/** Core's description of a Bot's web session; every field is re-validated here (never trusted from the renderer). */
async function fetchBotWebSession(botId) {
  const data = await requestJSON(`/api/bots/${encodeURIComponent(botId)}/web-session`, "GET", desktopToken);
  const parsed = new URL(data?.url);
  const accountId = typeof data?.accountId === "string" ? data.accountId : undefined;
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password
      || !botPartitionAllowed(botId, data?.partition, accountId)
      || !NETWORK_MODES.has(data?.network)
      || (data.network === "proxy") !== (typeof data.proxyPath === "string")
      || (data.proxyPath !== undefined && !/^\/api\/(?:bots|bot-accounts)\/[\w.%~-]+\/proxy-acquire$/.test(data.proxyPath))) {
    throw new Error("invalid web session");
  }
  return { url: parsed.href, partition: data.partition, accountId, network: data.network, proxyPath: data.proxyPath,
    permissions: Array.isArray(data.permissions) ? data.permissions : [] };
}
/** Core's description of a pool account's sign-in surface; the partition is derived from the account id. */
async function fetchAccountLoginSession(accountId) {
  const data = await requestJSON(`/api/bot-accounts/${encodeURIComponent(accountId)}/login-session`, "GET", desktopToken);
  if (data?.accountId !== accountId || !accountPartitionAllowed(accountId, data?.partition)
      || !topLevelUrlAllowed(String(data?.loginUrl || "")) || data.loginUrl === "about:blank"
      || !NETWORK_MODES.has(data?.network) || (data.network === "proxy") !== (typeof data.proxyPath === "string")) {
    throw new Error("invalid account session");
  }
  return data;
}

const THEME_PALETTE = {
  light: { bg: "#FFFFFF", sideBg: "#F9F9FA", symbol: "#0D0D0D" },
  dark: { bg: "#000000", sideBg: "#000000", symbol: "#F5F5F7" },
};

let themePreference = "system";

function readInitialTheme(craneHome) {
  try {
    const raw = JSON.parse(readFileSync(join(craneHome, "settings.json"), "utf8"));
    const pref = raw?.values?.theme;
    if (pref === "dark" || pref === "light") {
      themePreference = pref;
      return pref;
    }
  } catch {}
  themePreference = "system";
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

function overlayForTheme(themeMode) {
  const pal = THEME_PALETTE[themeMode === "dark" ? "dark" : "light"];
  if (process.platform === "win32") {
    return { color: "#00000000", symbolColor: pal.symbol, height: 48 };
  }
  if (process.platform === "linux") {
    return { color: pal.bg, height: 48 };
  }
  return undefined;
}

function applyWindowTheme(themeMode, customColors) {
  currentTheme = themeMode === "dark" ? "dark" : "light";
  if (!win || win.isDestroyed()) return;
  const pal = THEME_PALETTE[currentTheme];
  const bg = typeof customColors?.bg === "string" && /^#[0-9a-f]{6}$/i.test(customColors.bg) ? customColors.bg : pal.bg;
  const sym = typeof customColors?.fg === "string" && /^#[0-9a-f]{6}$/i.test(customColors.fg) ? customColors.fg : pal.symbol;
  try { win.setBackgroundColor(bg); } catch {}
  try {
    if (process.platform === "win32") win.setTitleBarOverlay?.({ color: "#00000000", symbolColor: sym, height: 48 });
    else if (process.platform === "linux") win.setTitleBarOverlay?.({ color: bg, height: 48 });
  } catch {}
}
let quitting = false;
let allowQuit = false;
let restartingCore = false;
let home;
let logFile;

function log(line) {
  const safe = redactLogText(String(line ?? "")).replace(/[\r\n]+/g, " ").slice(0, 2000);
  try {
    mkdirSync(join(home, "state"), { recursive: true });
    appendFileSync(logFile, `${new Date().toISOString()} ${safe}\n`, { mode: 0o600 });
  } catch {}
}

function resourceRoot() {
  return app.isPackaged ? join(process.resourcesPath, "core") : resolve(here, "../..");
}

function coreScheme() {
  return coreTls ? "https" : "http";
}

function readLocalCertPem() {
  try {
    return readFileSync(join(home, "state", "tls", "cert.pem"), "utf8");
  } catch {
    return undefined;
  }
}

function normPem(pem) {
  return String(pem || "").replace(/\s+/g, "");
}

function requestJSON(path, method = "GET", token, body) {
  return new Promise((resolvePromise, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const useHttps = coreTls;
    const mod = useHttps ? https : http;
    const ca = useHttps ? readLocalCertPem() : undefined;
    const req = mod.request({
      hostname: "127.0.0.1",
      port: corePort,
      path,
      method,
      agent: false,
      ...(useHttps && ca ? { ca, rejectUnauthorized: true } : {}),
      headers: {
        host: `127.0.0.1:${corePort}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
        connection: "close",
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size <= 1_000_000) chunks.push(chunk);
        else req.destroy(new Error("response too large"));
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = {};
        try { data = JSON.parse(text); } catch {}
        if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
          return reject(new Error(data?.error || `Crane Core HTTP ${res.statusCode}`));
        }
        resolvePromise(data);
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("Crane Core request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function acquireDesktopProxy(path) {
  const owner = core;
  const token = desktopToken;
  if (!owner || !corePort || !token) throw new Error("core not ready");
  const proxy = await requestJSON(path, "POST", token, {});
  const release = () => {
    // An old bridge ID must never be released against the replacement Core.
    if (core !== owner || coreExitCode !== undefined || !proxy.id) return;
    return requestJSON("/api/proxy-bridge/release", "POST", token, { id: proxy.id })
      .catch(() => log("Bot proxy bridge release failed"));
  };
  return { proxy, release };
}

function extractCoreError(lines, tail = "") {
  const all = [...lines, tail]
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);
  if (!all.length) return "";
  const isFrameOrNoise = (line) =>
    /^at\s+/.test(line)
    || /^\^+$/.test(line)
    || /^Node\.js v\d/.test(line);
  const meaningful = all.filter((line) => !isFrameOrNoise(line));
  const picked = (meaningful.length ? meaningful[meaningful.length - 1] : all[0]);
  return redactLogText(picked).slice(0, 300);
}

function withLoopbackNoProxy(baseEnv) {
  const env = { ...baseEnv };
  const hasProxy = Object.keys(env).some((k) => /^(?:node_use_env_proxy|http_proxy|https_proxy|all_proxy)$/i.test(k) && env[k]);
  if (!hasProxy) return env;
  const loopback = ["localhost", "127.0.0.1", "::1"];
  const merge = (raw) => {
    const items = String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const host of loopback) {
      if (!items.some((x) => x.toLowerCase() === host)) items.push(host);
    }
    return items.join(",");
  };
  const existing = env.NO_PROXY ?? env.no_proxy ?? "";
  const merged = merge(existing);
  env.NO_PROXY = merged;
  if (Object.hasOwn(env, "no_proxy")) env.no_proxy = merged;
  return env;
}

async function waitForCore(child) {
  const stateFile = join(home, "state", "desktop.json");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !quitting) {
    if (coreExitCode !== undefined) {
      const extracted = coreLastError || extractCoreError(coreStderrLines, coreStderrTail);
      const detail = extracted ? `: ${extracted}` : "";
      throw new Error(`Crane Core stopped during startup (exit ${coreExitCode})${detail}`);
    }
    try {
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      if (Number.isInteger(state.port) && state.port > 0 && state.pid === child.pid) {
        corePort = state.port;
        await requestJSON("/api/ping");
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for Crane Core. See ~/.crane/state/desktop-app.log");
}

async function startCore() {
  home = process.env.CRANE_HOME || join(app.getPath("home"), ".crane");
  process.env.CRANE_HOME = home;
  currentTheme = readInitialTheme(home);
  logFile = join(home, "state", "desktop-app.log");
  mkdirSync(join(home, "state"), { recursive: true });
  try { chmodSync(logFile, 0o600); } catch {}
  const stateFile = join(home, "state", "desktop.json");
  let existing;
  try { existing = JSON.parse(readFileSync(stateFile, "utf8")); }
  catch (e) { if (e?.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e; }
  if (Number.isInteger(existing?.pid) && existing.pid > 0 && existing.pid !== process.pid) {
    let alive = true;
    try { process.kill(existing.pid, 0); }
    catch (e) { if (e?.code === "ESRCH") alive = false; else throw e; }
    if (alive) throw new Error("Another Crane desktop Core is already running for this home. Close it before starting this app.");
  }
  try { unlinkSync(stateFile); } catch (e) { if (e?.code !== "ENOENT") throw e; }

  coreExitCode = undefined;
  coreLastError = "";
  coreStderrLines = [];
  coreStderrTail = "";
  coreStdoutTail = "";
  coreTls = !!(phoneAccess && phoneTls);
  const root = resourceRoot();
  const bundled = join(root, "core-dist", "cli.mjs"), cli = existsSync(bundled) ? bundled : join(root, "src", "cli.ts"); // pre-bundled Core first
  if (!existsSync(cli)) throw new Error(`Missing Crane Core entry point: ${cli}`);
  const secret = randomBytes(32).toString("base64url");
  const childEnv = withLoopbackNoProxy({ ...process.env, CRANE_HOME: home, CRANE_DESKTOP_SECRET: secret });
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const serveArgs = ["serve", "--desktop", ...(phoneAccess ? ["--lan", ...(coreTls ? ["--tls"] : [])] : []), "--port", "7788"];
  core = utilityProcess.fork(cli, serveArgs, {
    cwd: root,
    env: childEnv,
    execArgv: cli === bundled ? ["--no-warnings"] : ["--experimental-strip-types", "--no-warnings"],
    serviceName: "Crane Core",
    stdio: "pipe",
  });
  core.stdout?.on("data", (b) => {
    const parts = (coreStdoutTail + b.toString()).split(/\r?\n/);
    coreStdoutTail = parts.pop() ?? "";
    for (const part of parts) {
      if (part.trim()) log(`core: ${part}`);
    }
  });
  core.stderr?.on("data", (b) => {
    const raw = b.toString();
    const parts = (coreStderrTail + raw).split(/\r?\n/);
    coreStderrTail = parts.pop() ?? "";
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed) {
        coreStderrLines.push(trimmed);
        log(`core!: ${part}`);
      }
    }
    if (coreStderrLines.length > 40) coreStderrLines = coreStderrLines.slice(-40);
    const extracted = extractCoreError(coreStderrLines, coreStderrTail);
    if (extracted) coreLastError = extracted;
  });
  core.on("error", (e) => {
    coreExitCode = 1;
    if (e?.message) coreLastError = redactLogText(String(e.message)).replace(/[\r\n]+/g, " ").trim().slice(0, 300);
    log(`core process error: ${e?.message ?? e}`);
  });
  core.on("exit", (code) => {
    if (coreStdoutTail.trim()) { log(`core: ${coreStdoutTail}`); coreStdoutTail = ""; }
    if (coreStderrTail.trim()) {
      coreStderrLines.push(coreStderrTail.trim());
      if (coreStderrLines.length > 40) coreStderrLines = coreStderrLines.slice(-40);
      const extracted = extractCoreError(coreStderrLines);
      if (extracted) coreLastError = extracted;
      log(`core!: ${coreStderrTail}`);
      coreStderrTail = "";
    }
    coreExitCode = code ?? 1;
    log(`core exited ${code}`);
    if (!quitting && !restartingCore && !isSmokeTest && win && !win.isDestroyed()) {
      void dialog.showMessageBox(win, { type: "error", title: "Crane stopped", message: "Crane Core stopped unexpectedly.", detail: `See ${logFile}` });
    }
  });
  await waitForCore(core);

  // Exchange the one-time secret locally. It never appears in a URL, command line, or log.
  const boot = await requestJSON("/api/desktop/bootstrap", "POST", undefined, { secret });
  if (typeof boot.token !== "string" || !boot.token.startsWith("crd_")) throw new Error("Crane Core returned an invalid desktop token");
  desktopToken = boot.token;
  const pairing = await requestJSON("/api/devices/pair", "POST", desktopToken, { local: true });
  if (typeof pairing.code !== "string") throw new Error("Crane Core did not create a local window pairing code");
  log(`ready on ${coreScheme()}://127.0.0.1:${corePort}/ (lan=${phoneAccess}, tls=${coreTls})`);
  return `${coreScheme()}://127.0.0.1:${corePort}/#pair=${encodeURIComponent(pairing.code)}`;
}

async function openWindow(url, show = true) {
  const pal = THEME_PALETTE[currentTheme];
  const iconCandidates = [
    join(here, ".generated", process.platform === "win32" ? "crane.ico" : "crane.png"),
    join(resourceRoot(), "ui", "dist", "icon.png"),
    join(resourceRoot(), "ui", "public", "icon.png"),
    join(resourceRoot(), "web", "icon.png"),
  ];
  const winIcon = iconCandidates.find((p) => existsSync(p));
  win = new BrowserWindow({
    width: 1340,
    height: 880,
    minWidth: 760,
    minHeight: 580,
    title: displayName,
    show: false,
    ...(winIcon ? { icon: winIcon } : {}),
    backgroundColor: pal.bg,
    autoHideMenuBar: true,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    ...(process.platform === "darwin" ? { trafficLightPosition: { x: 14, y: 15 } } : { titleBarOverlay: overlayForTheme(currentTheme) }),
    webPreferences: {
      preload: join(here, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: true,
    },
  });
  win.setMenuBarVisibility(false);
  const currentWindow = win;
  let lastRendererRecovery = -Infinity;
  currentWindow.webContents.on("did-start-navigation", (details) => {
    if (currentWindow === win && details.isMainFrame && !details.isSameDocument) botViews.windowClosed();
  });
  const reloadRenderer = async () => {
    if (quitting || currentWindow.isDestroyed() || !core || !corePort) return;
    try {
      await currentWindow.loadURL(`${coreScheme()}://127.0.0.1:${corePort}/`);
    } catch (error) {
      log(`renderer recovery navigation failed: ${error?.code ?? "unknown"}`);
    }
  };
  currentWindow.webContents.on("render-process-gone", (_event, details) => {
    if (quitting || currentWindow.isDestroyed() || details.reason === "clean-exit") return;
    botViews.hideAll();
    log(`renderer stopped: ${details.reason}`);
    const now = performance.now();
    if (now - lastRendererRecovery > 30_000) {
      lastRendererRecovery = now;
      void reloadRenderer();
    } else if (!isSmokeTest) {
      void dialog.showMessageBox(currentWindow, {
        type: "warning", title: displayName, message: "工作台界面连续中断。",
        detail: "本地 Core 会继续处理已启动的任务。可重新打开工作台查看结果。",
        buttons: ["重新打开", "稍后"], defaultId: 0, cancelId: 1,
      }).then(({ response }) => {
        if (response === 0) { lastRendererRecovery = performance.now(); return reloadRenderer(); }
        return undefined;
      }).catch(() => {});
    }
  });
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const mod = process.platform === "darwin" ? input.meta : input.control;
    if (input.key === "F11") {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    } else if (mod && !input.alt && (input.key === "=" || input.key === "+")) {
      event.preventDefault();
      zoomFactor = Math.min(2.0, Math.round((zoomFactor + 0.1) * 10) / 10);
      win.webContents.setZoomFactor(zoomFactor);
    } else if (mod && !input.alt && input.key === "-") {
      event.preventDefault();
      zoomFactor = Math.max(0.7, Math.round((zoomFactor - 0.1) * 10) / 10);
      win.webContents.setZoomFactor(zoomFactor);
    } else if (mod && !input.alt && input.key === "0") {
      event.preventDefault();
      zoomFactor = 1.0;
      win.webContents.setZoomFactor(1.0);
    } else if (mod && !input.shift && !input.alt && input.key.toLowerCase() === "r") {
      event.preventDefault();
      win.webContents.reload();
    }
  });
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https:\/\//i.test(target)) void shell.openExternal(target);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, target) => {
    const expected = `${coreScheme()}://127.0.0.1:${corePort}/`;
    if (!target.startsWith(expected)) {
      event.preventDefault();
      if (/^https:\/\//i.test(target)) void shell.openExternal(target);
    }
  });
  win.on("close", (event) => {
    if (!quitting && phoneAccess && tray) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    win = undefined;
    botViews.windowClosed();
  });
  await win.loadURL(url);
  if (show) win.show();
}

function showMainWindow() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function savePreferences() {
  const path = join(app.getPath("userData"), "desktop-preferences.json");
  mkdirSync(join(app.getPath("userData")), { recursive: true });
  writeFileSync(path, JSON.stringify({ phoneAccess, phoneTls }), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch {}
}

function loadPreferences() {
  const path = join(app.getPath("userData"), "desktop-preferences.json");
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    phoneAccess = parsed?.phoneAccess === true;
    phoneTls = phoneAccess && parsed?.phoneTls === true;
    return true;
  } catch {
    phoneAccess = false;
    phoneTls = false;
    return false;
  }
}

async function applyPhoneAccess(nextAccess, nextTls) {
  const prevAccess = phoneAccess, prevTls = phoneTls;
  phoneAccess = !!nextAccess;
  phoneTls = !!(phoneAccess && nextTls);
  savePreferences();
  refreshMenus();
  restartingCore = true;
  await stopCore();
  try {
    const url = await startCore();
    restartingCore = false;
    refreshMenus();
    if (win && !win.isDestroyed()) await win.loadURL(url);
    return { ok: true, phoneAccess, phoneTls, url, navigating: true };
  } catch (err) {
    restartingCore = true;
    await stopCore();
    phoneAccess = prevAccess;
    phoneTls = prevTls;
    savePreferences();
    try {
      const fallbackUrl = await startCore();
      if (win && !win.isDestroyed()) await win.loadURL(fallbackUrl);
    } catch {}
    restartingCore = false;
    refreshMenus();
    throw err;
  }
}

function refreshMenus() {
  const isMac = process.platform === "darwin";
  const phoneItems = [
    { label: "允许手机连接 (LAN / Tailscale)", type: "checkbox", checked: phoneAccess, click: () => void applyPhoneAccess(!phoneAccess, phoneTls).catch((e) => dialog.showErrorBox("Phone access", e?.message || String(e))) },
    { label: "手机连接加密 (HTTPS TLS)", type: "checkbox", enabled: phoneAccess, checked: phoneTls, click: () => void applyPhoneAccess(phoneAccess, !phoneTls).catch((e) => dialog.showErrorBox("HTTPS TLS", e?.message || String(e))) },
  ];
  if (isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: displayName, submenu: [{ role: "about" }, ...phoneItems, { type: "separator" }, { role: "quit" }] },
      { label: "Edit", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
      { label: "View", submenu: [{ role: "togglefullscreen" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "resetZoom" }] },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
  if (tray && !tray.isDestroyed()) {
    tray.setToolTip(phoneAccess ? `${displayName} (${coreTls ? "HTTPS LAN" : "LAN"} on :${corePort || 7788})` : `${displayName} (This computer only)`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `打开 ${displayName}`, click: () => showMainWindow() },
      { type: "separator" },
      ...phoneItems,
      { type: "separator" },
      { label: `退出 ${displayName}`, click: () => app.quit() },
    ]));
  }
}

function createTray() {
  try {
    const candidates = [
      join(here, ".generated", process.platform === "win32" ? "crane.ico" : "crane.png"),
      join(resourceRoot(), "ui", "dist", "icon.png"),
      join(resourceRoot(), "ui", "public", "icon.png"),
      join(resourceRoot(), "web", "icon.png"),
    ];
    const iconPath = candidates.find((p) => existsSync(p));
    if (!iconPath) return;
    const img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) return;
    tray = new Tray(img);
    tray.on("click", () => showMainWindow());
    refreshMenus();
  } catch (e) {
    log(`tray unavailable: ${e?.message ?? e}`);
  }
}

async function stopCore() {
  if (!core) return;
  const child = core;
  core = undefined;
  try { if (desktopToken && corePort) await requestJSON("/api/shutdown", "POST", desktopToken, {}); } catch (e) { log(`graceful shutdown: ${e.message}`); }
  const stopped = new Promise((resolvePromise) => {
    if (coreExitCode !== undefined) return resolvePromise();
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolvePromise(); }, 5000);
    child.once("exit", () => { clearTimeout(timer); resolvePromise(); });
  });
  await stopped;
  desktopToken = undefined;
}

app.on("certificate-error", (event, _webContents, url, _error, certificate, callback) => {
  if (coreTls && corePort && url.startsWith(`https://127.0.0.1:${corePort}/`)) {
    const localPem = readLocalCertPem();
    if (localPem && normPem(certificate?.data) === normPem(localPem)) {
      event.preventDefault();
      return callback(true);
    }
  }
  callback(false);
});

app.on("second-instance", () => showMainWindow());
app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && (!phoneAccess || !tray)) app.quit();
});
app.on("before-quit", (event) => {
  if (allowQuit) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  botViews.disposeAll();
  ptyHost.closeAll();
  void stopCore().finally(() => { allowQuit = true; app.quit(); });
});

app.on("login", (event, webContents, _request, authInfo, callback) => {
  botViews.handleAppLogin(event, webContents, authInfo, callback);
});

ipcMain.handle("crane-desktop:get-phone-access", () => ({ phoneAccess, phoneTls }));
ipcMain.handle("crane-desktop:set-phone-access", async (_event, raw) => applyPhoneAccess(!!raw?.phoneAccess, !!raw?.phoneTls));
ipcMain.handle("crane-desktop:set-theme", (_event, raw) => {
  if (raw?.preference === "system" || raw?.preference === "light" || raw?.preference === "dark") {
    themePreference = raw.preference;
  }
  applyWindowTheme(raw?.theme, raw);
  return { ok: true, theme: currentTheme, preference: themePreference };
});
nativeTheme.on("updated", () => {
  if (themePreference === "system") {
    applyWindowTheme(nativeTheme.shouldUseDarkColors ? "dark" : "light");
  }
});
/** Materials need compositing enabled. disabled_software stays solid; enabled (including SwiftShader GL) allows blur. */
function glassSupported() {
  try {
    return glassFromGpuStatus(app.getGPUFeatureStatus?.() ?? {});
  } catch { return true; }
}
ipcMain.handle("crane-desktop:get-window-env", () => {
  const bounds = win && !win.isDestroyed() ? win.getContentBounds() : undefined;
  const display = bounds ? screen.getDisplayMatching(bounds) : undefined;
  // Inspect actual Electron zoom, not the shortcut accumulator (native menu zoom may differ).
  const actualZoom = win && !win.isDestroyed() ? win.webContents.getZoomFactor() : zoomFactor;
  const gpu = app.getGPUFeatureStatus?.() ?? {};
  const metrics = { zoomFactor: actualZoom, contentBounds: bounds, displaySize: display?.size,
    displayScaleFactor: display?.scaleFactor, gpuCompositing: gpu.gpu_compositing,
    gpuMode: desktopGpuMode, gpuFeatureStatus: gpu, glass: glassSupported() };
  log(`DISPLAY_METRICS ${JSON.stringify(metrics)}`);
  return { ...metrics, platform: process.platform, titleBarHeight: 48,
    overlayRightInset: process.platform === "win32" || process.platform === "linux" ? 138 : 0, theme: currentTheme };
});
ipcMain.handle("crane-desktop:zoom", (_event, action) => {
  if (!win || win.isDestroyed()) return { zoomFactor };
  if (action === "in") zoomFactor = Math.min(2.0, Math.round((zoomFactor + 0.1) * 10) / 10);
  else if (action === "out") zoomFactor = Math.max(0.7, Math.round((zoomFactor - 0.1) * 10) / 10);
  else if (action === "reset") zoomFactor = 1.0;
  else if (typeof action === "number" && Number.isFinite(action)) zoomFactor = Math.max(0.7, Math.min(2.0, action));
  win.webContents.setZoomFactor(zoomFactor);
  return { zoomFactor };
});

// Bot Mode WebContentsView & Occlusion Guard IPC
ipcMain.handle("crane-desktop:set-overlay-count", (_event, count) => botViews.setOverlayCount(count));
ipcMain.handle("crane-desktop:bot-view-mount", async (_event, payload) => {
  const botId = payload?.botId;
  if (typeof botId !== "string" || !botId || !core || !desktopToken) return { ok: false };
  const owner = core;
  return botViews.mount({ botId, bounds: payload?.bounds, proxy: null }, undefined, async () => {
    try {
      let session;
      try { session = await fetchBotWebSession(botId); } catch {
        return { ok: false, blocked: true, reason: "无法确认原生网页的账号设置，请检查网页和代理配置后重试。" };
      }
      if (core !== owner) return { ok: false, blocked: true, reason: "本地 Core 正在重连，请稍后重试。" };
      const { url, partition, accountId, network, proxyPath, permissions } = session;
      // "system" / "direct" are the Bot's visible network choice; "proxy" always goes through the lease (fail-closed).
      return { url, partition, accountId, permissions, network: network === "proxy" ? undefined : network, acquireProxy: proxyPath ? async () => {
        // A configured proxy must be ready before we start the navigation.
        if (core !== owner || coreExitCode !== undefined) return { ok: false, blocked: true, reason: "本地 Core 正在重连，请稍后重试。" };
        let lease; let error;
        try { lease = await acquireDesktopProxy(proxyPath); } catch (problem) { error = problem; }
        const acquired = lease?.proxy;
        const decision = decideMountProxy({ proxyConfigured: true, acquired, error });
        return decision.action === "block"
          ? { ok: false, blocked: true, reason: decision.reason, release: lease?.release }
          : lease;
      } : undefined };
    } catch {
      return { ok: false, blocked: true, reason: "暂时无法打开原生网页，请检查账号、网址或代理后重试。" };
    }
  });
});
ipcMain.handle("crane-desktop:bot-view-bounds", (_event, bounds, botId) => ({ ok: botViews.setBounds(bounds, botId) }));
ipcMain.handle("crane-desktop:bot-view-hide", () => {
  botViews.hideAll();
  return { ok: true };
});
ipcMain.handle("crane-desktop:bot-view-navigate", (_event, { botId, url }) => ({ ok: botViews.navigate(botId, url) }));
ipcMain.handle("crane-desktop:bot-view-reload", (_event, botId) => ({ ok: botViews.reload(botId) }));
ipcMain.handle("crane-desktop:bot-view-history", (_event, { botId, direction }) => ({ ok: botViews.history(botId, direction) }));
ipcMain.handle("crane-desktop:bot-view-pin", (_event, { botId, ttlMs }) => ({ ok: botViews.pin(botId, ttlMs) }));
ipcMain.handle("crane-desktop:bot-view-hibernate", (_event, botId) => ({ ok: botViews.hibernate(botId) }));
ipcMain.handle("crane-desktop:bot-view-show-download", (_event, { botId, id } = {}) => {
  const target = typeof botId === "string" && typeof id === "string" ? botViews.downloadPath(botId, id) : null;
  if (!target || !existsSync(target)) return { ok: false };
  shell.showItemInFolder(target);
  return { ok: true };
});

// Per-Bot page permissions: the shell's permission bar answers, Core stores "always" grants.
ipcMain.handle("crane-desktop:bot-view-permission-respond", (_event, { id, decision } = {}) =>
  typeof id === "string" ? botViews.respondPermission(id, decision) : { ok: false });
ipcMain.handle("crane-desktop:bot-view-permission-pending", (_event, botId) =>
  typeof botId === "string" ? botViews.pendingPermissionsFor(botId) : []);
ipcMain.handle("crane-desktop:bot-view-permissions-refresh", async (_event, botId) => {
  if (typeof botId !== "string" || !botId || !core || !desktopToken) return { ok: false };
  try {
    const { permissions } = await requestJSON(`/api/bots/${encodeURIComponent(botId)}/web-permissions`, "GET", desktopToken);
    return { ok: botViews.updateGrants(botId, permissions) };
  } catch { return { ok: false }; }
});

// Sign-in recovery: one hop to the system default browser, then bring the session back into THIS
// Bot's partition only (pasted Cookie header / exported JSON). Never reads a browser profile.
ipcMain.handle("crane-desktop:bot-view-open-signin-external", async (_event, botId) => {
  if (typeof botId !== "string" || !botId || !core || !desktopToken) return { ok: false };
  try {
    const session = await fetchBotWebSession(botId);
    // The system browser does not go through this Bot's dedicated proxy: never hop for a proxied Bot.
    if (session.network === "proxy") return { ok: false, reason: "此 Bot 使用专用代理，系统浏览器不会经过它，所以不提供这一步。" };
    await shell.openExternal(session.url);
    return { ok: true };
  } catch { return { ok: false }; }
});
ipcMain.handle("crane-desktop:bot-view-import-session", async (_event, { botId, value } = {}) => {
  if (typeof botId !== "string" || !botId || typeof value !== "string" || !core || !desktopToken) return { ok: false, reason: "无效请求" };
  try {
    const target = await fetchBotWebSession(botId);
    const { session } = await import("electron");
    const ses = session.fromPartition(target.partition);
    if (!ses || ses === session.defaultSession || !hardenBotSession(ses)) return { ok: false, reason: "无法打开这个 Bot 的独立会话" };
    const result = await importSessionCookies(ses, value, target.url);
    if (!result.imported) return { ok: false, reason: "没有属于这个平台的 Cookie 可导入", ...result };
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.message && !/web session/.test(error.message) ? error.message : "导入失败" };
  }
});
ipcMain.handle("crane-desktop:bot-account-import-session", async (_event, { accountId, value } = {}) => {
  if (typeof accountId !== "string" || !accountId || typeof value !== "string" || !core || !desktopToken) return { ok: false, reason: "无效请求" };
  try {
    const target = await fetchAccountLoginSession(accountId);
    const { session } = await import("electron");
    const ses = session.fromPartition(target.partition);
    if (!ses || ses === session.defaultSession || !hardenBotSession(ses)) return { ok: false, reason: "无法打开这个账号的独立会话" };
    const result = await importSessionCookies(ses, value, target.loginUrl);
    return result.imported ? { ok: true, ...result } : { ok: false, reason: "没有属于这个平台的 Cookie 可导入", ...result };
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.message && !/account session/.test(error.message) ? error.message : "导入失败" };
  }
});

// Bot pool: sign a platform account in through the platform's own window, inside the account's own partition.
const botLoginWindows = new Map();
const botLoginRequests = new Set();
ipcMain.handle("crane-desktop:bot-account-login", async (_event, request = {}) => {
  // Only the account id (and a window title) come from the renderer. The partition, sign-in URL and
  // network are derived by Core from the account id, so account X can never open account Y's jar.
  const accountId = typeof request?.accountId === "string" ? request.accountId : "";
  const title = typeof request?.title === "string" ? request.title.slice(0, 80) : "";
  if (!accountId || !core || !desktopToken) return { ok: false, reason: "bad request" };
  let target;
  try { target = await fetchAccountLoginSession(accountId); } catch { return { ok: false, blocked: true, reason: "无法确认这个账号的登录设置，请稍后重试。" }; }
  const { partition, loginUrl: url } = target;
  const proxyConfigured = target.network === "proxy";
  if (botLoginRequests.has(partition)) {
    botLoginWindows.get(accountId)?.focus();
    return { ok: false, blocked: true, reason: "此账号已有正在进行的登录。" };
  }
  botLoginRequests.add(partition);
  const owner = core;
  let release;
  let loginWin;
  let signInRejected = "";
  let googleLogin;
  const handoffGoogle = createGoogleOAuthHandoff(shell);
  const googleLoginResult = (outcome) => ({ ok: true, signedIn: false, windowClosed: true, signInRejected: true, provider: "Google", reason: googleOAuthMessage(outcome) });
  const popups = new Set();
  try {
    const directGoogleLogin = handoffGoogle(url, proxyConfigured);
    if (directGoogleLogin) return googleLoginResult(await directGoogleLogin);
    const { session } = await import("electron");
    const ses = session.fromPartition(partition);
    if (!ses || ses === session.defaultSession || !hardenBotSession(ses)) {
      return { ok: false, blocked: true, reason: "无法为这个账号建立独立的登录会话，已停止打开。" };
    }
    let acquired = null; let error;
    if (proxyConfigured) {
      try {
        const lease = await acquireDesktopProxy(`/api/bot-accounts/${encodeURIComponent(accountId)}/proxy-acquire`);
        acquired = lease.proxy;
        release = lease.release;
      } catch (err) { error = err; }
    }
    const decision = decideMountProxy({ proxyConfigured, acquired, error });
    if (decision.action === "block") return { ok: false, blocked: true, reason: decision.reason };
    const current = () => owner && !quitting && core === owner;
    try {
      await botViews.configurePartitionProxy(ses, partition, acquired, current, proxyConfigured ? undefined : target.network);
    } catch {
      return { ok: false, blocked: true, reason: "无法为这个账号应用专用网络设置，已停止打开（不会改用系统代理）。" };
    }
    if (!current()) return { ok: false, blocked: true, reason: "Crane Core 已重启，请重新尝试登录。" };
    loginWin = new BrowserWindow({
      width: 1060, height: 740, minWidth: 680, minHeight: 480, parent: win && !win.isDestroyed() ? win : undefined,
      title: title || "登录平台账号", autoHideMenuBar: true, backgroundColor: "#ffffff",
      webPreferences: botWebPreferences(partition),
    });
    botLoginWindows.set(accountId, loginWin);
    botViews.setWebContentsProxy(loginWin.webContents, acquired, release);
    release = undefined;
    const externalOpened = new Map();
    const openExternalOnce = (targetUrl) => {
      const now = Date.now();
      const key = String(targetUrl);
      const prev = externalOpened.get(key) ?? 0;
      if (now - prev < 1500) return false;
      externalOpened.set(key, now);
      void shell.openExternal(targetUrl).catch(() => {});
      return true;
    };
    const handleGoogle = (targetUrl) => {
      const next = handoffGoogle(targetUrl, proxyConfigured);
      if (!next) return false;
      if (!googleLogin) {
        googleLogin = next;
        void next.then(() => {
          if (!loginWin.isDestroyed()) loginWin.close();
        });
      }
      return true;
    };
    const guardLoginContents = (contents, parent) => {
      contents.setWindowOpenHandler(({ url: next }) => {
        if (handleGoogle(next)) return { action: "deny" };
        let opener = "";
        try { opener = contents.getURL(); } catch {}
        const decision = decidePopup(next, opener, proxyConfigured);
        if (decision.action === "external") { openExternalOnce(decision.url); return { action: "deny" }; }
        // Non-Google OAuth / SSO popups stay in a hardened child window of the SAME account partition.
        return decision.action === "child"
          ? { action: "allow", overrideBrowserWindowOptions: { parent, autoHideMenuBar: true, ...(decision.auth ? { width: 560, height: 700, title: "登录" } : {}), webPreferences: botWebPreferences(partition) } }
          : { action: "deny" };
      });
      contents.on("did-navigate", (_event, next) => {
        const provider = identityProviderRefusal(next);
        if (!provider || signInRejected) return;
        // The IdP refused the embedded window: no UA spoofing. Close and let the pool offer recovery
        // (platform's own login, or system browser once + paste the session back into this account only).
        signInRejected = provider;
        setTimeout(() => { if (loginWin && !loginWin.isDestroyed()) loginWin.close(); }, 0);
      });
      const guard = (event, targetUrlArg) => {
        const targetUrl = event?.url ?? targetUrlArg;
        if (isGoogleOAuthUrl(targetUrl)) {
          event?.preventDefault?.();
          handleGoogle(targetUrl);
          return;
        }
        if (!topLevelUrlAllowed(targetUrl)) event.preventDefault();
      };
      contents.on("will-navigate", (event, targetUrlArg, _inPlace, isMainFrame) => {
        const main = event?.isMainFrame ?? isMainFrame ?? true;
        if (main) guard(event, targetUrlArg);
      });
      contents.on("will-redirect", (event, targetUrlArg, _inPlace, isMainFrame) => {
        const main = event?.isMainFrame ?? isMainFrame ?? true;
        if (main) guard(event, targetUrlArg);
      });
      contents.on("will-attach-webview", (event) => event.preventDefault());
      contents.on("did-create-window", (childWin) => {
        popups.add(childWin);
        childWin.once("closed", () => popups.delete(childWin));
        botViews.inheritWebContentsProxy(contents, childWin.webContents);
        guardLoginContents(childWin.webContents, childWin);
      });
    };
    guardLoginContents(loginWin.webContents, loginWin);
    // The sign-in window is not a download surface; Bot views own per-Bot download folders.
    const refuseLoginDownloads = (_event, item, owner) => {
      if (owner === loginWin?.webContents || [...popups].some((p) => !p.isDestroyed() && p.webContents === owner)) item.cancel();
    };
    ses.on("will-download", refuseLoginDownloads);
    loginWin.once("closed", () => ses.removeListener("will-download", refuseLoginDownloads));
    return await new Promise((resolveLogin) => {
      loginWin.on("closed", async () => {
        if (botLoginWindows.get(accountId) === loginWin) botLoginWindows.delete(accountId);
        if (googleLogin) return resolveLogin(googleLoginResult(await googleLogin));
        // Heuristic: the platform left cookies for its own host in this partition -> treat as signed in. The UI lets the user confirm/cancel.
        let host = "";
        try { host = new URL(url).hostname.split(".").slice(-2).join("."); } catch {}
        const cookies = await ses.cookies.get({}).catch(() => []);
        const signedIn = cookies.some((c) => String(c.domain || "").replace(/^\./, "").endsWith(host));
        resolveLogin(signInRejected
          ? { ok: true, signedIn: false, windowClosed: true, signInRejected: true, provider: signInRejected }
          : { ok: true, signedIn, windowClosed: true });
      });
      void loginWin.loadURL(url).catch(() => {});
    });
  } finally {
    for (const popup of popups) if (!popup.isDestroyed()) popup.destroy();
    botLoginRequests.delete(partition);
    botViews.releaseProxy(release);
    if (loginWin && !loginWin.isDestroyed()) loginWin.destroy();
  }
});

// Desktop-native PTY & port discovery helpers
ipcMain.handle("crane-desktop:pty-ensure", (_event, { id, opts }) => ptyHost.ensure(id, opts));
ipcMain.handle("crane-desktop:pty-write", (_event, { id, data }) => ({ ok: ptyHost.write(id, data) }));
ipcMain.handle("crane-desktop:pty-read", (_event, { id, sinceSeq }) => ptyHost.read(id, sinceSeq));
ipcMain.handle("crane-desktop:pty-kill", (_event, id) => ({ ok: ptyHost.kill(id) }));
ipcMain.handle("crane-desktop:pty-ports", () => ptyHost.discoverListeningPorts());
ipcMain.handle("crane-desktop:quit-app", () => {
  app.quit();
  return { ok: true };
});

if (gotLock) {
  app.whenReady().then(async () => {
    // Keep Electron's existing application identity and Chromium profile when updating the visible name.
    app.setName("Crane");
    loadPreferences();
    refreshMenus();
    if (!isSmokeTest) createTray();
    try {
      const startUrl = await startCore();
      refreshMenus();
      if (isSmokeTest) {
        const health = await requestJSON("/api/health", "GET", desktopToken);
        if (!health?.ok) throw new Error("Smoke health check failed");
        await openWindow(startUrl, false);
        if (process.env.CRANE_DESKTOP_VERIFY_RESUME === "1") {
          const { verifyRendererRecovery, verifyNativeViewLifecycle } = await import("./smoke-reconnect.mjs");
          await verifyRendererRecovery(win, (path, method = "GET", body) =>
            requestJSON(path, method, desktopToken, body), () => core?.pid);
          log("DESKTOP_RENDERER_RECOVERY_OK");
          log(`DESKTOP_NATIVE_LIFECYCLE_OK ${JSON.stringify(await verifyNativeViewLifecycle(botViews, () => app.getAppMetrics()))}`);
        }
        const rendererReady = await win.webContents.executeJavaScript(`(async () => {
          const wait = async (selector, condition = () => true) => {
            const end = Date.now() + 8000;
            while (Date.now() < end) {
              const node = document.querySelector(selector);
              if (node && condition(node)) return node;
              await new Promise((resolve) => setTimeout(resolve, 75));
            }
            throw new Error("Renderer timeout " + selector);
          };
          const checkNavigation = async () => {
            const toggle = await wait("#crane-nav-trigger");
            const mark = await wait(".crane-wordmark");
            const rect = toggle.getBoundingClientRect();
            if (document.querySelectorAll('.crane-sidebar-toggle[data-side="left"]').length !== 1 ||
              rect.top <= mark.getBoundingClientRect().bottom ||
              document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest("#crane-nav-trigger") !== toggle) {
              throw new Error("Renderer navigation toggle is duplicated, displaced or blocked");
            }
            const initial = toggle.getAttribute("aria-expanded");
            toggle.click();
            await wait("#crane-nav-trigger", (button) => button.getAttribute("aria-expanded") !== initial);
            toggle.click();
            await wait("#crane-nav-trigger", (button) => button.getAttribute("aria-expanded") === initial);
          };
          await wait('[data-shell="unified"]');
          await wait('.crane-navigation[aria-label="对话与项目"]');
          await checkNavigation();
          await wait('.crane-shell-search input[type="search"]');
          const sections = [...document.querySelectorAll(".crane-shell-section")].map((el) => el.getAttribute("data-section"));
          if (sections.join(",") !== "bot,code,room,loose") throw new Error("Unexpected shell sections: " + sections.join(","));
          const botHead = await wait('[data-section="bot"] .crane-shell-section-head');
          const botSlot = await wait('.crane-shell-slot[data-slot="bot"]');
          const initialSectionOpen = botHead.getAttribute("aria-expanded");
          botHead.click();
          await wait('[data-section="bot"] .crane-shell-section-head', (btn) => btn.getAttribute("aria-expanded") !== initialSectionOpen && botSlot.hidden === (initialSectionOpen === "true"));
          botHead.click();
          await wait('[data-section="bot"] .crane-shell-section-head', (btn) => btn.getAttribute("aria-expanded") === initialSectionOpen);
          const plusBtn = await wait('button.crane-shell-plus[aria-controls="crane-shell-plus-menu"]');
          plusBtn.click();
          const plusMenu = await wait('#crane-shell-plus-menu[role="menu"]');
          if (plusMenu.querySelectorAll('[role="menuitem"]').length < 3) throw new Error("Unexpected plus menu items");
          plusBtn.click();
          const settingsBtn = await wait('button.crane-shell-foot-main[aria-controls="crane-shell-settings-menu"]');
          settingsBtn.click();
          const settingsMenu = await wait('#crane-shell-settings-menu[role="menu"]');
          if (settingsMenu.querySelectorAll('[role="menuitem"]').length < 4) throw new Error("Unexpected settings menu items");
          settingsBtn.click();
          await wait('#crane-workbench-trigger.crane-sidebar-toggle[data-side="right"]');
          return Boolean(window.CraneDesktop?.isDesktopApp);
        })()`);
        if (!rendererReady) throw new Error("Smoke renderer/preload check failed");
        const result = `DESKTOP_SMOKE_OK port=${corePort} tls=${coreTls} renderer=unified-shell navigation=ok`;
        log(result);
        process.stdout.write(`${result}\n`);
        app.quit();
        return;
      }
      await openWindow(startUrl);
    } catch (e) {
      log(`startup failed: ${e?.stack ?? e}`);
      if (isSmokeTest) {
        process.stderr.write(`DESKTOP_SMOKE_FAIL ${e?.message ?? e}\n`);
        await stopCore();
        allowQuit = true;
        app.exit(1);
        return;
      }
      await dialog.showMessageBox({
        type: "error",
        title: `${displayName} could not start`,
        message: "Crane could not start its local Core.",
        detail: `${redactLogText(String(e?.message ?? e))}\n\nLog: ${logFile ?? "~/.crane/state/desktop-app.log"}`,
      });
      await stopCore();
      allowQuit = true;
      app.quit();
    }
  });
}
