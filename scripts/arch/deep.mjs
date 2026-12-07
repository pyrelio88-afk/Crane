// 深度检查：madge（循环）、knip（死代码）、dependency-cruiser（依赖方向）。
// 全部使用仓库 devDependencies 中锁定的版本（package.json），不经 npx 联网。
// 任何一步运行失败或输出无法解析，都记入 failures（调用方以非零码退出），绝不当作 0。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// 包目录：仓库根的 node_modules（部分包的 exports 不暴露 package.json，不能用 require.resolve 定位）。
const MODULES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules");
const pkgDir = (name) => join(MODULES, name);

function load(name, failures) {
  if (existsSync(join(pkgDir(name), "package.json"))) return true;
  // 同一工具会被调用多次（madge：src 与 ui/src；knip：含测试与 --production），未安装只报一次。
  const msg = `${name}: 未安装（${pkgDir(name)} 不存在；运行 npm install，版本锁定见 package.json devDependencies）`;
  if (!failures.includes(msg)) failures.push(msg);
  return false;
}

/** 把环转成与起点无关的规范形式，便于和基线比对。 */
function canonicalCycle(cycle) {
  let best = null;
  for (let i = 0; i < cycle.length; i++) {
    const rot = [...cycle.slice(i), ...cycle.slice(0, i)].join(" > ");
    if (best === null || rot < best) best = rot;
  }
  return best ?? "";
}

async function madgeCycles(root, dir, failures) {
  const label = `madge ${dir}`;
  const abs = join(root, dir);
  if (!existsSync(abs)) return { cycles: [], skipped: [] };
  if (!load("madge", failures)) return null;
  try {
    const madge = require("madge");
    const tsConfig = join(root, dir.split("/")[0] === "ui" ? "ui/tsconfig.json" : "tsconfig.json");
    const res = await madge(abs, { fileExtensions: ["ts", "tsx", "mjs", "js"], ...(existsSync(tsConfig) ? { tsConfig } : {}) });
    const cycles = res.circular();
    if (!Array.isArray(cycles)) { failures.push(`${label}: 期望数组，得到 ${typeof cycles}`); return null; }
    // skipped = madge 无法解析的依赖；新增的 skipped 会让环静默漏检，所以与基线比对（见 ratchet.mjs）。
    return { cycles, skipped: [...(res.warnings().skipped ?? [])].sort() };
  } catch (error) {
    failures.push(`${label}: 运行失败（${error.message}）`);
    return null;
  }
}

function knipCounts(root, production, failures) {
  const label = production ? "knip --production" : "knip";
  if (!load("knip", failures)) return null;
  if (!existsSync(join(root, "knip.json"))) { failures.push(`${label}: 缺少 knip.json`); return null; }
  const bin = join(pkgDir("knip"), "bin", "knip.js");
  const r = spawnSync(process.execPath, [bin, "--config", "knip.json", "--no-exit-code", "--no-progress", "--reporter", "json", ...(production ? ["--production"] : [])], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    const why = (r.stderr || r.error?.message || "").trim().split("\n").slice(-3).join(" | ");
    failures.push(`${label}: 退出码 ${r.status ?? "?"}（${why || "无输出"}）`);
    return null;
  }
  try {
    const out = r.stdout;
    const data = JSON.parse(out.slice(out.indexOf("{")));
    if (!Array.isArray(data.files) || !Array.isArray(data.issues)) throw new Error("JSON 缺少 files/issues 字段（knip 输出格式变化？）");
    // 逐项名单（文件#导出名），棘轮按集合比较：删一个旧死导出再加一个新的，总数不变也会被拒绝。
    const list = (k) => [...new Set(data.issues.flatMap((it) => (it[k] ?? []).map((e) => `${it.file}#${e.name}`)))].sort();
    const exportList = list("exports"), typeList = list("types"), fileList = [...data.files].sort();
    return { files: fileList.length, exports: exportList.length, types: typeList.length, fileList, exportList, typeList };
  } catch (error) {
    failures.push(`${label}: 输出无法解析（${error.message}）`);
    return null;
  }
}

async function depViolations(root, failures) {
  if (!load("dependency-cruiser", failures)) return null;
  const configFile = join(root, ".dependency-cruiser.cjs");
  if (!existsSync(configFile)) { failures.push("dependency-cruiser: 缺少 .dependency-cruiser.cjs"); return null; }
  const prev = process.cwd();
  try {
    const { cruise } = await import("dependency-cruiser");
    const extract = (await import("dependency-cruiser/config-utl/extract-depcruise-config")).default;
    const ruleSet = await extract(configFile);
    const targets = ["ui/src", "src"].filter((d) => existsSync(join(root, d)));
    process.chdir(root);
    const res = await cruise(targets, { ...ruleSet.options, validate: true, ruleSet, outputType: "json" });
    const out = typeof res.output === "string" ? JSON.parse(res.output) : res.output;
    if (!out?.summary || !Array.isArray(out.summary.violations)) throw new Error("结果缺少 summary.violations");
    if (out.summary.error === undefined) throw new Error("结果缺少 summary.error");
    return out.summary.violations
      .map((v) => ({ rule: v.rule.name, from: v.from, to: v.to, ...(v.cycle ? { cycle: v.cycle.map((c) => c.name ?? c) } : {}) }))
      .sort((a, b) => `${a.rule}${a.from}${a.to}`.localeCompare(`${b.rule}${b.from}${b.to}`));
  } catch (error) {
    failures.push(`dependency-cruiser: 运行失败（${error.message}）`);
    return null;
  } finally {
    process.chdir(prev);
  }
}

/** sections: 需要跑的子集（madge/knip/deps）。返回值中失败的项为 null，原因在 failures。 */
export async function collectDeep(root, sections, failures) {
  const out = {};
  if (sections.has("madge")) {
    const src = await madgeCycles(root, "src", failures);
    const ui = await madgeCycles(root, "ui/src", failures);
    out.cycles = {
      src: src ? src.cycles.map(canonicalCycle).sort() : null,
      // ui/src 通过类型 import 拉入 ../../src 的文件；完全落在 src/ 的环归 src 统计。
      ui: ui ? ui.cycles.filter((c) => c.every((p) => !p.startsWith(".."))).map(canonicalCycle).sort() : null,
      skipped: src && ui ? [...src.skipped.map((s) => `src: ${s}`), ...ui.skipped.map((s) => `ui/src: ${s}`)] : null,
    };
  }
  if (sections.has("knip")) out.knip = { withTests: knipCounts(root, false, failures), production: knipCounts(root, true, failures) };
  if (sections.has("deps")) out.deps = await depViolations(root, failures);
  return out;
}

