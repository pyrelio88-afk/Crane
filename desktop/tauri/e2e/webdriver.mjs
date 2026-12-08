#!/usr/bin/env node
// WebDriver check of the Tauri shell through tauri-driver (CI on Linux with WebKitWebDriver under xvfb,
// and on Windows with msedgedriver). macOS has no WebDriver for WKWebView; smoke.mjs covers it there.
//
//   node desktop/tauri/e2e/webdriver.mjs <crane-desktop binary> [<msedgedriver.exe>]
//
// Drives the real main window: it must reach the Core page, draw the unified shell, expose
// window.CraneDesktop, and reach Core over loopback; then quitApp() through the bridge must close the
// app and stop Core. Plain W3C WebDriver over fetch, no client library.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [app, nativeDriver] = process.argv.slice(2);
if (!app || !existsSync(app)) {
  console.error(`usage: webdriver.mjs <crane-desktop binary> [<msedgedriver>] (not found: ${app ?? "(none)"})`);
  process.exit(2);
}
const PORT = 4444;
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail: String(detail ?? "").slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };

async function wd(method, path, body, ms = 60_000) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(ms),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data?.value ?? data).slice(0, 300)}`);
  return data.value;
}

const home = mkdtempSync(join(tmpdir(), "crane-tauri-wd-"));
const driverArgs = ["--port", String(PORT), ...(nativeDriver ? ["--native-driver", nativeDriver] : [])];
const driver = spawn("tauri-driver", driverArgs, { env: { ...process.env, CRANE_HOME: home }, stdio: ["ignore", "inherit", "inherit"] });
let session = "";
let corePid = 0;
try {
  for (let i = 0; i < 60; i++) {
    try { await wd("GET", "/status"); break; } catch { await sleep(500); }
  }
  // Creating the session starts the app; the native driver waits for its WebView, so allow a cold start.
  session = (await wd("POST", "/session", { capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: app } } } }, 180_000)).sessionId;
  check("tauri-driver 会话建立 / WebDriver session", Boolean(session), session);

  let url = "";
  for (let i = 0; i < 240 && !url.startsWith("http://127.0.0.1:"); i++) {
    url = String(await wd("GET", `/session/${session}/url`).catch(() => ""));
    if (!url.startsWith("http://127.0.0.1:")) await sleep(500);
  }
  check("主窗口进入 Core 页面 / main window on the Core page", /^http:\/\/127\.0\.0\.1:\d+\//.test(url), url.replace(/#pair=.*/, "#pair=…"));

  let probe = null;
  for (let i = 0; i < 120; i++) {
    probe = await wd("POST", `/session/${session}/execute/sync`, {
      script: "const d=window.CraneDesktop;return {ui:!!document.querySelector('[data-shell=\"unified\"]'),type:typeof d,shell:d&&d.shell,desktop:!!(d&&d.isDesktopApp)}",
      args: [],
    }).catch(() => null);
    if (probe?.ui) break;
    await sleep(500);
  }
  check("主界面已加载 / main UI drawn", probe?.ui === true, JSON.stringify(probe));
  check("window.CraneDesktop 存在 / bridge present", probe?.type === "object" && probe?.desktop === true && probe?.shell === "tauri", JSON.stringify(probe));

  const pingStatus = await wd("POST", `/session/${session}/execute/async`, {
    script: "const done=arguments[arguments.length-1];fetch('/api/ping',{cache:'no-store'}).then(r=>done(r.status),e=>done(String(e)))",
    args: [],
  }).catch((e) => String(e));
  check("页面经回环访问 Core / page reaches Core", pingStatus === 200, pingStatus);

  const state = JSON.parse(readFileSync(join(home, "state", "desktop.json"), "utf8"));
  corePid = Number(state.pid) || 0;
  check("Core 握手（desktop.json 与 pid）/ Core handshake", corePid > 0 && alive(corePid), `core pid=${corePid}`);

  // quitApp goes through the bridge and the normal quit path; the session ends with the app.
  await wd("POST", `/session/${session}/execute/sync`, { script: "setTimeout(()=>window.CraneDesktop.quitApp(),100);return true", args: [] }).catch(() => {});
  let gone = false;
  for (let i = 0; i < 75 && !gone; i++) { gone = corePid > 0 && !alive(corePid); if (!gone) await sleep(200); }
  check("quitApp 后 Core 进程不残留 / Core gone after quitApp", gone, `pid=${corePid}`);
} catch (e) {
  check("WebDriver 流程 / WebDriver flow", false, e?.message ?? e);
  // Did the app start at all, and did its Core? (The app writes these under CRANE_HOME.)
  const read = (f) => { try { return readFileSync(join(home, "state", f), "utf8"); } catch { return `(no ${f})`; } };
  console.log(`--- desktop.json: ${read("desktop.json")}\n--- desktop-app.log (tail)\n${read("desktop-app.log").split("\n").slice(-30).join("\n")}`);
} finally {
  if (session) await wd("DELETE", `/session/${session}`).catch(() => {});
  driver.kill();
  if (corePid && alive(corePid)) { try { process.kill(corePid, "SIGKILL"); } catch {} }
  try { rmSync(home, { recursive: true, force: true }); } catch {}
}

const md = [`### Tauri WebDriver (${process.platform})`, "", "| | check | detail |", "|---|---|---|",
  ...results.map((r) => `| ${r.ok ? "✅" : "❌"} | ${r.name} | ${r.detail.replace(/\|/g, "\\|")} |`), ""].join("\n");
// The summary file may not be writable from a de-elevated process (Windows WebDriver step); the log has it too.
if (process.env.GITHUB_STEP_SUMMARY) { try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`); } catch { console.log(md); } }
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `E2E_WEBDRIVER_FAIL ${failed}` : "E2E_WEBDRIVER_OK");
process.exit(failed ? 1 : 0);
