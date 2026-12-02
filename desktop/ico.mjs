// 手写 ICO 容器（零依赖）：从 web/icon.png 生成 Windows 多尺寸图标。
// Layout: ICONDIR (6 bytes) + one ICONDIRENTRY (16 bytes) per size + image data.
// 256 px is stored as PNG (Vista+ format, keeps the file small); smaller sizes are stored as
// classic 32-bit BMP/DIB frames, because older consumers (System.Drawing.Icon on .NET Framework,
// some shell paths) pick small frames reliably only as DIBs. Pass format "png" for all-PNG.
import { decodePNG, encodePNG, placeOnSquare, roundCorners, resize } from "./png.mjs";

export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

/** A 32-bit DIB frame: BITMAPINFOHEADER, BGRA rows bottom-up, then the 1-bit AND mask. */
export function dibFrame({ width, height, data }) {
  const maskStride = Math.ceil(width / 32) * 4;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8); // XOR + AND masks
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16); // BI_RGB
  header.writeUInt32LE(width * height * 4 + maskStride * height, 20);
  const pixels = Buffer.alloc(width * height * 4);
  const mask = Buffer.alloc(maskStride * height);
  for (let y = 0; y < height; y++) {
    const dy = height - 1 - y;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4, d = (dy * width + x) * 4;
      pixels[d] = data[s + 2]; pixels[d + 1] = data[s + 1]; pixels[d + 2] = data[s]; pixels[d + 3] = data[s + 3];
      if (data[s + 3] === 0) mask[dy * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, pixels, mask]);
}

/** Pack square RGBA frames into an .ico. `format`: "auto" (PNG for 256, DIB below) or "png". */
export function buildICO(frames, format = "auto") {
  const sorted = [...frames].sort((a, b) => a.width - b.width);
  const blobs = sorted.map((f) => {
    if (f.width !== f.height || f.width < 1 || f.width > 256) throw new Error(`ICO frames must be square, 1–256 px (got ${f.width}x${f.height})`);
    return format === "png" || f.width === 256 ? encodePNG(f) : dibFrame(f);
  });
  const dir = Buffer.alloc(6 + 16 * sorted.length);
  dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(sorted.length, 4);
  let offset = dir.length;
  sorted.forEach((f, i) => {
    const e = 6 + 16 * i;
    dir[e] = f.width === 256 ? 0 : f.width; dir[e + 1] = f.height === 256 ? 0 : f.height;
    dir[e + 2] = 0; dir[e + 3] = 0;
    dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(blobs[i].length, e + 8); dir.writeUInt32LE(offset, e + 12);
    offset += blobs[i].length;
  });
  return Buffer.concat([dir, ...blobs]);
}

/** Parse an .ico back into its directory (for tests and the build's own sanity check). */
export function readICO(buf) {
  buf = Buffer.from(buf);
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error("not an ICO file");
  const count = buf.readUInt16LE(4);
  if (6 + count * 16 > buf.length) throw new Error("ICO directory is truncated");
  const entries = [];
  for (let i = 0; i < count; i++) {
    const e = 6 + 16 * i;
    const size = buf.readUInt32LE(e + 8), offset = buf.readUInt32LE(e + 12);
    if (offset + size > buf.length || offset < 6 + count * 16) throw new Error(`ICO entry ${i} points outside the file`);
    const data = buf.subarray(offset, offset + size);
    const png = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    entries.push({ width: buf[e] || 256, height: buf[e + 1] || 256, planes: buf.readUInt16LE(e + 4), bitCount: buf.readUInt16LE(e + 6), size, offset, format: png ? "png" : "dib", data });
  }
  return entries;
}

/**
 * The master has a solid field. Frame the bird a little tighter at notification-area sizes.
 */
export function iconFrame(source, size) {
  const fraction = size <= 32 ? 0.86 : size <= 64 ? 0.83 : 0.80;
  return roundCorners(placeOnSquare(source, size, fraction, source.data.slice(0, 4)), 0.20);
}

/** web/icon.png bytes → .ico bytes with ICO_SIZES. */
export function icoFromPNG(pngBytes, sizes = ICO_SIZES, format = "auto") {
  const source = decodePNG(pngBytes);
  // Pre-shrink once so each size's box filter works on a manageable image.
  const base = source.width > 512 ? resize(source, 512, Math.round((512 * source.height) / source.width)) : source;
  return buildICO(sizes.map((s) => iconFrame(s >= 256 ? source : base, s)), format);
}
