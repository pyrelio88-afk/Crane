// 网页版对照：在同一台 runner 上，用 Playwright 打开同一个夹具里的 Core 网页界面，跑与原生 App 完全相同的场景
// （apple/CraneKit/Sources/CraneKit/Perf/PerfScenario.swift），指标交回夹具控制口。
//
//   node apple/perf/web-bench.mjs --control http://127.0.0.1:<port> [--engine chromium|webkit] [--headed]
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const control = arg("--control");
const engine = arg("--engine", "chromium");
const headed = process.argv.includes("--headed");
if (!control) throw new Error("--control is required");
const client = `web-${engine}${headed ? "" : "-headless"}`;

const post = async (kind, body) => {
  await fetch(`${control}/${kind}?client=${client}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }).catch(() => {});
};
const log = (line) => { console.log(`[${client}] ${line}`); return post("log", line); };
const round1 = (v) => Math.round(v * 10) / 10;

/** RSS (MB) of a process tree: all descendants of `root`, plus the content (renderer / WebContent) processes. */
function treeMemory(root) {
  let out = "";
  try { out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,command="], { encoding: "utf8", maxBuffer: 16 << 20 }); } catch { return null; }
  const procs = out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], rss: +m[3], cmd: m[4] }));
  const kids = new Map();
  for (const p of procs) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const tree = [];
  const walk = (pid) => { for (const c of kids.get(pid) ?? []) { tree.push(c); walk(c.pid); } };
  const self = procs.find((p) => p.pid === root);
  if (self) tree.push(self);
  walk(root);
  const content = tree.filter((p) => /--type=renderer|WebContent|WebKitWebProcess/.test(p.cmd));
  const mb = (kb) => round1(kb / 1024);
  return {
    totalRssMB: mb(tree.reduce((a, p) => a + p.rss, 0)), processes: tree.length,
    contentRssMB: mb(content.reduce((a, p) => a + p.rss, 0)), contentProcesses: content.length,
  };
}

const info = await (await fetch(`${control}/info`)).json();
const [A, B] = info.sessions;
const pw = await import("playwright");
const tLaunch = performance.now();
const server = await pw[engine].launchServer({ headless: !headed });
const browserPid = server.process().pid;
const browser = await pw[engine].connect(server.wsEndpoint());
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
page.on("crash", () => { console.error("[crash] page crashed"); post("log", "page crashed"); });
const result = { client, platform: `macOS ${engine}${headed ? "" : " headless"}` };

const twoFrames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const rows = () => page.locator(".crane-thread-scroll [data-event-id]");
const sidebarItem = (title) => page.locator("aside, nav").getByText(title, { exact: true }).first();
async function memory() {
  const m = treeMemory(browserPid) ?? {};
  if (engine === "chromium") {
    try {
      const cdp = await context.newCDPSession(page);
      await cdp.send("HeapProfiler.collectGarbage");
      const heap = await cdp.send("Runtime.getHeapUsage");
      m.jsHeapUsedMB = round1(heap.usedSize / 1048576);
      await cdp.detach();
    } catch { /* not available */ }
  }
  return m;
}
async function open(s) {
  await sidebarItem(s.title).click();
  await page.getByText(s.lastMarker, { exact: false }).first().waitFor({ timeout: 120_000 });
  await twoFrames();
}

try {
  // cold start: with a running browser (page only) and including the browser launch
  const tGoto = performance.now();
  await page.goto(info.base + "/");
  await sidebarItem(A.title).waitFor({ timeout: 60_000 });
  await twoFrames();
  const now = performance.now();
  result.coldStart = { pageLoadToFirstScreenMs: round1(now - tGoto), browserLaunchToFirstScreenMs: round1(now - tLaunch) };
  // the first-run guide would cover part of the screen; it is not part of the scenario
  const guide = page.getByRole("complementary", { name: "新手引导" });
  if (await guide.count()) await guide.getByRole("button", { name: "跳过引导" }).click().catch(() => {});
  result.memoryIdle = await memory();

  let t = performance.now();
  await open(A);
  result.openLongMs = round1(performance.now() - t);
  result.openLongRows = await rows().count();
  await log(`open A ${result.openLongMs} ms`);
  await page.waitForTimeout(300);
  result.memoryAfterOpen = await memory();

  // jump to the earliest row: the web UI mounts the newest 150 rows; older ones come from 「显示更早的 N 条」
  t = performance.now();
  let clicks = 0;
  for (;;) {
    const more = page.getByRole("button", { name: /显示更早的 \d+ 条/ });
    if (!(await more.count())) break;
    const before = await rows().count();
    await more.first().click();
    clicks++;
    await page.waitForFunction((n) => document.querySelectorAll(".crane-thread-scroll [data-event-id]").length > n, before, { timeout: 120_000 });
  }
  await page.locator(".crane-thread-scroll").evaluate((el) => { el.scrollTop = 0; });
  await page.getByText(A.title, { exact: false }).first().waitFor();
  await twoFrames();
  result.jumpToEarliestMs = round1(performance.now() - t);
  result.jumpShowEarlierClicks = clicks;
  result.rowsMountedAfterJump = await rows().count();
  await log(`jump earliest ${result.jumpToEarliestMs} ms (${clicks} clicks, ${result.rowsMountedAfterJump} rows)`);
  result.memoryAfterJump = await memory();
  await page.locator(".crane-thread-scroll").evaluate((el) => { el.scrollTop = el.scrollHeight; });

  t = performance.now();
  await open(B);
  result.openSecondLongMs = round1(performance.now() - t);

  const switches = [];
  for (let i = 0; i < 10; i++) {
    const target = i % 2 === 0 ? A : B;
    t = performance.now();
    await open(target);
    switches.push(performance.now() - t);
  }
  const s = switches.slice().sort((a, b) => a - b);
  result.switch = { n: s.length, medianMs: round1((s[4] + s[5]) / 2), maxMs: round1(s.at(-1)), minMs: round1(s[0]) };
  await log(`switch ${switches.map((v) => Math.round(v)).join(",")}`);

  await open(A);
  await page.locator(".crane-thread-scroll").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await twoFrames();
  const rowsBefore = await rows().count();
  await page.evaluate(() => {
    window.__perf = { frames: [], stop: false };
    let last = performance.now();
    const tick = (ts) => { window.__perf.frames.push(ts - last); last = ts; if (!window.__perf.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  t = performance.now();
  const input = page.getByRole("textbox", { name: "开发指令" });
  await input.fill(info.streamPrompt);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.getByText(`流式第 ${info.streamSegments} 段。`).first().waitFor({ timeout: 180_000 });
  await page.getByRole("button", { name: "停止当前轮" }).waitFor({ state: "detached", timeout: 60_000 }).catch(() => {});
  await twoFrames();
  const streamMs = performance.now() - t;
  const frames = (await page.evaluate(() => { window.__perf.stop = true; return window.__perf.frames; })).slice(1);
  const sorted = frames.slice().sort((a, b) => a - b);
  result.stream = {
    frames: frames.length,
    framesOver33ms: frames.filter((d) => d > 33.4).length,
    framesOver50ms: frames.filter((d) => d > 50).length,
    p95FrameMs: round1(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
    maxFrameMs: round1(Math.max(0, ...frames)),
    totalMs: round1(streamMs), segments: info.streamSegments, lastSegmentShown: true,
    rowsAdded: (await rows().count()) - rowsBefore,
  };
  result.memoryEnd = await memory();
  result.ok = true;
} catch (e) {
  result.ok = false;
  result.error = String(e?.stack ?? e).slice(0, 2000);
}
await post("metric", result);
await log("done");
await browser.close().catch(() => {});
await server.close().catch(() => {});
process.exit(result.ok ? 0 : 1);
