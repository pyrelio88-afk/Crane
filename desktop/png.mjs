// 零依赖 PNG 读写与缩放（node:zlib）：给桌面图标（.ico）和 PWA 图标用。
// Decode: every non-interlaced PNG colour type (grey, RGB, palette, grey+alpha, RGBA) at
// bit depths 1–16; output is always 8-bit RGBA. Encode: 8-bit RGBA with per-row filter choice.
// Resample: area-average (box) over premultiplied alpha, which stays sharp-but-clean when
// shrinking a 1024 px logo to 16 px (bilinear would alias).
import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** @typedef {{ width: number, height: number, data: Uint8Array }} Image  RGBA, 8 bits per channel, row-major */

/** Decode a PNG buffer to RGBA. Throws on anything malformed (bad CRC, truncated, interlaced). */
export function decodePNG(buf) {
  buf = Buffer.from(buf);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
  let pos = 8, ihdr = null, palette = null, trns = null, end = false;
  const idat = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) throw new Error(`truncated ${type} chunk`);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (crc32(buf.subarray(pos + 4, pos + 8 + len)) !== buf.readUInt32BE(pos + 8 + len)) throw new Error(`bad CRC in ${type}`);
    pos += 12 + len;
    if (type === "IHDR") ihdr = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], color: body[9], interlace: body[12] };
    else if (type === "PLTE") palette = body;
    else if (type === "tRNS") trns = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") { end = true; break; }
  }
  if (!ihdr || !end || !idat.length) throw new Error("PNG is missing IHDR, IDAT or IEND");
  const { width, height, depth, color, interlace } = ihdr;
  if (interlace) throw new Error("interlaced PNGs are not supported");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[color];
  if (!channels || !depths.includes(depth)) throw new Error(`unsupported PNG colour type ${color} / depth ${depth}`);
  if (color === 3 && !palette) throw new Error("palette PNG without PLTE");
  if (!width || !height || width > 16384 || height > 16384) throw new Error("PNG dimensions out of range");
  const raw = inflateSync(Buffer.concat(idat));
  const bitsPP = channels * depth;
  const stride = Math.ceil((width * bitsPP) / 8);
  const bpp = Math.max(1, bitsPP >> 3);
  if (raw.length < height * (stride + 1)) throw new Error("PNG image data is truncated");
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = px.subarray(y * stride, (y + 1) * stride);
    const up = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0, b = up ? up[i] : 0, c = up && i >= bpp ? up[i - bpp] : 0;
      let v = src[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) v += paeth(a, b, c);
      else if (f !== 0) throw new Error(`bad PNG filter ${f}`);
      row[i] = v & 0xff;
    }
  }
  const out = new Uint8Array(width * height * 4);
  const sample = (row, i) => { // the i-th sample of a row, scaled to 8 bits (16-bit keeps the high byte)
    if (depth === 8) return row[i];
    if (depth === 16) return row[i * 2];
    const perByte = 8 / depth, shift = 8 - depth - (i % perByte) * depth;
    const v = (row[Math.floor(i / perByte)] >> shift) & ((1 << depth) - 1);
    return color === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
  };
  const rawSample = (row, i) => depth === 16 ? row.readUInt16BE(i * 2) : depth === 8 ? row[i] : (row[Math.floor(i / (8 / depth))] >> (8 - depth - (i % (8 / depth)) * depth)) & ((1 << depth) - 1);
  for (let y = 0; y < height; y++) {
    const row = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (color === 3) {
        const idx = sample(row, x);
        if (idx * 3 + 2 >= palette.length) throw new Error("palette index out of range");
        out[o] = palette[idx * 3]; out[o + 1] = palette[idx * 3 + 1]; out[o + 2] = palette[idx * 3 + 2];
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (color === 0 || color === 4) {
        const g = sample(row, x * channels);
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = color === 4 ? sample(row, x * 2 + 1) : trns && trns.length >= 2 && rawSample(row, x) === trns.readUInt16BE(0) ? 0 : 255;
      } else {
        out[o] = sample(row, x * channels); out[o + 1] = sample(row, x * channels + 1); out[o + 2] = sample(row, x * channels + 2);
        if (color === 6) out[o + 3] = sample(row, x * 4 + 3);
        else out[o + 3] = trns && trns.length >= 6 && rawSample(row, x * 3) === trns.readUInt16BE(0) && rawSample(row, x * 3 + 1) === trns.readUInt16BE(2) && rawSample(row, x * 3 + 2) === trns.readUInt16BE(4) ? 0 : 255;
      }
    }
  }
  return { width, height, data: out };
}

