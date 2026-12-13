#!/usr/bin/env node
// 对话区性能门槛：原生 GTK 版与 Tauri 版在同一台机器、同一份种子 ~/.crane、同一个显示会话里各跑一遍。
//
//   node native/linux/bench/run-bench.mjs --native <crane-linux> --tauri <crane-desktop> \
//        --core-root <Core 目录（含 core-dist/cli.mjs）> [--node <node>] --out <目录>
//
// 两边测的是同一组场景、同一种读法：
//   冷启动   进程启动（/proc starttime）→ 侧栏第一行画出来（原生：frame clock after-paint；Tauri：两次 rAF），各 N 次
//   长会话   点开 ≥12 500 事件的会话 → 最新一行画出来
//   流式     在该会话里流式 600 段（每 50 ms 一段）；期间每帧间隔（原生：tick callback 的 frame time；Tauri：rAF）
//   跳到最早 原生：「跳到最早」按钮的动作；Tauri：连点「显示更早」直到没有，再滚到顶（它的界面只挂载最新 150 行）
//   切换     A↔B 各 10 次，点下 → 目标会话最新一行画出来
//   内存     以上做完后应用的进程（Tauri 含 WebKit 子进程；两边都不含 Core 的 node）RSS 与 PSS
// Key 只用合成占位值；数据来自真实 Core + 本地假模型（fake-model.mjs）。
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "./fake-model.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith("--") ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const OUT = resolve(args.out ?? "bench-out");
const NATIVE = args.native && resolve(args.native);
const TAURI = args.tauri;
const CORE_ROOT = resolve(args["core-root"] ?? join(HERE, "../../.."));
const NODE = args.node ?? process.execPath;
const RUNS = Number(process.env.BENCH_COLD_RUNS ?? 5);
const SEGMENTS = Number(process.env.BENCH_SEGMENTS ?? 600);
const GAP = Number(process.env.BENCH_GAP_MS ?? 50);
const MODEL_PORT = 18787;
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[bench ${new Date().toISOString().slice(11, 19)}]`, ...a);
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

// ------------------------------------------------------------------ /proc
const TCK = Number(spawnSync("getconf", ["CLK_TCK"]).stdout.toString().trim()) || 100;
const BTIME = Number(/btime (\d+)/.exec(readFileSync("/proc/stat", "utf8"))[1]);
function stat(pid, tid) {
  try {
    const s = readFileSync(tid ? `/proc/${pid}/task/${tid}/stat` : `/proc/${pid}/stat`, "utf8");
    const i = s.lastIndexOf(")");
    return { comm: s.slice(s.indexOf("(") + 1, i), f: s.slice(i + 2).split(" ") };
  } catch { return null; }
}
const startUnixMs = (pid) => { const s = stat(pid); return s ? BTIME * 1000 + (Number(s.f[19]) * 1000) / TCK : null; };
const cpuMs = (pid, tid) => { const s = stat(pid, tid); return s ? ((Number(s.f[11]) + Number(s.f[12])) * 1000) / TCK : 0; };
const kb = (file, key) => { try { const m = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(readFileSync(file, "utf8")); return m ? Number(m[1]) : null; } catch { return null; } };
function processes() {
  const out = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const s = stat(Number(d));
    if (s) out.push({ pid: Number(d), ppid: Number(s.f[1]), comm: s.comm });
  }
  return out;
}
function tree(root) {
  const all = processes();
  const keep = new Set([root]);
  for (let grew = true; grew;) { grew = false; for (const p of all) if (!keep.has(p.pid) && keep.has(p.ppid)) { keep.add(p.pid); grew = true; } }
  return all.filter((p) => keep.has(p.pid));
}
/** The app's own processes: the UI process and its WebKit helpers; Core (node) and its children are left out. */
function appProcesses(root) {
  const t = tree(root);
  const core = new Set(t.filter((p) => p.comm === "node").map((p) => p.pid));
  for (let grew = true; grew;) { grew = false; for (const p of t) if (!core.has(p.pid) && core.has(p.ppid)) { core.add(p.pid); grew = true; } }
  return t.filter((p) => !core.has(p.pid));
}
function memory(root) {
  const ps = appProcesses(root).map((p) => ({ name: p.comm, pid: p.pid, rssKb: kb(`/proc/${p.pid}/status`, "VmRSS"), pssKb: kb(`/proc/${p.pid}/smaps_rollup`, "Pss") }));
  return { rssKb: ps.reduce((a, p) => a + (p.rssKb ?? 0), 0), pssKb: ps.reduce((a, p) => a + (p.pssKb ?? 0), 0), processes: ps };
}
const treeCpu = (root) => appProcesses(root).reduce((a, p) => a + cpuMs(p.pid), 0);
const mainThreadsCpu = (root) => appProcesses(root).filter((p) => p.pid === root || /^WebKitWebProces/.test(p.comm)).reduce((a, p) => a + cpuMs(p.pid, p.pid), 0);
function findProcess(comm, after) {
  return processes().filter((p) => p.comm === comm && (startUnixMs(p.pid) ?? 0) >= after - 1000).sort((a, b) => startUnixMs(b.pid) - startUnixMs(a.pid))[0]?.pid;
}
function stats(v) {
  const s = [...v].sort((a, b) => a - b);
  if (!s.length) return { n: 0 };
  const at = (q) => s[Math.round((s.length - 1) * q)];
  return { n: s.length, medianMs: r1(at(0.5)), p95Ms: r1(at(0.95)), maxMs: r1(s[s.length - 1]), minMs: r1(s[0]) };
}
function frameStats(iv) {
  const over = (x) => iv.filter((d) => d > x).length;
  return { frames: iv.length, framesOver33ms: over(33.4), framesOver50ms: over(50), over33Pct: iv.length ? r1((over(33.4) * 100) / iv.length) : 0, frameIntervals: stats(iv) };
}

// ------------------------------------------------------------------ seed
const results = { env: {} };
let finished = false;
const children = new Set();
const track = (c) => { children.add(c); c.on("exit", () => children.delete(c)); return c; };
const model = await startFakeModel({ port: MODEL_PORT });
log(`fake model ${model.url}`);
// 整体上限：到点也写出 results.json（含已测到的部分），不让 CI 作业超时后什么都留不下。
const DEADLINE_MIN = Number(process.env.BENCH_DEADLINE_MIN ?? 70);
setTimeout(() => { finish(`整体超过 ${DEADLINE_MIN} 分钟，中止`); }, DEADLINE_MIN * 60_000).unref();
const SEED = join(OUT, "seed-home");
const entry = existsSync(join(CORE_ROOT, "core-dist", "cli.mjs")) ? join(CORE_ROOT, "core-dist", "cli.mjs") : join(CORE_ROOT, "src", "cli.ts");
if (!existsSync(join(SEED, "bench-seed.json"))) {
  rmSync(SEED, { recursive: true, force: true });
  // 必须异步：假模型就跑在本进程里，spawnSync 会卡住事件循环，Core 的模型请求永远等不到回应（CI 上 90 分钟超时就是这个）。
  const SEED_MIN = Number(process.env.BENCH_SEED_TIMEOUT_MIN ?? 40);
  const code = await new Promise((ok) => {
    const c = track(spawn(NODE, [join(HERE, "seed.mjs"), SEED, entry, String(MODEL_PORT)], { stdio: "inherit", env: { ...process.env } }));
    const t = setTimeout(() => { log(`seed 超过 ${SEED_MIN} 分钟，结束`); c.kill("SIGKILL"); }, SEED_MIN * 60_000);
    c.on("exit", (x) => { clearTimeout(t); ok(x); });
  });
  if (code !== 0) throw new Error(`seed failed (exit ${code})`);
}
const seed = JSON.parse(readFileSync(join(SEED, "bench-seed.json"), "utf8"));
log("seed", JSON.stringify(seed));
let homeN = 0;
function freshHome(tag) {
  const h = join(OUT, `home-${tag}-${++homeN}`);
  rmSync(h, { recursive: true, force: true });
  cpSync(SEED, h, { recursive: true });
  rmSync(join(h, "state", "desktop.json"), { force: true });
  return h;
}
const appEnv = (home) => ({ ...process.env, CRANE_HOME: home, CRANE_USER_HOME: join(home, "user-home"), WEBKIT_DISABLE_DMABUF_RENDERER: "1", LIBGL_ALWAYS_SOFTWARE: "1" });
Object.assign(results, { seed, env: { tck: TCK, display: process.env.WAYLAND_DISPLAY ? `wayland:${process.env.WAYLAND_DISPLAY}` : process.env.DISPLAY ? `x11:${process.env.DISPLAY}` : "none", gskRenderer: process.env.GSK_RENDERER ?? "(default)", node: NODE, coreRoot: CORE_ROOT } });

// ------------------------------------------------------------------ native
function runNative(mode, extra = {}) {
  return new Promise((ok) => {
    const home = freshHome(`native-${mode}`);
    const out = join(OUT, `native-${mode}-${homeN}.json`);
    const p = track(spawn(NATIVE, [], { env: { ...appEnv(home), CRANE_CORE_ROOT: CORE_ROOT, CRANE_NODE: NODE, CRANE_NATIVE_BENCH: out, CRANE_BENCH_MODE: mode, CRANE_BENCH_SEGMENTS: String(SEGMENTS), CRANE_BENCH_GAP_MS: String(GAP), ...extra }, stdio: ["ignore", "inherit", "inherit"] }));
    const t = setTimeout(() => p.kill("SIGKILL"), mode === "full" ? 20 * 60_000 : 180_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      let data;
      try { data = JSON.parse(readFileSync(out, "utf8")); } catch { data = { error: `no result (exit ${code})` }; }
      if (data.error) {
        try { data.log = readFileSync(join(home, "state", "desktop-native.log"), "utf8").split("\n").slice(-40).join("\n"); } catch { /* none */ }
      }
      ok(data);
    });
  });
}

if (NATIVE) {
  const cold = [];
  for (let i = 0; i < RUNS; i++) {
    const r = await runNative("coldstart");
    log("native cold", JSON.stringify(r.coldStart ?? r));
    cold.push(r);
  }
  const full = await runNative("full", { CRANE_BENCH_A: seed.a.id, CRANE_BENCH_B: seed.b.id });
  log("native full", JSON.stringify(full).slice(0, 2000));
  // The full scenario times its own launch. Keep it separate from the dedicated cold-start runs.
  const runs = cold.map((r) => r.error ? null : r.coldStart?.ms ?? null);
  const summary = runs.every((ms) => Number.isFinite(ms) && ms >= 0) ? stats(runs) : {};
  results.native = {
    ...full,
    fullColdStart: full.coldStart,
    coldStart: { runs, ...summary, detail: cold.map((r) => r.coldStart ?? r) },
  };
}

// ------------------------------------------------------------------ Tauri (tauri-driver → WebKitWebDriver)
const WD = "http://127.0.0.1:4444";
async function wd(method, path, body, ms = 120_000) {
  const res = await fetch(`${WD}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(ms) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data?.value ?? data).slice(0, 300)}`);
  return data.value;
}
const execAsync = (sid, script, a = [], ms = 900_000) => wd("POST", `/session/${sid}/execute/async`, { script, args: a }, ms + 5000);

// First sidebar row painted, as wall-clock ms (the page may still be navigating: retry until a script sticks).
const FIRST_ROW = `const done=arguments[arguments.length-1];const sel='.crane-sb-row';let already=!!document.querySelector(sel);
const fin=()=>requestAnimationFrame(()=>requestAnimationFrame(()=>done({at:Date.now(),already,href:location.href.replace(/#.*/,'')})));
if(already){fin();}else{const mo=new MutationObserver(()=>{if(document.querySelector(sel)){mo.disconnect();fin();}});mo.observe(document.documentElement,{childList:true,subtree:true});}`;
const OPEN = `const [title,want,done]=arguments;const t0=performance.now();
const row=[...document.querySelectorAll('.crane-sb-row')].find(r=>r.textContent.includes(title));
if(!row){done({error:'no row '+title});return;}
(row.querySelector('[data-sb-nav]')||row.querySelector('button')||row).click();
const box=()=>document.querySelector('.crane-thread-scroll');
const check=()=>{if(performance.now()-t0>120000){done({error:'timeout waiting for '+want});return;}const b=box();if(b&&b.textContent.includes(want)){requestAnimationFrame(()=>requestAnimationFrame(()=>done({ms:performance.now()-t0,rows:b.querySelectorAll('[data-event-id]').length,domNodes:document.getElementsByTagName('*').length})));}else{requestAnimationFrame(check);}};check();`;
const STREAM = `const [sid,text,want,limit,done]=arguments;const SEG_LIMIT=limit;const token=localStorage.getItem('crane_token');if(!token){done({error:'no crane_token in localStorage'});return;}
const frames=[];let last=performance.now();let stop=false;const tick=(t)=>{frames.push(t-last);last=t;if(!stop)requestAnimationFrame(tick);};requestAnimationFrame(tick);
const t0=performance.now();
fetch('/api/roles/coder/sessions/'+encodeURIComponent(sid)+'/messages',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({text})}).then(r=>r.body&&r.body.cancel()).catch(()=>{});
const check=()=>{if(performance.now()-t0>SEG_LIMIT){stop=true;done({error:'stream did not finish',frames:frames.slice(1)});return;}const b=document.querySelector('.crane-thread-scroll');const running=!!document.querySelector('[aria-label="停止当前轮"]');
if(b&&b.textContent.includes(want)&&!running){requestAnimationFrame(()=>{stop=true;done({durationMs:performance.now()-t0,frames:frames.slice(1)});});}else{setTimeout(check,50);}};setTimeout(check,300);`;
const EARLIEST = `const done=arguments[arguments.length-1];const t0=performance.now();let clicks=0;const box=()=>document.querySelector('.crane-thread-scroll');
const step=()=>{const b=[...document.querySelectorAll('button')].find(x=>/^显示更早的 \\d+ 条$/.test(x.textContent.trim()));
if(b){b.click();clicks++;requestAnimationFrame(()=>requestAnimationFrame(step));return;}
const el=box();el.scrollTop=0;requestAnimationFrame(()=>requestAnimationFrame(()=>done({ms:performance.now()-t0,clicks,rows:el.querySelectorAll('[data-event-id]').length,atTop:el.scrollTop===0,domNodes:document.getElementsByTagName('*').length})));};step();`;

async function tauriSession(home) {
  const driver = track(spawn("tauri-driver", ["--port", "4444"], { env: appEnv(home), stdio: ["ignore", "inherit", "inherit"] }));
  for (let i = 0; i < 60; i++) { try { await wd("GET", "/status", undefined, 2000); break; } catch { await sleep(250); } }
  const launchedAfter = Date.now();
  const sid = (await wd("POST", "/session", { capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: TAURI } } } }, 240_000)).sessionId;
  await wd("POST", `/session/${sid}/timeouts`, { script: 900_000 });
  const pid = findProcess("crane-desktop", launchedAfter);
  let first = null, firstErr = null;
  const firstDeadline = Date.now() + 180_000;
  while (!first && Date.now() < firstDeadline) {
    first = await execAsync(sid, FIRST_ROW, [], 30_000).catch((e) => { firstErr = String(e?.message ?? e); return null; });
    if (!first) await sleep(250);
  }
  if (!first) log("tauri: 180 s 内侧栏没画出第一行", firstErr ?? "");
  const quit = async () => {
    const corePid = (() => { try { return JSON.parse(readFileSync(join(home, "state", "desktop.json"), "utf8")).pid; } catch { return 0; } })();
    await wd("POST", `/session/${sid}/execute/sync`, { script: "setTimeout(()=>window.CraneDesktop&&window.CraneDesktop.quitApp(),100);return true", args: [] }).catch(() => {});
    for (let i = 0; i < 75; i++) { try { process.kill(corePid, 0); await sleep(200); } catch { break; } }
    await wd("DELETE", `/session/${sid}`, undefined, 10_000).catch(() => {});
    driver.kill();
    await sleep(500);
  };
  return { sid, pid, first, firstErr, quit, driver };
}

if (TAURI) {
  const cold = [];
  for (let i = 0; i < RUNS; i++) {
    const home = freshHome("tauri-cold");
    const s = await tauriSession(home);
    const start = s.pid ? startUnixMs(s.pid) : null;
    const r = { ms: s.first && start ? r1(s.first.at - start) : null, upperBound: s.first?.already ?? null, pid: s.pid, href: s.first?.href };
    log("tauri cold", JSON.stringify(r));
    cold.push(r);
    await s.quit();
  }
  results.tauri = { coldStart: { runs: cold.map((r) => r.ms), ...stats(cold.map((r) => r.ms).filter((x) => x != null)), detail: cold } };

  const home = freshHome("tauri-full");
  const s = await tauriSession(home);
  try {
    if (!s.first) throw new Error(`Tauri sidebar never drew a row (${s.firstErr ?? "no error"})`);
    await sleep(1500);
    const lastA = seed.a.lastUserText, lastB = seed.b.lastUserText;
    const open = await execAsync(s.sid, OPEN, [seed.a.title, lastA]);
    if (open.error) throw new Error(open.error);
    log("tauri open", JSON.stringify(open));
    results.tauri.open = open;
    await sleep(500);
    const cpu0 = treeCpu(s.pid), main0 = mainThreadsCpu(s.pid);
    const want = `流式第 ${SEGMENTS} 段。`;
    const st = await execAsync(s.sid, STREAM, [seed.a.id, `E2E-SLOW:${SEGMENTS}@${GAP}`, want, SEGMENTS * GAP + 120_000]);
    if (st.error) throw new Error(st.error);
    results.tauri.stream = { segments: SEGMENTS, gapMs: GAP, durationMs: r1(st.durationMs), ...frameStats(st.frames ?? []), cpuMs: r1(treeCpu(s.pid) - cpu0), mainThreadCpuMs: r1(mainThreadsCpu(s.pid) - main0) };
    log("tauri stream", JSON.stringify({ ...results.tauri.stream }));
    await sleep(500);
    results.tauri.jumpEarliest = await execAsync(s.sid, EARLIEST, []);
    log("tauri earliest", JSON.stringify(results.tauri.jumpEarliest));
    await sleep(300);
    const toA = [], toB = [];
    for (let i = 0; i < 10; i++) {
      const b = await execAsync(s.sid, OPEN, [seed.b.title, lastB]);
      toB.push(b.ms);
      await sleep(100);
      const a = await execAsync(s.sid, OPEN, [seed.a.title, want]);
      toA.push(a.ms);
      await sleep(100);
    }
    results.tauri.switch = { all: stats([...toA, ...toB]), toLong: stats(toA), toShort: stats(toB) };
    log("tauri switch", JSON.stringify(results.tauri.switch));
    await sleep(1000);
    results.tauri.memory = memory(s.pid);
    log("tauri memory", JSON.stringify(results.tauri.memory));
  } catch (e) {
    results.tauri.error = String(e?.message ?? e);
    try { results.tauri.log = readFileSync(join(home, "state", "desktop-app.log"), "utf8").split("\n").slice(-40).join("\n"); } catch { /* none */ }
  } finally {
    await s.quit();
  }
}
await finish();

// ------------------------------------------------------------------ gate (set before any measurement, see native-linux-status.md)
async function finish(reason) {
if (finished) return;
finished = true;
if (reason) { results.deadline = reason; log(reason); for (const c of children) { try { c.kill("SIGTERM"); } catch { /* gone */ } } }
await Promise.race([model.close(), sleep(3000)]);
const n = results.native ?? {}, t = results.tauri ?? {};
const rows = [];
const row = (name, nv, tv, absOk, absText, lowerIsBetter = true) => {
  const vsTauri = nv == null || tv == null ? null : lowerIsBetter ? nv <= tv : nv >= tv;
  const pass = nv != null && absOk !== false && vsTauri !== false;
  rows.push({ name, native: nv, tauri: tv, absolute: absText, vsTauri, pass });
};
row("冷启动中位数 ms（进程启动→侧栏首行画出，含 Core）", n.coldStart?.medianMs, t.coldStart?.medianMs, null, "—");
row("长会话打开 ms（点开→最新一行画出）", n.open?.ms, t.open?.ms, n.open?.ms <= 1500, "≤1500");
row("流式 >33ms 帧占比 %", n.stream?.over33Pct, t.stream?.over33Pct, n.stream?.over33Pct <= 1, "≤1%");
row("流式 帧间隔 p95 ms", n.stream?.frameIntervals?.p95Ms, t.stream?.frameIntervals?.p95Ms, null, "—");
row("流式 应用 CPU ms（不含 Core）", n.stream?.cpuMs, t.stream?.cpuMs, null, "—");
row("跳到最早 ms", n.jumpEarliest?.ms, t.jumpEarliest?.ms, n.jumpEarliest?.ms <= 500, "≤500");
row("切换 中位数 ms", n.switch?.all?.medianMs, t.switch?.all?.medianMs, n.switch?.all?.medianMs <= 150, "≤150");
row("切换 最大 ms", n.switch?.all?.maxMs, t.switch?.all?.maxMs, n.switch?.all?.maxMs <= 500, "≤500");
row("内存 RSS KB（应用进程，不含 Core）", n.memory?.rssKb, t.memory?.rssKb, null, "—");
row("内存 PSS KB（应用进程，不含 Core）", n.memory?.pssKb, t.memory?.pssKb, null, "—");
const complete = !reason && !n.error && !t.error && n.stream?.lastRowComplete !== false;
results.gate = { rows, complete, pass: complete && rows.every((r) => r.pass) };
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const fmt = (v) => (v == null ? "—" : String(v));
const md = [
  "### 对话区性能门槛：原生 GTK vs Tauri（同一台 runner）", "",
  `种子：会话 A ${results.seed?.a?.events ?? "—"} 个事件 / ${results.seed?.a?.turns ?? "—"} 轮；会话 B ${results.seed?.b?.events ?? "—"} 个事件。显示：${results.env.display}。`, "",
  "| 项 | 原生 | Tauri | 绝对线 | 不差于 Tauri | 结论 |", "|---|---:|---:|---|---|---|",
  ...rows.map((r) => `| ${r.name} | ${fmt(r.native)} | ${fmt(r.tauri)} | ${r.absolute} | ${r.vsTauri == null ? "—" : r.vsTauri ? "是" : "否"} | ${r.pass ? "✅" : "❌"} |`),
  "", `原生错误：${n.error ?? "无"}；Tauri 错误：${t.error ?? "无"}${reason ? `；中止：${reason}` : ""}`, "",
  `**门槛：${results.gate.pass ? "通过" : "未通过"}**`, "",
].join("\n");
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
console.log(results.gate.pass ? "GATE_PASS" : "GATE_FAIL");
process.exit(0);
}
