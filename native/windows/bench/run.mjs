// 性能门槛：同一台 Windows 机器上，原生版（WinUI 3）与 Tauri 版用同一份数据、同一个假模型对比。
//
//   node run.mjs --native <Crane.exe 所在目录> --tauri <crane-desktop.exe 所在目录> --core <打包好的 Core>
//                --out <metrics.json> --work <临时目录> [--events 12500] [--runs 5]
//
// 三件和 Windows 有关的事：
//   1. 降权：GitHub 的 Windows runner 以管理员运行，WebView2 150+ 在提权进程里忽略 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
//      （wry#1782），CDP 端口就开不出来。所以在管理员进程里用 gsudo --integrity Medium 把本脚本重新跑一遍，两个 App 都在中完整性级别下测。
//   2. Tauri 版的页面经 WebView2 的 CDP（--remote-debugging-port）用 playwright-core 连上，场景见 web-scenario.mjs。
//   3. Tauri 版的内存用 Win32_Process 统计整棵进程树（crane-desktop.exe + 它拉起的 msedgewebview2.exe 们），Core（node.exe）那一支单列、不算进 App。
//      原生版只有一个进程（除 Core 外没有子进程，run.mjs 会核对），内存由 App 在同样的时间点用同一组计数器（私有字节 / 工作集）自己记。
//
// 指标与门槛（用户已定）：每一项原生版都不能比 Tauri 版差；另有绝对线（见 GATES）。结果写 --out，并贴进 $GITHUB_STEP_SUMMARY。
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeModel } from "./fake-model.mjs";
import { runWebScenario } from "./web-scenario.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const flag = (name) => argv.includes(`--${name}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...m) => console.log(new Date().toISOString().slice(11, 23), ...m);
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const median = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const OUT = resolve(arg("out", "metrics.json"));
const WORK = resolve(arg("work", join(dirname(OUT), "bench")));
const isWin = process.platform === "win32";

// ------------------------------------------------------------------ 1. 降权（只在 Windows 管理员进程里）
function elevated() {
  if (!isWin) return false;
  return spawnSync("net", ["session"], { stdio: "ignore", windowsHide: true }).status === 0;
}

if (isWin && !flag("deelevated") && elevated()) {
  mkdirSync(dirname(OUT), { recursive: true });
  mkdirSync(WORK, { recursive: true });
  // 中完整性进程要能写 out/ 和 work/
  for (const d of [dirname(OUT), WORK, here]) spawnSync("icacls", [d, "/grant", "Everyone:(OI)(CI)F", "/T", "/Q"], { stdio: "ignore" });
  const gsudo = spawnSync("where", ["gsudo"], { encoding: "utf8" }).stdout?.split(/\r?\n/).find(Boolean);
  if (!gsudo) { console.error("需要 gsudo 才能降权（winget install gerardog.gsudo）"); process.exit(2); }
  log(`管理员进程：经 gsudo 降到中完整性级别重新运行（${gsudo}）`);
  const child = spawnSync(gsudo, ["--integrity", "Medium", process.execPath, fileURLToPath(import.meta.url), ...argv, "--deelevated"], { stdio: "inherit", windowsHide: true });
  const code = child.status ?? 1;
  // 摘要文件在降权进程里可能写不进去，所以由这里贴
  if (existsSync(OUT) && process.env.GITHUB_STEP_SUMMARY) {
    try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(JSON.parse(readFileSync(OUT, "utf8")))); } catch (e) { console.error("summary:", e.message); }
  }
  process.exit(code);
}

// ------------------------------------------------------------------ 3. Win32_Process 进程树
function processTable() {
  if (!isWin) return [];
  const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,PrivatePageCount,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress";
  const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, maxBuffer: 64 << 20 });
  const rows = JSON.parse(text);
  return Array.isArray(rows) ? rows : [rows];
}

