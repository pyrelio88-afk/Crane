// 冻结资产截图的像素指纹与比对（R1-05，ADR-0003）。PNG 编解码复用仓库规范实现 desktop/png.mjs，
// 这里不再自带编解码。哈希按解码后的 RGBA 计算，不按 PNG 字节（同一画面换一种压缩，像素不变）。
import { createHash } from "node:crypto";

interface Rgba { width: number; height: number; data: Uint8Array }
/** 基线里每张图记录的信息：尺寸、整图像素 SHA-256、每 band 行一段的像素哈希（定位差异行）。 */
interface ImageFingerprint { width: number; height: number; sha256: string; band: number; bands: string[] }
type Verdict = { status: "OK" } | { status: "MISSING" } | { status: "SIZE"; detail: string } | { status: "DIFF"; rows: Array<[number, number]>; bandsChanged: number };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export function fingerprint(img: Rgba, band = 32): ImageFingerprint {
  const rowBytes = img.width * 4, bands: string[] = [];
  for (let y = 0; y < img.height; y += band) bands.push(sha(img.data.subarray(y * rowBytes, Math.min(img.height, y + band) * rowBytes)).slice(0, 16));
  return { width: img.width, height: img.height, sha256: sha(img.data), band, bands };
}

/** 两张同尺寸图逐像素比较（阈值 0：任一通道不同即计 1 像素）；可选输出红色差异图。 */
export function pixelDiff(a: Rgba, b: Rgba, withImage = false): { count: number; image: Rgba | null } {
  if (a.width !== b.width || a.height !== b.height) throw new Error("尺寸不同，无法逐像素比较");
  const out = withImage ? new Uint8Array(a.data.length) : null;
  let count = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const same = a.data[i] === b.data[i] && a.data[i + 1] === b.data[i + 1] && a.data[i + 2] === b.data[i + 2] && a.data[i + 3] === b.data[i + 3];
    if (!same) count++;
    if (!out) continue;
    const l = 255 - (255 - (a.data[i] * 3 + a.data[i + 1] * 6 + a.data[i + 2]) / 10) * 0.1;
    out.set(same ? [l, l, l, 255] : [255, 0, 0, 255], i);
  }
  return { count, image: out ? { width: a.width, height: a.height, data: out } : null };
}

/** 与基线指纹比较：尺寸 → 整图哈希 → 定位变化的行段。 */
export function compareFingerprint(base: ImageFingerprint, cur: ImageFingerprint | null): Verdict {
  if (!cur) return { status: "MISSING" };
  if (base.width !== cur.width || base.height !== cur.height) return { status: "SIZE", detail: `${base.width}x${base.height} -> ${cur.width}x${cur.height}` };
  if (base.sha256 === cur.sha256) return { status: "OK" };
  const rows: Array<[number, number]> = [];
  base.bands.forEach((h, i) => { if (cur.bands[i] !== h) rows.push([i * base.band, Math.min(base.height, (i + 1) * base.band) - 1]); });
  return { status: "DIFF", rows, bandsChanged: rows.length };
}
