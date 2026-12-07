#!/usr/bin/env node
// 把 Core（src/cli.ts）和插件 worker（src/plugins/worker-runner.ts）预打包成两个 .mjs，放在 core-dist/。
// 桌面端优先运行它：启动时不再逐个加载并去类型 100+ 个 .ts 文件，冷启动约快 4 倍、常驻内存约省 2/3。
// core-dist/ 与 src/ 同级，所以 Core 里按 import.meta.url 找 ../ui/dist、../roles、../package.json 的路径保持不变。
//
//   node scripts/bundle-core.mjs            输出到 <repo>/core-dist
//   node scripts/bundle-core.mjs --out DIR  输出到 DIR（DIR 必须与 src/ 同级才能找到 ui/dist 等资源）
import { createRequire } from "node:module";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadEsbuild() {
  // esbuild 随 ui 的 vite 一起安装；Core 本身没有运行时依赖。
  const req = createRequire(join(ROOT, "ui", "package.json"));
  try {
    return req("esbuild");
  } catch {
    throw new Error("esbuild not found: run `npm --prefix ui ci` first");
  }
}

/** Bundle the Core into `out`. Returns the output file paths and sizes. */
export function bundleCore({ out = join(ROOT, "core-dist"), log = console.log } = {}) {
  out = resolve(out);
  const esbuild = loadEsbuild();
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const entries = [
    { in: join(ROOT, "src", "cli.ts"), out: "cli" },
    { in: join(ROOT, "src", "plugins", "worker-runner.ts"), out: "worker-runner" },
  ];
  esbuild.buildSync({
    entryPoints: entries,
    outdir: out,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    legalComments: "none",
    logLevel: "warning",
  });
  const files = entries.map((e) => {
    const file = join(out, `${e.out}.mjs`);
    return { file, bytes: statSync(file).size };
  });
  for (const f of files) log(`core-dist: ${f.file} (${(f.bytes / 1024).toFixed(0)} KB)`);
  return { out, files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--out");
  try {
    bundleCore(i > 0 ? { out: process.argv[i + 1] } : {});
  } catch (e) {
    console.error(String(e?.message ?? e));
    process.exit(1);
  }
}
