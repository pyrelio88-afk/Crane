#!/usr/bin/env node
// Crane 架构指标与棘轮门禁（R0 指标脚本 + R1-01 棘轮）。定义见 docs/architecture/METRICS.md，决策见 docs/adr/0001、0002、0004。
//
//   node scripts/arch-metrics.mjs                    只算静态指标并打印表格（秒级，只读）
//   node scripts/arch-metrics.mjs --deep             另跑 madge / knip / dependency-cruiser（仓库 devDependencies 锁定版本）
//   node scripts/arch-metrics.mjs --check            门禁（= npm run arch）：全部指标与 scripts/arch-baseline.json 比对，
//                                                    超出基线 → 退出码 1，并逐条打印文件与数值；
//                                                    工具失败（未安装、运行失败、输出无法解析）→ 退出码 2，stderr 写明原因。
//   node scripts/arch-metrics.mjs --update-baseline  重新测量并把基线只往下调；任何一项要调高 → 退出码 1，
//                                                    除非同时给出 --allow-raise --reason="<理由>"（缺理由 → 退出码 2）；
//                                                    调高的条目、理由与日期追加到基线的 raised 数组。
//   --only=static|madge,knip,deps   只跑列出的深度检查（诊断用，静态指标总会检查）。与 --check 同用时，
//                                    即使没有超出项也以退出码 3 结束，并注明“部分检查，不是门禁结果”。
//   --root=<dir> --baseline=<file>   对其他目录/基线运行（测试用）
//   --logs <门禁日志目录>  追加测试数量；--json 以 JSON 输出
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectStatic, sumValues } from "./arch/collect.mjs";
import { collectDeep } from "./arch/deep.mjs";
import { baselineFrom, compare, updateBaseline } from "./arch/ratchet.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const ROOT = resolve(opt("root") ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
const BASELINE = resolve(opt("baseline") ?? join(ROOT, "scripts/arch-baseline.json"));
const check = args.includes("--check");
const update = args.includes("--update-baseline");
const allowRaise = args.includes("--allow-raise");
const reason = (opt("reason") ?? "").trim();
const asJson = args.includes("--json");
const logsIdx = args.indexOf("--logs");
const logsDir = logsIdx >= 0 ? resolve(args[logsIdx + 1] ?? "") : "";
const ALL = ["madge", "knip", "deps"];
const only = opt("only");
const sections = new Set(only ? only.split(",").filter((s) => s !== "static") : check || update || args.includes("--deep") ? ALL : []);
for (const s of sections) if (!ALL.includes(s)) { console.error(`arch-metrics: 未知检查 ${s}（可选 static,${ALL.join(",")}）`); process.exit(2); }
if (update && only) { console.error("arch-metrics: --update-baseline 必须测量全部指标，不能与 --only 同用"); process.exit(2); }
if (allowRaise && !reason) { console.error('arch-metrics: --allow-raise 必须同时给出 --reason="<调高理由>"（写入基线 raised 数组）'); process.exit(2); }
const PARTIAL_RC = 3; // --check --only=… 通过：不是门禁结果，不能返回 0

const failures = [];
let cur;
try {
  cur = collectStatic(ROOT);
} catch (error) {
  console.error(`arch-metrics: 静态指标采集失败（${error.message}）`);
  process.exit(2);
}
Object.assign(cur, await collectDeep(ROOT, sections, failures));

// ---------- 工具失败：一律非零退出，绝不当作 0 或跳过 ----------
if (failures.length) {
  for (const f of failures) console.error(`arch-metrics: 工具失败 — ${f}`);
  if (check || update) { console.error("arch-metrics: 检查未完成（退出码 2）"); process.exit(2); }
  process.exitCode = 2;
}