/** rootPid 的整棵树；node.exe（Core）那一支单独算。PrivatePageCount、WorkingSetSize 是字节；*ModeTime 是 100 ns。 */
function treeUsage(rootPid, table = processTable()) {
  const kids = new Map();
  for (const p of table) { if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []); kids.get(p.ParentProcessId).push(p); }
  const root = table.find((p) => p.ProcessId === rootPid);
  if (!root) return null;
  const app = { privateBytes: 0, workingSetBytes: 0, cpuMs: 0, processes: [] };
  const core = { privateBytes: 0, workingSetBytes: 0, cpuMs: 0, processes: [] };
  const seen = new Set();
  const walk = (p, bucket) => {
    if (seen.has(p.ProcessId)) return;
    seen.add(p.ProcessId);
    const b = bucket === app && /^node(\.exe)?$/i.test(p.Name) ? core : bucket;
    b.privateBytes += Number(p.PrivatePageCount) || 0;
    b.workingSetBytes += Number(p.WorkingSetSize) || 0;
    b.cpuMs += ((Number(p.KernelModeTime) || 0) + (Number(p.UserModeTime) || 0)) / 10_000;
    b.processes.push(p.Name);
    for (const c of kids.get(p.ProcessId) ?? []) walk(c, b);
  };
  walk(root, app);
  const mb = (x) => Math.round((x / 1048576) * 10) / 10;
  const count = (names) => Object.entries(names.reduce((m, n) => ((m[n] = (m[n] ?? 0) + 1), m), {})).map(([n, c]) => `${n}×${c}`).join(", ");
  return {
    appPrivateMB: mb(app.privateBytes), appWorkingSetMB: mb(app.workingSetBytes), appProcesses: count(app.processes),
    corePrivateMB: mb(core.privateBytes), coreWorkingSetMB: mb(core.workingSetBytes),
    appCpuMs: Math.round(app.cpuMs),
  };
}

// ------------------------------------------------------------------ 通用
function httpGetJson(url, timeout = 2000) {
  return new Promise((res) => {
    const req = request(url, { timeout }, (r) => { let t = ""; r.setEncoding("utf8"); r.on("data", (d) => (t += d)); r.on("end", () => { try { res(JSON.parse(t)); } catch { res(null); } }); });
    req.on("error", () => res(null));
    req.on("timeout", () => { req.destroy(); res(null); });
    req.end();
  });
}

const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };
async function goneWithin(pid, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (!alive(pid)) return true; await sleep(150); } return !alive(pid); }
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

/** 结束一次运行后：App 与 Core 都得退干净，下一次才是冷启动。 */
async function settle(home, appPid) {
  await goneWithin(appPid, 15_000);
  const dj = readJson(join(home, "state", "desktop.json"));
  if (dj?.pid && alive(dj.pid)) {
    if (!(await goneWithin(dj.pid, 10_000))) { log(`Core ${dj.pid} 还在，强制结束`); try { process.kill(dj.pid, "SIGKILL"); } catch {} }
  }
  if (alive(appPid)) { try { process.kill(appPid, "SIGKILL"); } catch {} }
  await sleep(1500);
}

function appEnv(home, extra = {}) {
  const env = { ...process.env, CRANE_HOME: home, CRANE_USER_HOME: join(home, "user-home"), CRANE_DESKTOP_PREFS_DIR: join(home, "prefs"), ...extra };
  delete env.CRANE_CORE_DIR; // 两个 App 都用自己目录里的 Core
  return env;
}

// ------------------------------------------------------------------ 原生版
async function runNative(nativeDir, home, mode, manifestPath) {
  const out = join(WORK, `native-${mode}-${Date.now()}.json`);
  const spawnEpoch = Date.now();
  const child = spawn(join(nativeDir, "Crane.exe"), [], {
    cwd: nativeDir, stdio: "ignore", windowsHide: false,
    env: appEnv(home, { CRANE_NATIVE_BENCH: mode, CRANE_BENCH_OUT: out, CRANE_BENCH_SPAWN_EPOCH: String(spawnEpoch), ...(manifestPath ? { CRANE_BENCH_MANIFEST: manifestPath } : {}) }),
  });
  let children = null;
  // full 模式中途核对一次：原生版除 Core 外没有别的子进程（内存只记 App 自己这一个进程是对的）
  const probe = mode === "full" ? setTimeout(() => { try { children = treeUsage(child.pid); } catch (e) { children = { error: e.message }; } }, 8000) : null;
  const code = await new Promise((r) => {
    const t = setTimeout(() => { log(`原生版 ${mode} 超时，结束`); child.kill(); r(-1); }, mode === "full" ? 900_000 : 120_000);
    child.once("exit", (c) => { clearTimeout(t); r(c); });
  });
  if (probe) clearTimeout(probe);
  await settle(home, child.pid);
  const report = readJson(out);
  if (!report) {
    const tail = (() => { try { return readFileSync(join(home, "state", "desktop-app.log"), "utf8").split("\n").slice(-30).join("\n"); } catch { return "(no log)"; } })();
    throw new Error(`原生版 ${mode} 没有写出结果（exit ${code}）\n${tail}`);
  }
  if (report.error) throw new Error(`原生版 ${mode}: ${report.error} ${report.errorMessage ?? ""}`);
  report.coldStartMs = report.firstThreadEpochMs != null ? report.firstThreadEpochMs - spawnEpoch : null;
  if (children) report.processTreeCheck = children;
  return report;
}