function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** Encode RGBA to an 8-bit RGBA PNG (or RGB when fully opaque). Deterministic for the same input. */
export function encodePNG({ width, height, data }) {
  if (data.length !== width * height * 4) throw new Error("RGBA buffer size does not match dimensions");
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) { opaque = false; break; }
  const ch = opaque ? 3 : 4, stride = width * ch;
  const px = Buffer.alloc(height * stride);
  for (let i = 0, j = 0; i < data.length; i += 4) { px[j++] = data[i]; px[j++] = data[i + 1]; px[j++] = data[i + 2]; if (!opaque) px[j++] = data[i + 3]; }
  const out = Buffer.alloc(height * (stride + 1));
  const cand = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = px.subarray(y * stride, (y + 1) * stride), up = y ? px.subarray((y - 1) * stride, y * stride) : null;
    let best = 0, bestScore = Infinity;
    for (let f = 0; f <= 4; f++) { // pick the filter with the smallest sum of absolute residuals
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? row[i - ch] : 0, b = up ? up[i] : 0, c = up && i >= ch ? up[i - ch] : 0;
        const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
        const v = (row[i] - pred) & 0xff;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) { bestScore = score; best = f; }
    }
    out[y * (stride + 1)] = best;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? row[i - ch] : 0, b = up ? up[i] : 0, c = up && i >= ch ? up[i - ch] : 0;
      const pred = best === 0 ? 0 : best === 1 ? a : best === 2 ? b : best === 3 ? (a + b) >> 1 : paeth(a, b, c);
      cand[i] = (row[i] - pred) & 0xff;
    }
    cand.copy(out, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = opaque ? 2 : 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(out, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** Area-average resample (premultiplied alpha), separable: exact box coverage per source pixel. */
export function resize(img, dw, dh) {
  const { width: sw, height: sh, data } = img;
  if (dw === sw && dh === sh) return { width: sw, height: sh, data: Uint8Array.from(data) };
  const pre = new Float32Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    const a = data[i * 4 + 3] / 255;
    pre[i * 4] = data[i * 4] * a; pre[i * 4 + 1] = data[i * 4 + 1] * a; pre[i * 4 + 2] = data[i * 4 + 2] * a; pre[i * 4 + 3] = a;
  }
  const weights = (src, dst) => { // for each destination index, [srcIndex, weight] pairs summing to 1
    const scale = src / dst, out = [];
    for (let d = 0; d < dst; d++) {
      const lo = d * scale, hi = lo + scale, w = [];
      if (scale <= 1) { const s = Math.min(src - 1, Math.floor(lo + scale / 2)); w.push([s, 1]); }
      else for (let s = Math.floor(lo); s < Math.ceil(hi) && s < src; s++) {
        const cover = Math.min(hi, s + 1) - Math.max(lo, s);
        if (cover > 0) w.push([s, cover / scale]);
      }
      out.push(w);
    }
    return out;
  };
  const wx = weights(sw, dw), wy = weights(sh, dh);
  const mid = new Float32Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) for (let x = 0; x < dw; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (const [s, w] of wx[x]) { const o = (y * sw + s) * 4; r += pre[o] * w; g += pre[o + 1] * w; b += pre[o + 2] * w; a += pre[o + 3] * w; }
    const o = (y * dw + x) * 4; mid[o] = r; mid[o + 1] = g; mid[o + 2] = b; mid[o + 3] = a;
  }
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (const [s, w] of wy[y]) { const o = (s * dw + x) * 4; r += mid[o] * w; g += mid[o + 1] * w; b += mid[o + 2] * w; a += mid[o + 3] * w; }
    const o = (y * dw + x) * 4;
    out[o + 3] = Math.round(Math.min(1, a) * 255);
    if (a > 1e-6) { out[o] = clamp(r / a); out[o + 1] = clamp(g / a); out[o + 2] = clamp(b / a); }
  }
  return { width: dw, height: dh, data: out };
}

const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));

/** Bounding box of pixels that differ from the background colour (opaque near-white by default). */
export function contentBox(img, isBackground = (r, g, b, a) => a < 16 || (r > 240 && g > 240 && b > 240)) {
  const { width, height, data } = img;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    if (isBackground(data[o], data[o + 1], data[o + 2], data[o + 3])) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/**
 * A square canvas of `size` px filled with `background`, with the image's content (its bounding box)
 * scaled to fill `fraction` of the side and centred. Used for small desktop icons (tight crop) and
 * the PWA maskable icon (content inside the 80 % safe zone).
 */
export function placeOnSquare(img, size, fraction, background = [255, 255, 255, 255]) {
  const [red, green, blue] = background;
  const box = contentBox(img, (r, g, b, a) => a < 16
    || Math.abs(r - red) + Math.abs(g - green) + Math.abs(b - blue) < 24)
    ?? { x: 0, y: 0, width: img.width, height: img.height };
  const side = Math.max(box.width, box.height);
  // A square crop around the content (padded with background if it runs off the source).
  const crop = { width: side, height: side, data: new Uint8Array(side * side * 4) };
  const ox = box.x - Math.floor((side - box.width) / 2), oy = box.y - Math.floor((side - box.height) / 2);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const sx = ox + x, sy = oy + y, d = (y * side + x) * 4;
    if (sx < 0 || sy < 0 || sx >= img.width || sy >= img.height) { crop.data.set(background, d); continue; }
    crop.data.set(img.data.subarray((sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4), d);
  }
  const inner = Math.max(1, Math.round(size * fraction));
  const scaled = resize(crop, inner, inner);
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) out.set(background, i * 4);
  const off = Math.floor((size - inner) / 2);
  for (let y = 0; y < inner; y++) for (let x = 0; x < inner; x++) {
    const s = (y * inner + x) * 4, d = ((y + off) * size + x + off) * 4;
    const a = scaled.data[s + 3] / 255, ba = out[d + 3] / 255, oa = a + ba * (1 - a);
    for (let c = 0; c < 3; c++) out[d + c] = oa ? clamp((scaled.data[s + c] * a + out[d + c] * ba * (1 - a)) / oa) : 0;
    out[d + 3] = clamp(oa * 255);
  }
  return { width: size, height: size, data: out };
}

/** Round the corners of a square image (anti-aliased), radius as a fraction of the side. */
export function roundCorners(img, radiusFraction) {
  const { width: w, height: h } = img, data = Uint8Array.from(img.data), r = Math.min(w, h) * radiusFraction;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const cx = x + 0.5 < r ? r : x + 0.5 > w - r ? w - r : x + 0.5;
    const cy = y + 0.5 < r ? r : y + 0.5 > h - r ? h - r : y + 0.5;
    const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
    const cover = Math.max(0, Math.min(1, r - dist + 0.5));
    if (cover < 1) data[(y * w + x) * 4 + 3] = Math.round(data[(y * w + x) * 4 + 3] * cover);
  }
  return { width: w, height: h, data };
}