if (check || update) {
  let base;
  try {
    base = JSON.parse(readFileSync(BASELINE, "utf8"));
  } catch (error) {
    if (!(update && !existsSync(BASELINE))) { console.error(`arch-metrics: 无法读取基线 ${BASELINE}（${error.message}）`); process.exit(2); }
    base = null;
  }
  if (update) {
    const { next, raises } = base ? updateBaseline(base, cur) : { next: baselineFrom(cur, null), raises: [] };
    if (raises.length && !allowRaise) {
      console.error('arch-metrics: 以下项目会调高基线，已拒绝（如确有必要，加 --allow-raise --reason="<理由>"）：');
      for (const r of raises) console.error(`  ✗ ${r}`);
      process.exit(1);
    }
    if (raises.length) {
      for (const r of raises) console.warn(`  ↑ 已按 --allow-raise 调高：${r}`);
      next.raised.push({ date: new Date().toLocaleDateString("sv-SE"), reason, items: raises });
    }
    writeFileSync(BASELINE, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`arch-metrics: 已写入 ${BASELINE}${raises.length ? `（调高 ${raises.length} 项，已记入 raised：${reason}）` : ""}`);
    process.exit(0);
  }
  const { errors, notes } = compare(base, cur);
  const partial = only ? `（部分检查，不是门禁结果：仅 ${only}）` : "";
  if (errors.length) {
    console.error(`arch: 超出棘轮基线 ${errors.length} 项${partial}（基线 ${BASELINE}）：`);
    for (const e of errors) console.error(`  ✗ ${e}`);
    console.error("修复超出项；只有在确认数值下降时才运行 --update-baseline。");
    process.exit(1);
  }
  if (notes.length) {
    console.log(`arch: ${notes.length} 项低于基线，可运行 node scripts/arch-metrics.mjs --update-baseline 下调：`);
    for (const n of notes.slice(0, 40)) console.log(`  ↓ ${n}`);
    if (notes.length > 40) console.log(`  …另有 ${notes.length - 40} 项`);
  }
  const k = cur.knip?.withTests;
  console.log(`arch: OK${partial} — 行数/裸色/魔法圆角/CRLF/keyframes${cur.cycles ? `；环 src ${cur.cycles.src.length}、ui ${cur.cycles.ui.length}` : ""}${k ? `；knip ${k.files}/${k.exports}/${k.types}` : ""}${cur.deps ? `；依赖方向违规 ${cur.deps.length}（均已登记）` : ""}`);
  const raised = Array.isArray(base.raised) ? base.raised : [];
  console.log(`arch: 基线调高记录（raised）${raised.length} 条${raised.length ? `，最近一条 ${raised.at(-1).date}：${raised.at(-1).reason}（${raised.at(-1).items?.length ?? 0} 项）` : ""}`);
  if (asJson) console.log(JSON.stringify({ errors, notes, deps: cur.deps ?? null, raised: raised.length }));
  if (only) { console.log(`arch: 部分检查，不是门禁结果（退出码 ${PARTIAL_RC}）；门禁请运行 npm run arch`); process.exit(PARTIAL_RC); }
  process.exit(0);
}

// ---------- 指标表（R0 行为） ----------
const sizes = (list) => list.map((p) => ({ path: p, lines: cur.lines[p] })).sort((a, b) => b.lines - a.lines);
const S = Object.fromEntries(Object.entries(cur.groups).map(([k, v]) => [k, sizes(v)]));
const over = (k) => S[k].filter((f) => f.lines > 400).length;
const ROUND_CSS = ["tokens", "system", "r176", "r177", "r177-bot-net", "r178", "r179", "modes", "workspace"].map((n) => `ui/src/styles/${n}.css`);
const roundLines = Object.fromEntries(ROUND_CSS.filter((p) => cur.lines[p] !== undefined).map((p) => [p, cur.lines[p]]));
const dupFile = join(ROOT, "docs/architecture/DUPLICATES.md");
const metrics = {
  maxLinesSrc: S.src[0], maxLinesUi: S.ui[0], maxLinesCss: S.css[0],
  over400: { src: over("src"), ui: over("ui"), css: over("css"), desktop: over("desktop") },
  crlf: cur.crlf.length,
  rawHex: { css: sumValues(cur.rawHex.css), ts: sumValues(cur.rawHex.ts), cssByFile: cur.rawHex.css, tsByFile: cur.rawHex.ts },
  magicRadius: { css: sumValues(cur.magicRadius.css), tsx: sumValues(cur.magicRadius.tsx) },
  unusedKeyframes: cur.unusedKeyframes,
  roundCss: { files: roundLines, total: sumValues(roundLines) },
  duplicates: existsSync(dupFile) ? (readFileSync(dupFile, "utf8").match(/^\|\s*D-\d+\s*\|/gm) ?? []).length : null,
};
if (cur.cycles) metrics.cycles = { src: cur.cycles.src?.length ?? null, uiOwn: cur.cycles.ui?.length ?? null, srcList: cur.cycles.src };
if (cur.knip) metrics.knip = cur.knip;
if (cur.deps !== undefined) metrics.dependencyViolations = cur.deps;

