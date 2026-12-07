#!/usr/bin/env node
// 构建 Windows 绿色版：dist/Crane/{Crane.exe, node.exe, crane.ico, src/, web/, roles/, bin/, …}
//
//   node desktop/build.mjs                 on Windows: full build (needs .NET Framework 4 csc.exe)
//   node desktop/build.mjs --skip-compile  any OS: stage files + icon only, no Crane.exe / node.exe
//   node desktop/build.mjs --out <dir>     another output directory (default dist/Crane)
//
// Zero dependencies. Fails closed: refuses to clear an output directory it did not create.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { icoFromPNG, readICO, ICO_SIZES } from "./ico.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MARKER = ".crane-dist";
const COPY = ["src", "ui/dist", "roles", "bin", "package.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "README.md"];

export function findCsc(env = process.env) {
  const win = env.WINDIR || env.SystemRoot || "C:\\Windows";
  for (const fw of ["Framework64", "Framework"]) {
    const dir = join(win, "Microsoft.NET", fw, "v4.0.30319");
    if (existsSync(join(dir, "csc.exe"))) return { csc: join(dir, "csc.exe"), dir };
  }
  return null;
}

function size(path) {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const f of readdirSync(path)) n += size(join(path, f));
  return n;
}
const human = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;

/** Build into `out`. Returns a summary; throws with a plain message on any failure. */
export function build({ out = join(ROOT, "dist", "Crane"), skipCompile = false, log = console.log } = {}) {
  out = resolve(out);
  if (!skipCompile && process.platform !== "win32") throw new Error("Crane.exe can only be compiled on Windows (csc.exe). Use --skip-compile to stage files only.");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 6)) throw new Error(`Node ${process.versions.node} is too old to bundle; Crane needs >= 22.6 (24 recommended).`);
  if (existsSync(out)) {
    if (!existsSync(join(out, MARKER)) && readdirSync(out).length) throw new Error(`${out} exists and was not created by this script; refusing to clear it.`);
    rmSync(out, { recursive: true, force: true });
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, MARKER), "created by desktop/build.mjs; safe to delete\n");

  for (const item of COPY) {
    const from = join(ROOT, item);
    if (!existsSync(from)) throw new Error(`missing ${item}`);
    cpSync(from, join(out, item), { recursive: true });
  }

  const uiIcon = join(ROOT, "ui", "public", "icon.png");
  const fallbackIcon = join(ROOT, "web", "icon.png");
  const ico = icoFromPNG(readFileSync(existsSync(uiIcon) ? uiIcon : fallbackIcon));
  const entries = readICO(ico);
  if (entries.map((e) => e.width).join(",") !== ICO_SIZES.join(",")) throw new Error("generated icon is missing sizes");
  writeFileSync(join(out, "crane.ico"), ico);
  log(`crane.ico  ${entries.map((e) => `${e.width}${e.format === "png" ? "p" : ""}`).join(" ")}  ${human(ico.length)}`);

  if (!skipCompile) {
    copyFileSync(process.execPath, join(out, "node.exe"));
    const found = findCsc();
    if (!found) throw new Error("csc.exe not found under %WINDIR%\\Microsoft.NET\\Framework64\\v4.0.30319 (.NET Framework 4 is part of Windows 10/11).");
    const ref = (dll) => `/reference:${join(found.dir, dll)}`;
    execFileSync(found.csc, [
      "/nologo", "/target:winexe", "/optimize+", "/platform:anycpu",
      `/win32icon:${join(out, "crane.ico")}`, `/out:${join(out, "Crane.exe")}`,
      ref("System.dll"), ref("System.Drawing.dll"), ref("System.Windows.Forms.dll"),
      join(ROOT, "desktop", "launcher.cs"),
    ], { stdio: "inherit" });
  } else log("skipped: Crane.exe (csc) and node.exe — staging only");

  const rows = readdirSync(out).filter((f) => f !== MARKER).map((f) => [f, size(join(out, f))]).sort((a, b) => b[1] - a[1]);
  for (const [f, n] of rows) log(`  ${f.padEnd(24)} ${human(n).padStart(9)}`);
  const total = rows.reduce((a, [, n]) => a + n, 0);
  log(`total ${human(total)}  →  ${relative(process.cwd(), out) || out}`);
  return { out, total, files: Object.fromEntries(rows), icon: entries.map((e) => ({ size: e.width, format: e.format, bytes: e.size })) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outAt = args.indexOf("--out");
  try {
    build({ out: outAt >= 0 ? args[outAt + 1] : undefined, skipCompile: args.includes("--skip-compile") });
  } catch (e) {
    console.error(`build failed: ${e.message}`);
    process.exit(1);
  }
}
