// Reads apple/perf/.out/metrics-*.jsonl and prints the native-vs-web table (Markdown), plus the gate verdict.
// The gate: on the same runner, the native client is not slower / heavier than the web UI (headed Chromium) on any
// scenario. Only measured numbers are printed; nothing is extrapolated.
import { readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

const OUT = resolve(process.argv[2] ?? "apple/perf/.out");
const runs = {};
for (const f of readdirSync(OUT).filter((f) => /^metrics-.*\.jsonl$/.test(f))) {
  const lines = readFileSync(join(OUT, f), "utf8").trim().split("\n").filter(Boolean);
  const last = JSON.parse(lines.at(-1));
  runs[last.client] = last;
}
const native = Object.values(runs).filter((r) => r.client.startsWith("native-"));
// CI launches each native app once before the measured run (first launch after install); shown, not gated
const warm = (c) => runs[`warmup-${c.client}`];
const web = Object.values(runs).filter((r) => r.client.startsWith("web-"));
const get = (o, path) => path.split(".").reduce((v, k) => (v == null ? v : v[k]), o);
const rowsDef = [
  ["冷启动到首屏 (ms)", (r) => get(r, "coldStart.processStartToFirstScreenMs") ?? get(r, "coldStart.pageLoadToFirstScreenMs")],
  ["网页含浏览器启动 (ms)", (r) => get(r, "coldStart.browserLaunchToFirstScreenMs")],
  ["打开长会话 A (ms)", (r) => r.openLongMs],
  ["打开长会话 B (ms)", (r) => r.openSecondLongMs],
  ["跳到最早 (ms)", (r) => r.jumpToEarliestMs],
  ["切换会话 中位数 (ms)", (r) => get(r, "switch.medianMs")],
  ["切换会话 最大 (ms)", (r) => get(r, "switch.maxMs")],
  ["流式 600 段 总帧数", (r) => get(r, "stream.frames")],
  ["流式 >33ms 帧", (r) => get(r, "stream.framesOver33ms")],
  ["流式 >50ms 帧", (r) => get(r, "stream.framesOver50ms")],
  ["流式 p95 帧 (ms)", (r) => get(r, "stream.p95FrameMs")],
  ["流式 最长帧 (ms)", (r) => get(r, "stream.maxFrameMs")],
  ["流式 总耗时 (ms)", (r) => get(r, "stream.totalMs")],
  ["内存 空闲 (MB)", (r) => get(r, "memoryIdle.physFootprintMB") ?? get(r, "memoryIdle.totalRssMB")],
  ["内存 打开 A 后 (MB)", (r) => get(r, "memoryAfterOpen.physFootprintMB") ?? get(r, "memoryAfterOpen.totalRssMB")],
  ["内存 结束 (MB)", (r) => get(r, "memoryEnd.physFootprintMB") ?? get(r, "memoryEnd.totalRssMB")],
  ["常驻 RSS 打开 A 后 (MB)", (r) => get(r, "memoryAfterOpen.residentMB") ?? get(r, "memoryAfterOpen.totalRssMB")],
  ["网页渲染进程 RSS 打开 A 后 (MB)", (r) => get(r, "memoryAfterOpen.contentRssMB")],
  ["网页 JS 堆 打开 A 后 (MB)", (r) => get(r, "memoryAfterOpen.jsHeapUsedMB")],
];
const cols = [...native, ...web];
let md = `## 对话区性能门槛（同一台 runner）\n\n| 指标 | ${cols.map((c) => c.client).join(" | ")} |\n|---|${cols.map(() => "---:").join("|")}|\n`;
if (cols.some((c) => warm(c))) {
  md += `| 首次启动到首屏（装完第一次，预热，不计入判定）(ms) | ${cols.map((c) => get(warm(c), "coldStart.processStartToFirstScreenMs") ?? "—").join(" | ")} |\n`;
}
for (const [name, f] of rowsDef) {
  const vals = cols.map((c) => f(c));
  if (vals.every((v) => v == null)) continue;
  md += `| ${name} | ${vals.map((v) => (v == null ? "—" : v)).join(" | ")} |\n`;
}
for (const c of cols) if (!c.ok) md += `\n**${c.client} 未跑完**：${String(c.error).slice(0, 600)}\n`;

// verdict: native vs the headed Chromium web UI on the same runner (the first web run if that is missing)
const ref = web.find((w) => w.client === "web-chromium") ?? web[0];
const checks = [
  ["冷启动", (r) => get(r, "coldStart.processStartToFirstScreenMs"), (w) => get(w, "coldStart.pageLoadToFirstScreenMs")],
  ["打开长会话", (r) => r.openLongMs, (w) => w.openLongMs],
  ["跳到最早", (r) => r.jumpToEarliestMs, (w) => w.jumpToEarliestMs],
  ["切换中位数", (r) => get(r, "switch.medianMs"), (w) => get(w, "switch.medianMs")],
  ["流式 >33ms 帧", (r) => get(r, "stream.framesOver33ms"), (w) => get(w, "stream.framesOver33ms")],
  ["常驻内存 RSS（打开 A 后）", (r) => get(r, "memoryAfterOpen.residentMB"), (w) => get(w, "memoryAfterOpen.totalRssMB")],
];
let pass = native.length > 0 && !!ref && native.every((n) => n.ok) && ref.ok;
md += `\n### 门槛判定（原生 对 ${ref?.client ?? "无网页数据"}）\n\n| 平台 | 项 | 原生 | 网页 | 结果 |\n|---|---|---:|---:|---|\n`;
for (const n of native) {
  for (const [name, fn, fw] of checks) {
    const a = fn(n), b = ref ? fw(ref) : null;
    const ok = a != null && b != null && a <= b;
    if (!ok) pass = false;
    md += `| ${n.platform} | ${name} | ${a ?? "—"} | ${b ?? "—"} | ${a == null || b == null ? "缺数据" : ok ? "通过" : "未通过"} |\n`;
  }
  // absolute lines (independent of the web numbers)
  const frames = get(n, "stream.frames"), over = get(n, "stream.framesOver33ms");
  const abs = [
    ["打开长会话 ≤1500 ms", n.openLongMs, (v) => v <= 1500],
    ["流式 >33ms 帧 ≤1%", frames ? Math.round((over / frames) * 10000) / 100 + "%" : null, () => frames > 0 && over / frames <= 0.01],
    ["跳到最早 ≤500 ms", n.jumpToEarliestMs, (v) => v <= 500],
    ["切换中位数 ≤150 ms", get(n, "switch.medianMs"), (v) => v <= 150],
    ["切换最大 ≤500 ms", get(n, "switch.maxMs"), (v) => v <= 500],
  ];
  for (const [name, v, ok] of abs) {
    const good = v != null && ok(v);
    if (!good) pass = false;
    md += `| ${n.platform} | ${name} | ${v ?? "—"} | | ${v == null ? "缺数据" : good ? "通过" : "未通过"} |\n`;
  }
  if (get(n, "stream.lastSegmentShown") === false) { pass = false; md += `| ${n.platform} | 流式最后一段已显示 | 否 | | 未通过 |\n`; }
}
md += `\n**门槛：${pass ? "通过" : "未通过"}**\n`;
console.log(md);
writeFileSync(join(OUT, "summary.md"), md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
writeFileSync(join(OUT, "gate.json"), JSON.stringify({ pass, runs }, null, 2));
if (!pass) process.exitCode = 1;
