#!/usr/bin/env node
// Real-window smoke test for the Tauri shell (CI: .github/workflows/tauri.yml, all three platforms).
//
//   node desktop/tauri/e2e/smoke.mjs <path to the built crane-desktop binary>
//
// 1. Starts the app with CRANE_DESKTOP_SMOKE_TEST=1 on a fresh CRANE_HOME. The shell itself (src/smoke.rs)
//    waits for the Core handshake and the main page, checks window.CraneDesktop, creates a webview Bot for a
//    local test page, mounts it through CraneDesktop.botView.mount, waits for it to load, writes
//    state/desktop-smoke.json and quits the normal way.
// 2. Checks that result, that the test page was really fetched by the WebView, and that Core is gone after quit.
// 3. Starts the app again normally, kills the shell process outright and checks whether Core went with it
//    (required on Windows, where a job object ties Core to the shell; recorded only on macOS / Linux).
// On Linux run it under xvfb-run. Prints a table and appends it to $GITHUB_STEP_SUMMARY; exits 1 on a failed check.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const app = process.argv[2];
if (!app || !existsSync(app)) {
  console.error(`usage: smoke.mjs <crane-desktop binary> (not found: ${app ?? "(none)"})`);
  process.exit(2);
}
const isWindows = process.platform === "win32";
const results = [];
const check = (name, ok, detail = "", required = true) => {
  results.push({ name, ok: Boolean(ok), detail: String(detail ?? "").slice(0, 300), required });
  console.log(`${ok ? "PASS" : required ? "FAIL" : "INFO"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};
async function goneWithin(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await sleep(200);
  }
  return !alive(pid);
}
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const ping = (port) => new Promise((resolve) => {
  const req = request({ host: "127.0.0.1", port, path: "/api/ping", timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on("error", () => resolve(false));
  req.on("timeout", () => { req.destroy(); resolve(false); });
  req.end();
});

// A page for the Bot webview. Only a real browser engine fetches it (the shell itself never does).
const hits = [];
const pageServer = createServer((req, res) => {
  hits.push({ path: req.url, ua: String(req.headers["user-agent"] ?? "") });
  if (req.url === "/favicon.ico") { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end("<!doctype html><title>Crane E2E Bot</title><h1>Crane E2E Bot page</h1>");
});
await new Promise((r) => pageServer.listen(0, "127.0.0.1", r));
const botUrl = `http://127.0.0.1:${pageServer.address().port}/bot`;

function launch(home, extraEnv) {
  const child = spawn(app, [], {
    env: { ...process.env, CRANE_HOME: home, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (b) => { out += b; });
  child.stderr.on("data", (b) => { out += b; });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => out };
}
const logTail = (home) => { try { return readFileSync(join(home, "state", "desktop-app.log"), "utf8").split("\n").slice(-25).join("\n"); } catch { return "(no desktop-app.log)"; } };

// ---------------------------------------------------------------- 1. smoke run
const home1 = mkdtempSync(join(tmpdir(), "crane-tauri-e2e-"));
const run = launch(home1, { CRANE_DESKTOP_SMOKE_TEST: "1", CRANE_DESKTOP_SMOKE_BOT_URL: botUrl });
const timeout = sleep(300_000).then(() => "timeout");
const outcome = await Promise.race([run.exited, timeout]);
if (outcome === "timeout") run.child.kill("SIGKILL");
const smoke = readJson(join(home1, "state", "desktop-smoke.json"));
check("应用在时限内自行退出 / app quit by itself", outcome !== "timeout", outcome === "timeout" ? "timed out after 300 s" : `exit ${outcome.code ?? outcome.signal}`);
check("退出码 0 / exit code 0", outcome !== "timeout" && outcome.code === 0, outcome?.code);
check("冒烟结果已写出 / smoke result written", Boolean(smoke), smoke ? "" : run.output().slice(-500));
const core = smoke?.core ?? {};
const page = smoke?.page ?? {};
const bot = smoke?.bot ?? {};
check("Core 握手成功（桌面令牌、pid、端口）/ Core handshake", core.ready === true && core.pid > 0 && core.port > 0, JSON.stringify(core));
check("主界面已加载（统一外壳）/ main UI loaded", page.shellUi === true, `origin=${page.origin ?? "?"}`);
check("页面经回环访问 Core / page reaches Core", page.ping === 200, `ping=${page.ping}`);
check("window.CraneDesktop 存在 / bridge present", page.craneDesktop === "object" && page.isDesktopApp === true && page.shell === "tauri" && page.frozen === true, `type=${page.craneDesktop} shell=${page.shell} frozen=${page.frozen}`);
check("IPC 往返（getWindowEnv）/ IPC round trip", page.windowEnvShell === "tauri", `windowEnv.shell=${page.windowEnvShell}`);
check("打开 Bot webview（botView.mount）/ Bot view mounted", bot.mount?.mount?.ok === true, JSON.stringify(bot.mount ?? bot.error ?? null));
check("Bot 使用独立分区 / Bot on its own partition", typeof bot.partition === "string" && bot.partition === `persist:crane-bot-${bot.botId}`, bot.partition);
check("Bot 网页加载完成 / Bot page finished loading", bot.loads > 0 && bot.ok === true, `loads=${bot.loads} url=${bot.viewUrl}`);
const pageHits = hits.filter((h) => h.path === "/bot");
check("测试页确由 WebView 请求 / test page fetched by the WebView", pageHits.length > 0 && pageHits.every((h) => /Mozilla\//.test(h.ua)), pageHits[0]?.ua ?? "no request");
const corePid = core.pid;
check("退出后 Core 进程不残留 / Core gone after quit", corePid > 0 && (await goneWithin(corePid, 10_000)), `pid=${corePid}`);
const log1 = logTail(home1);
check("Core 正常关闭（未被强制结束）/ graceful Core stop", !/core killed after shutdown timeout/.test(log1), "", false);
if (results.some((r) => r.required && !r.ok)) console.log(`--- desktop-app.log (tail)\n${log1}\n--- app output (tail)\n${run.output().slice(-1500)}`);

// ---------------------------------------------------------------- 2. shell killed outright
const home2 = mkdtempSync(join(tmpdir(), "crane-tauri-e2e-kill-"));
const run2 = launch(home2, {});
let state = null;
const end = Date.now() + 120_000;
while (Date.now() < end) {
  state = readJson(join(home2, "state", "desktop.json"));
  if (state?.pid && state?.port && (await ping(state.port))) break;
  state = null;
  await sleep(500);
}
check("第二次启动 Core 就绪 / second launch reached Core", Boolean(state), state ? `core pid=${state.pid}` : logTail(home2));
if (state) {
  run2.child.kill("SIGKILL"); // TerminateProcess on Windows: no Exit event, no graceful shutdown
  await run2.exited;
  const gone = await goneWithin(state.pid, 10_000);
  check(isWindows ? "壳被强杀后 Core 随之结束（作业对象）/ Core ends with a killed shell" : "壳被强杀后 Core 是否随之结束（仅记录）/ Core after a killed shell (recorded)", gone, gone ? "ended" : "still running", isWindows);
  if (!gone) { try { process.kill(state.pid, "SIGKILL"); } catch {} }
} else {
  run2.child.kill("SIGKILL");
}

pageServer.close();
for (const dir of [home1, home2]) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }

const rows = results.map((r) => `| ${r.ok ? "✅" : r.required ? "❌" : "ℹ️"} | ${r.name} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
const md = [`### Tauri e2e smoke (${process.platform})`, "", "| | check | detail |", "|---|---|---|", ...rows, ""].join("\n");
// The summary file may not be writable from a de-elevated process (Windows WebDriver step); the log has it too.
if (process.env.GITHUB_STEP_SUMMARY) { try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`); } catch { console.log(md); } }
const failed = results.filter((r) => r.required && !r.ok);
console.log(failed.length ? `E2E_SMOKE_FAIL ${failed.length} check(s)` : "E2E_SMOKE_OK");
process.exit(failed.length ? 1 : 0);
