#!/usr/bin/env node
// 为 Tauri 桌面壳准备构建输入（desktop/tauri/README.md）：
//   1. 把 Core 预打包成 core-dist/（scripts/bundle-core.mjs），安装包把它作为资源带上；
//   2. 把当前运行的 Node 复制为 Tauri sidecar：desktop/tauri/src-tauri/binaries/node-<目标三元组>[.exe]。
// 不联网、不读任何密钥。ui/dist 需先用 `npm run build:ui` 生成。
//
//   node scripts/prepare-tauri.mjs                      目标三元组取 `rustc -vV` 的 host
//   node scripts/prepare-tauri.mjs --target <三元组>     交叉打包时指定
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleCore } from "./bundle-core.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN_DIR = join(ROOT, "desktop", "tauri", "src-tauri", "binaries");

function hostTriple() {
  const out = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const line = out.split("\n").find((l) => l.startsWith("host:"));
  if (!line) throw new Error("rustc -vV did not report a host triple");
  return line.slice(5).trim();
}

function sidecarName(triple) {
  if (!/^[\w.-]+$/.test(triple)) throw new Error(`invalid target triple: ${triple}`);
  return `node-${triple}${triple.includes("windows") ? ".exe" : ""}`;
}

function main() {
  const i = process.argv.indexOf("--target");
  const triple = i > 0 ? process.argv[i + 1] : hostTriple();
  if (!existsSync(join(ROOT, "ui", "dist", "index.html"))) throw new Error("ui/dist is missing: run `npm run build:ui` first");
  bundleCore();
  mkdirSync(BIN_DIR, { recursive: true });
  const target = join(BIN_DIR, sidecarName(triple));
  copyFileSync(process.execPath, target);
  if (process.platform !== "win32") chmodSync(target, 0o755);
  console.log(`tauri sidecar: ${target} (${(statSync(target).size / 1048576).toFixed(1)} MB, Node ${process.version})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(String(e?.message ?? e));
    process.exit(1);
  }
}
