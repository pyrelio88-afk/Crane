// R1-05：冻结资产截图的像素指纹与比对（scripts/frozen/png.ts）；PNG 编解码复用 desktop/png.mjs。
// 真实截图对比由 `npm run test:frozen` 完成（需要 Chromium）；这里只验证比较逻辑本身不会漏报或误报，
// 以及截图实际经过的解码路径（Chromium 产出的 8 位 RGBA、各行过滤器）与指纹一致。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
// @ts-ignore — plain ESM module shared with the Windows build script
import { crc32, decodePNG, encodePNG } from "../desktop/png.mjs";
import { compareFingerprint, fingerprint, pixelDiff } from "../scripts/frozen/png.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
function image(width: number, height: number, paint: (x: number, y: number) => [number, number, number, number]) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(paint(x, y), (y * width + x) * 4);
  return { width, height, data };
}
const gradient = (x: number, y: number): [number, number, number, number] => [(x * 7) & 255, (y * 5) & 255, (x * y) & 255, (x + y * 3) & 255];
function chunk(kind: string, body: Buffer) {
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}
/** 按 Chromium 截图的形式（8 位 RGBA，颜色类型 6）手工编码，第 y 行用过滤器 filterOf(y)。 */
function rgbaPng(img: { width: number; height: number; data: Uint8Array }, filterOf: (y: number) => number, level = 6) {
  const { width: w, height: h, data } = img, stride = w * 4, raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const f = filterOf(y); raw[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const cur = data[y * stride + x], a = x >= 4 ? data[y * stride + x - 4] : 0, b = y ? data[(y - 1) * stride + x] : 0, c = y && x >= 4 ? data[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      raw[y * (stride + 1) + 1 + x] = (cur - [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]) & 255;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level })), chunk("IEND", Buffer.alloc(0))]);
}

test("指纹按解码后的像素计算：8 位 RGBA 的 0–4 五种行过滤器、不同 zlib 压缩、desktop/png.mjs 编码往返，指纹都相同", () => {
  const img = image(37, 70, gradient);
  const expected = fingerprint(img);
  for (const [filterOf, level] of [[() => 0, 6], [(y: number) => y % 5, 1], [(y: number) => 4 - (y % 5), 9]] as const) {
    assert.deepEqual(fingerprint(decodePNG(rgbaPng(img, filterOf, level))), expected);
  }
  assert.deepEqual(fingerprint(decodePNG(encodePNG(img))), expected);
});

test("指纹：同像素 → OK；改一个像素 → DIFF 并定位到所在的 32 行段；尺寸不同 → SIZE；缺图 → MISSING", () => {
  const a = image(40, 100, gradient);
  const base = fingerprint(a);
  assert.equal(base.bands.length, 4);
  assert.deepEqual(compareFingerprint(base, fingerprint(image(40, 100, gradient))), { status: "OK" });
  const b = image(40, 100, gradient); b.data[(70 * 40 + 3) * 4 + 1] ^= 1; // 第 70 行一个像素的绿色通道 +/-1
  assert.deepEqual(compareFingerprint(base, fingerprint(b)), { status: "DIFF", rows: [[64, 95]], bandsChanged: 1 });
  assert.equal(pixelDiff(a, b).count, 1);
  const { image: diff } = pixelDiff(a, b, true);
  assert.deepEqual([...diff!.data.subarray((70 * 40 + 3) * 4, (70 * 40 + 3) * 4 + 4)], [255, 0, 0, 255]);
  assert.deepEqual(compareFingerprint(base, fingerprint(image(41, 100, gradient))), { status: "SIZE", detail: "40x100 -> 41x100" });
  assert.deepEqual(compareFingerprint(base, null), { status: "MISSING" });
});

test("比对边界：只改 Alpha 也算差异；多段变化逐段列出，末段按图高截断；尺寸不同不能逐像素比较", () => {
  const a = image(8, 70, gradient), base = fingerprint(a);
  const b = image(8, 70, gradient);
  b.data[(0 * 8 + 0) * 4 + 3] ^= 1; // 第 0 行，Alpha
  b.data[(69 * 8 + 7) * 4 + 3] ^= 1; // 最后一行（第 69 行，落在第 3 段 64–69）
  assert.deepEqual(compareFingerprint(base, fingerprint(b)), { status: "DIFF", rows: [[0, 31], [64, 69]], bandsChanged: 2 });
  assert.equal(pixelDiff(a, b).count, 2);
  assert.equal(pixelDiff(a, a).count, 0);
  assert.throws(() => pixelDiff(a, image(8, 71, gradient)), /尺寸不同/);
});

test("解码与输出目录的拒绝路径：损坏的 PNG 报错（CRC、截断、非法位深）；--out 经软链指回仓库内时 rc=2", () => {
  const png = rgbaPng(image(2, 2, gradient), () => 0);
  assert.throws(() => decodePNG(Buffer.from("not a png")), /not a PNG/);
  const badCrc = Buffer.from(png); badCrc[8 + 8 + 4] ^= 1;
  assert.throws(() => decodePNG(badCrc), /bad CRC/);
  assert.throws(() => decodePNG(png.subarray(0, png.length - 20)), /truncated|missing/);
  const badDepth = Buffer.from(png); badDepth[8 + 8 + 8] = 3; // RGBA 不允许 3 位
  badDepth.writeUInt32BE(crc32(badDepth.subarray(8 + 4, 8 + 8 + 13)), 8 + 8 + 13);
  assert.throws(() => decodePNG(badDepth), /unsupported PNG colour type 6 \/ depth 3/);
  const tmp = mkdtempSync(join(tmpdir(), "crane-frozen-out-"));
  try {
    symlinkSync(REPO, join(tmp, "repo-link"), process.platform === "win32" ? "junction" : "dir");
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(REPO, "scripts/frozen/run.mjs"), `--out=${join(tmp, "repo-link", "shots-probe")}`], { encoding: "utf8" });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /在仓库内/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