if (logsDir) {
  const readLog = (f) => (existsSync(join(logsDir, f)) ? readFileSync(join(logsDir, f), "utf8") : "");
  const core = readLog("test-core.log"), ui = readLog("test-ui.log");
  const n = (re, t) => Number(re.exec(t)?.[1] ?? NaN);
  metrics.tests = {
    core: { tests: n(/^# tests (\d+)/m, core), pass: n(/^# pass (\d+)/m, core), fail: n(/^# fail (\d+)/m, core), skipped: n(/^# skipped (\d+)/m, core) },
    ui: { files: n(/Test Files\s+(\d+) passed/, ui), pass: n(/Tests\s+(\d+) passed/, ui), skipped: n(/(\d+) skipped/, ui) },
  };
}
if (failures.length) metrics.failures = failures;

if (asJson) {
  console.log(JSON.stringify(metrics, null, 2));
} else {
  const shown = (v) => v ?? "失败";
  const rows = [
    ["最大文件行数 src/", `${metrics.maxLinesSrc?.lines} (${metrics.maxLinesSrc?.path})`],
    ["最大文件行数 ui/src（TS/TSX，非测试）", `${metrics.maxLinesUi?.lines} (${metrics.maxLinesUi?.path})`],
    ["最大文件行数 ui/src（CSS）", `${metrics.maxLinesCss?.lines} (${metrics.maxLinesCss?.path})`],
    [">400 行文件数 src/", metrics.over400.src],
    [">400 行文件数 ui/src TS/TSX（非测试）", metrics.over400.ui],
    [">400 行文件数 ui/src CSS", metrics.over400.css],
    [">400 行文件数 desktop/", metrics.over400.desktop],
    ["CRLF 文件数", metrics.crlf],
    ["裸十六进制色值 CSS（tokens.css 以外）", metrics.rawHex.css],
    ["裸十六进制色值 TS/TSX（非测试、非 generated）", metrics.rawHex.ts],
    ["魔法圆角 CSS / TSX", `${metrics.magicRadius.css} / ${metrics.magicRadius.tsx}`],
    ["未使用 @keyframes", metrics.unusedKeyframes.length],
    ["轮次样式文件总行数", metrics.roundCss.total],
    ["重复实现条目（DUPLICATES.md）", metrics.duplicates ?? "n/a"],
  ];
  if (metrics.cycles) rows.push(["循环依赖 src/ / ui/src 自身", `${shown(metrics.cycles.src)} / ${shown(metrics.cycles.uiOwn)}`]);
  if (metrics.knip) {
    const k = metrics.knip;
    rows.push(["knip（含测试入口）死文件/导出/类型", k.withTests ? `${k.withTests.files} / ${k.withTests.exports} / ${k.withTests.types}` : "失败"]);
    rows.push(["knip --production 死文件/导出/类型", k.production ? `${k.production.files} / ${k.production.exports} / ${k.production.types}` : "失败"]);
  }
  if (metrics.dependencyViolations !== undefined) rows.push(["依赖方向违规（dependency-cruiser）", metrics.dependencyViolations?.length ?? "失败"]);
  if (metrics.tests) {
    const t = metrics.tests;
    rows.push(["test:core 总/过/失败/跳过", `${t.core.tests} / ${t.core.pass} / ${t.core.fail} / ${t.core.skipped}`]);
    rows.push(["test:ui 文件/通过/跳过", `${t.ui.files} / ${t.ui.pass} / ${t.ui.skipped}`]);
  }
  console.log("| 指标 | 值 |\n| --- | --- |");
  for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
}
