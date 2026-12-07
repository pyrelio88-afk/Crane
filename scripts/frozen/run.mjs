#!/usr/bin/env node
// 冻结资产截图基线测试（R1-05，ADR-0003）。`npm run test:frozen`。
//
//   node --experimental-strip-types scripts/frozen/run.mjs                    采集并与 scripts/frozen/baseline.<platform>-<arch>.json 比对
//   … run.mjs --update-baseline [--force]                                    （仅在已接受的提交上）重写本平台基线；已有基线且有差异时需 --force
//   --out=<dir>   截图输出目录（默认 $CRANE_SHOTS_DIR/frozen-<时间戳>，否则 <os.tmpdir()>/crane-frozen-<时间戳>）；不得位于仓库内
//   --dpr=1,2     设备像素比（默认 1,2；基线按 matrix 全量记录，单独跑子集时只比对采集到的图）
//   CRANE_FROZEN_BASELINE_DIR=<dir>  仓库外的基线 PNG 目录：给出差异像素数并在输出目录写 diff-*.png
//
// 仓库只提交 baseline JSON（尺寸、像素 SHA-256、每 32 行一段的像素哈希），PNG 绝不进仓库。
// 退出码：0 = 全部一致；1 = 有图缺失/尺寸不同/像素不同；2 = 工具失败（构建、Chromium、页面运行时报错、基线缺失或无法读取）。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capture, SECTIONS } from "./capture.mjs";
import { decodePNG, encodePNG } from "../../desktop/png.mjs";
import { compareFingerprint, fingerprint, pixelDiff } from "./png.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const args = process.argv.slice(2);
const opt = (n) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const update = args.includes("--update-baseline");
const dprs = (opt("dpr") ?? "1,2").split(",").map(Number);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.resolve(opt("out") ?? (process.env.CRANE_SHOTS_DIR ? path.join(process.env.CRANE_SHOTS_DIR, `frozen-${stamp}`) : path.join(tmpdir(), `crane-frozen-${stamp}`)));
const baselineFile = path.join(HERE, `baseline.${platform()}-${arch()}.json`);
const matrixSha = createHash("sha256").update(readFileSync(path.join(HERE, "matrix.json"))).digest("hex");
const fail = (msg) => { console.error(`test:frozen: ${msg}`); process.exit(2); };

// 先解析软链（输出目录可能尚不存在：解析最近的已存在祖先），再按路径段判断是否位于仓库内。
const real = (p) => { const rest = []; while (!existsSync(p)) { rest.unshift(path.basename(p)); p = path.dirname(p); } return path.join(realpathSync(p), ...rest); };
const rel = path.relative(realpathSync(REPO), real(outDir));
const insideRepo = rel === "" || (rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel));
if (insideRepo) fail(`输出目录 ${outDir} 在仓库内；截图不得进仓库（用 --out 或 CRANE_SHOTS_DIR 指向仓库外）`);

let base = null;
if (existsSync(baselineFile)) {
  try { base = JSON.parse(readFileSync(baselineFile, "utf8")); } catch (error) { fail(`基线 ${baselineFile} 无法解析（${error.message}）`); }
  if (base.matrixSha256 !== matrixSha && !update) fail("matrix.json 与基线记录的不一致：改了矩阵就必须在同一提交里从已接受的提交重采基线");
} else if (!update) {
  fail(`没有本平台的基线 ${path.basename(baselineFile)}。在已接受的提交上运行 --update-baseline 生成（不同机器镜像的字体/Chromium 抗锯齿不同）`);
}

let result;
try {
  result = await capture(REPO, outDir, { dprs, log: (m) => console.warn(m) });
} catch (error) {
  fail(`采集失败：${error.message}`);
}
const current = Object.fromEntries(result.files.map((f) => [path.basename(f), fingerprint(decodePNG(readFileSync(f)))]));
console.log(`截图：${result.files.length} 张 → ${outDir}（Chromium ${result.browserVersion}）`);
if (base && base.chromium !== result.browserVersion) console.warn(`警告：基线采集于 Chromium ${base.chromium}，当前 ${result.browserVersion}；抗锯齿可能不同`);

const pixelDir = process.env.CRANE_FROZEN_BASELINE_DIR ? path.resolve(process.env.CRANE_FROZEN_BASELINE_DIR) : null;
const expected = base ? Object.keys(base.images).filter((f) => dprs.some((d) => f.endsWith(`--${d}x.png`))) : [];
let failures = 0;
for (const f of expected) {
  const v = compareFingerprint(base.images[f], current[f] ?? null);
  let line = `${v.status.padEnd(7)} ${f}`;
  if (v.status === "SIZE") line += `: ${v.detail}`;
  if (v.status === "DIFF") {
    line += `: ${v.bandsChanged} 个 ${base.images[f].band} 行段变化，行 ${v.rows.slice(0, 6).map(([a, b]) => `${a}-${b}`).join(", ")}${v.rows.length > 6 ? " …" : ""}`;
    const ref = pixelDir && path.join(pixelDir, f);
    if (ref && existsSync(ref)) {
      const refImg = decodePNG(readFileSync(ref));
      if (fingerprint(refImg).sha256 !== base.images[f].sha256) line += "；（注意：CRANE_FROZEN_BASELINE_DIR 中的图与 JSON 基线不是同一份）";
      const { count, image } = pixelDiff(refImg, decodePNG(readFileSync(path.join(outDir, f))), true);
      writeFileSync(path.join(outDir, `diff-${f}`), encodePNG(image));
      line += `；${count} px 不同（diff-${f}）`;
    } else line += "；设置 CRANE_FROZEN_BASELINE_DIR 指向仓库外的基线 PNG 可得到差异像素数";
  }
  if (v.status !== "OK") failures++;
  console.log(line);
}
for (const f of Object.keys(current)) if (base && !base.images[f]) console.log(`EXTRA   ${f}（基线中没有，忽略）`);

if (update) {
  if (base && failures && !args.includes("--force")) fail(`${failures} 张图与现有基线不同；确认这是被接受的视觉变化后加 --force 重写（冻结资产原则上不允许变化）`);
  const missing = SECTIONS.flatMap((s) => ["light", "dark"].flatMap((t) => dprs.map((d) => `${s}--${t}--${d}x.png`))).filter((f) => !current[f]);
  if (missing.length) fail(`采集不完整：${missing.join(", ")}`);
  const images = { ...(base?.images ?? {}), ...current };
  writeFileSync(baselineFile, `${JSON.stringify({
    $comment: "冻结资产截图基线（R1-05）。只含像素指纹，PNG 不进仓库。由 `npm run test:frozen -- --update-baseline` 在已接受的提交上生成。",
    platform: platform(), arch: arch(), chromium: result.browserVersion, matrixSha256: matrixSha, dprs: [...new Set([...(base?.dprs ?? []), ...dprs])].sort(),
    images: Object.fromEntries(Object.keys(images).sort().map((k) => [k, images[k]])),
  }, null, 1)}\n`);
  console.log(`已写入 ${path.relative(REPO, baselineFile)}（${Object.keys(images).length} 张）`);
  process.exit(0);
}
console.log(`\n${expected.length} 张比对，${failures} 张不一致`);
process.exit(failures ? 1 : 0);