// ------------------------------------------------------------------ Tauri 版
let chromium;
async function loadPlaywright() {
  if (chromium) return chromium;
  const candidates = [join(here, ".deps", "node_modules", "playwright-core", "index.mjs"), join(here, "..", "..", "..", "node_modules", "playwright-core", "index.mjs")];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("没有 playwright-core（measure.ps1 会装到 bench/.deps）");
  ({ chromium } = await import(pathToFileURL(found).href));
  return chromium;
}

// 每个新文档一开始就装上：侧栏出现指定标题的那一刻记下 epoch（冷启动用；连上 CDP 之后才导航到 Core 页面时最准）
const TITLE_PROBE = (title) => `(() => {
  if (window.__craneProbe) return;
  window.__craneProbe = true;
  const title = ${JSON.stringify(title)};
  const has = () => [...document.querySelectorAll("aside *, nav *, [data-testid=unified-sidebar] *")].some((el) => el.childElementCount === 0 && el.textContent?.trim() === title);
  const tick = () => {
    if (window.__craneTitleEpoch) return;
    if (document.body && has()) {
      requestAnimationFrame(() => requestAnimationFrame(() => { window.__craneTitleEpoch = performance.timeOrigin + performance.now(); }));
      return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})();`;

async function startTauri(tauriDir, home, cdpPort, title) {
  const spawnEpoch = Date.now();
  const child = spawn(join(tauriDir, "crane-desktop.exe"), [], {
    cwd: tauriDir, stdio: "ignore", windowsHide: false,
    env: appEnv(home, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}` }),
  });
  const cr = await loadPlaywright();
  let ver = null;
  for (const end = Date.now() + 60_000; Date.now() < end && !ver; ) { ver = await httpGetJson(`http://127.0.0.1:${cdpPort}/json/version`); if (!ver) await sleep(100); }
  if (!ver) { child.kill(); throw new Error("Tauri 版：60 秒内 WebView2 的 CDP 端口没开（降权没生效？）"); }
  const browser = await cr.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const context = browser.contexts()[0];
  await context.addInitScript(TITLE_PROBE(title));
  // Core 页面（http://127.0.0.1:<Core 端口>/）
  let page = null, late = false;
  for (const end = Date.now() + 120_000; Date.now() < end && !page; ) {
    page = context.pages().find((p) => /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url()) && !p.url().includes(`:${cdpPort}/`)) ?? null;
    if (!page) await sleep(50);
  }
  if (!page) { child.kill(); throw new Error("Tauri 版：120 秒内主窗口没进 Core 页面"); }
  const injected = await page.evaluate(() => window.__craneProbe === true).catch(() => false);
  if (!injected) {
    // 连上之前页面已经在 Core 上了：补装探针（这时量到的是上界，标出来）
    late = true;
    await page.evaluate(TITLE_PROBE(title)).catch(() => {});
  }
  return { child, browser, page, spawnEpoch, late };
}

async function quitTauri(t, home) {
  await t.page.evaluate(() => { setTimeout(() => window.CraneDesktop?.quitApp?.(), 50); return true; }).catch(() => {});
  await t.browser.close().catch(() => {});
  await settle(home, t.child.pid);
}

async function tauriColdStart(tauriDir, home, title, cdpPort) {
  const t = await startTauri(tauriDir, home, cdpPort, title);
  let epoch = null;
  for (const end = Date.now() + 120_000; Date.now() < end && epoch == null; ) {
    epoch = await t.page.evaluate(() => window.__craneTitleEpoch ?? null).catch(() => null);
    if (epoch == null) await sleep(50);
  }
  await quitTauri(t, home);
  if (epoch == null) throw new Error("Tauri 版冷启动：120 秒内侧栏没出现长会话标题");
  return { coldStartMs: Math.round(epoch - t.spawnEpoch), probeAttachedLate: t.late };
}

async function skipGuide(page) {
  const guide = page.getByRole("complementary", { name: "新手引导" });
  if (await guide.count().catch(() => 0)) await guide.getByRole("button", { name: "跳过引导" }).click().catch(() => {});
}

async function tauriFull(tauriDir, home, manifest, cdpPort) {
  const t = await startTauri(tauriDir, home, cdpPort, manifest.sessions[0].title);
  try {
    for (const end = Date.now() + 120_000; Date.now() < end; ) {
      if (await t.page.evaluate(() => window.__craneTitleEpoch ?? null).catch(() => null)) break;
      await sleep(100);
    }
    await skipGuide(t.page);
    const memory = async () => treeUsage(t.child.pid);
    const cpu = async () => treeUsage(t.child.pid)?.appCpuMs ?? null;
    const out = await runWebScenario(t.page, { manifest, app: "tauri-webview2", memory, cpu, log: (m) => log("tauri:", m) });
    return out;
  } finally {
    await quitTauri(t, home);
  }
}

// ------------------------------------------------------------------ 门槛
const GATES = [
  // [名字, 取值（越小越好）, 绝对线, { compare: false = 只看绝对线、不与 Tauri 比 }]
  ["冷启动中位数（拉起 → 侧栏出现会话，含 Core）ms", (m) => m.coldStart?.medianMs, null],
  ["打开长会话 ms", (m) => m.openLongMs, 1500],
  ["跳到最早 ms", (m) => m.jumpToEarliestMs, 500],
  ["切换会话中位数 ms", (m) => m.switch?.medianMs, 150],
  ["切换会话最大 ms", (m) => m.switch?.maxMs, 500],
  // 流式掉帧（用户 2026-12-10 定）：占比守 ≤1% 绝对线即可，不要求不比 Tauri 多；改为另加一条「最长帧不超过 Tauri」
  ["流式输出时 >33 ms 帧占比 %", (m) => (m.stream?.frames ? (m.stream.framesOver33ms / m.stream.frames) * 100 : null), 1, { compare: false }],
  ["流式输出时最长帧 ms", (m) => m.stream?.maxFrameMs, null],
  ["内存：打开长会话后 App 私有 MB（不含 Core）", (m) => m.memoryAfterOpen?.appPrivateMB, null],
  ["内存：切换后 App 私有 MB", (m) => m.memoryAfterSwitch?.appPrivateMB, null],
  ["内存：流式后 App 私有 MB", (m) => m.memoryAfterStream?.appPrivateMB, null],
  ["内存：结束时 App 私有 MB", (m) => m.memoryEnd?.appPrivateMB, null],
];

function gate(native, tauri) {
  const checks = GATES.map(([name, get, limit, opts]) => {
    const n = get(native), t = get(tauri);
    const notWorse = n != null && (opts?.compare === false || t == null || n <= t);
    const underLimit = limit == null || (n != null && n <= limit);
    return { name, native: r1(n), tauri: r1(t), limit, notWorse, underLimit, pass: notWorse && underLimit, tauriMissing: t == null };
  });
  return { pass: checks.every((c) => c.pass), checks };
}

function summaryMarkdown(m) {
  const yes = (b) => (b ? "✅" : "❌");
  const rows = (m.gate?.checks ?? []).map((c) => `| ${c.name} | ${c.native ?? "—"} | ${c.tauri ?? "—"}${c.tauriMissing ? "（没测到）" : ""} | ${c.limit ?? "—"} | ${yes(c.notWorse)} | ${yes(c.underLimit)} |`);
  return [
    `### 性能门槛：原生版 vs Tauri 版（同一台 runner，${m.events} 事件 ×2 长会话）`, "",
    `结论：${m.gate?.pass ? "通过" : "未通过"}${m.error ? `（出错：${m.error}）` : ""}`, "",
    "| 指标 | 原生版 | Tauri 版 | 绝对线 | 不比 Tauri 差 | 绝对线内 |", "|---|---:|---:|---:|:-:|:-:|", ...rows, "",
    `冷启动各次（ms）：原生 ${JSON.stringify(m.native?.coldStart?.runs ?? [])}；Tauri ${JSON.stringify(m.tauri?.coldStart?.runs ?? [])}`, "",
  ].join("\n");
}

// ------------------------------------------------------------------ 主流程
async function main() {
  const nativeDir = resolve(arg("native"));
  const tauriDir = resolve(arg("tauri"));
  const coreDir = resolve(arg("core"));
  const events = arg("events", "12500");
  const runs = Number(arg("runs", "5"));
  for (const [what, f] of [["原生版", join(nativeDir, "Crane.exe")], ["Tauri 版", join(tauriDir, "crane-desktop.exe")], ["Core", join(coreDir, "core-dist", "cli.mjs")]]) {
    if (!existsSync(f)) throw new Error(`${what}不在：${f}`);
  }
  mkdirSync(WORK, { recursive: true });
  const metrics = { events: Number(events), runner: { os: process.platform, elevated: elevated(), deelevated: flag("deelevated") }, startedAt: new Date().toISOString() };
  const model = await startFakeModel();
  try {
    // 造一份数据，复制给每次运行
    const seedHome = join(WORK, "seed");
    rmSync(seedHome, { recursive: true, force: true });
    const node = existsSync(join(coreDir, "node.exe")) ? join(coreDir, "node.exe") : process.execPath;
    log("造数据", events, "事件 ×2");
    execFileSync(process.execPath, [join(here, "seed.mjs"), "--home", seedHome, "--core", coreDir, "--model", model.url, "--events", events, "--node", node], { stdio: "inherit" });
    const manifestPath = join(seedHome, "bench-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const copy = (name) => { const d = join(WORK, name); rmSync(d, { recursive: true, force: true }); cpSync(seedHome, d, { recursive: true }); return d; };
    const title = manifest.sessions[0].title;

    // 冷启动：两个 App 交替各跑 runs 次（各用自己的一份数据）
    const nHome = copy("home-native-cold"), tHome = copy("home-tauri-cold");
    const nRuns = [], tRuns = [], tLate = [];
    for (let i = 0; i < runs; i++) {
      try {
        const n = await runNative(nativeDir, nHome, "coldstart");
        nRuns.push(n.coldStartMs);
        log(`冷启动 原生 #${i + 1}: ${n.coldStartMs} ms（首帧 ${n.firstFrameMs} ms，Core 就绪 ${n.coreReadyMs} ms）`);
      } catch (e) { log("原生版冷启动失败：", e.message); nRuns.push(null); }
      try {
        const t = await tauriColdStart(tauriDir, tHome, title, 9333 + i);
        tRuns.push(t.coldStartMs);
        tLate.push(t.probeAttachedLate);
        log(`冷启动 Tauri #${i + 1}: ${t.coldStartMs} ms${t.probeAttachedLate ? "（探针晚装，上界）" : ""}`);
      } catch (e) { log("Tauri 冷启动失败：", e.message); tRuns.push(null); }
    }

    // 完整场景：原生版
    log("原生版完整场景");
    let native;
    try {
      native = await runNative(nativeDir, copy("home-native-full"), "full", manifestPath);
    } catch (e) {
      log("原生版完整场景失败：", e.message);
      native = { error: String(e.message ?? e) };
    }
    native.coldStart = { runs: nRuns, medianMs: median(nRuns) };
    metrics.native = native;
    writeFileSync(OUT, JSON.stringify(metrics, null, 2));

    // 完整场景：Tauri 版
    log("Tauri 版完整场景");
    let tauri;
    try {
      tauri = await tauriFull(tauriDir, copy("home-tauri-full"), manifest, 9400);
    } catch (e) {
      log("Tauri 版完整场景失败：", e.stack ?? e.message);
      tauri = { error: String(e.message ?? e) };
    }
    tauri.coldStart = { runs: tRuns, medianMs: median(tRuns), probeAttachedLate: tLate };
    metrics.tauri = tauri;
    metrics.gate = gate(native, tauri);
    if (native.error || tauri.error) metrics.gate.pass = false;
  } catch (e) {
    metrics.error = String(e.stack ?? e.message ?? e);
    console.error(e);
  } finally {
    await model.close();
  }
  metrics.finishedAt = new Date().toISOString();
  writeFileSync(OUT, JSON.stringify(metrics, null, 2));
  const md = summaryMarkdown(metrics);
  console.log(md);
  if (!flag("deelevated") && process.env.GITHUB_STEP_SUMMARY) { try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, md); } catch {} }
  console.log(metrics.gate?.pass ? "BENCH_GATE_PASS" : "BENCH_GATE_FAIL");
  process.exit(metrics.gate?.pass ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
