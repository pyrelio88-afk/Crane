import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
// @ts-ignore — plain ESM modules shared with the Windows build script
import { decodePNG, encodePNG, resize, contentBox, placeOnSquare, crc32 } from "../desktop/png.mjs";
// @ts-ignore
import { buildICO, readICO, icoFromPNG, dibFrame, ICO_SIZES } from "../desktop/ico.mjs";
// @ts-ignore
import { build } from "../desktop/build.mjs";
// @ts-ignore
import { TILE_COLOR } from "../scripts/make-icons.mjs";
import { PIL_FIXTURES, GREY16 } from "./fixtures/png-fixtures.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const ICON = readFileSync(join(ROOT, "ui", "public", "icon.png"));

test("crc32 matches the PNG/zlib reference value", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});

test("PNG decode matches Pillow for every colour type", () => {
  for (const f of PIL_FIXTURES) {
    const img = decodePNG(Buffer.from(f.png, "base64"));
    assert.deepEqual([img.width, img.height], f.size, f.name);
    assert.equal(sha(img.data), f.rgbaSha256, f.name);
  }
  const g = decodePNG(Buffer.from(GREY16, "base64"));
  for (let y = 0; y < 5; y++) for (let x = 0; x < 7; x++) {
    const v = (x * 9000 + y * 700) >> 8; // 16-bit samples keep their high byte
    assert.deepEqual([...g.data.subarray((y * 7 + x) * 4, (y * 7 + x) * 4 + 4)], [v, v, v, 255]);
  }
});

test("PNG decode refuses malformed input", () => {
  assert.throws(() => decodePNG(Buffer.from("not a png")), /not a PNG/);
  const bad = Buffer.from(ICON); bad[40] ^= 0xff; // inside the first IDAT
  assert.throws(() => decodePNG(bad), /CRC|truncated|invalid|incorrect/i);
  assert.throws(() => decodePNG(ICON.subarray(0, ICON.length - 20)), /truncated|missing/);
});

test("PNG encode → decode round-trips RGBA and opaque RGB exactly", () => {
  const w = 37, h = 23, data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7919) % 256;
  const back = decodePNG(encodePNG({ width: w, height: h, data }));
  assert.equal(sha(back.data), sha(data));
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  const png = encodePNG({ width: w, height: h, data });
  assert.equal(png[25], 2, "fully opaque images are stored as RGB");
  assert.equal(sha(decodePNG(png).data), sha(data));
  const icon = decodePNG(ICON);
  assert.equal(sha(decodePNG(encodePNG(icon)).data), sha(icon.data));
});

test("ui/public/icon.png decodes: 1024 px felt-crane tile — transparent corners, light rounded tile, black ink, a vermilion crown", () => {
  // R17.6: the icon carries its own rounded light tile on a transparent canvas. 云栖台 (2026-12-03): the artwork is now the
  // user's felt crane, whose tile is a warm off-white (make-icons.mjs TILE_COLOR #FAF5ED) instead of C5's #FBFBFE.
  const img = decodePNG(ICON);
  assert.deepEqual([img.width, img.height], [1024, 1024]);
  assert.equal(img.data[3], 0, "corner outside the tile is transparent");
  const px = (x: number, y: number) => [...img.data.subarray((y * 1024 + x) * 4, (y * 1024 + x) * 4 + 4)];
  const inside = px(200, 200);
  assert.ok(inside[3] === 255 && inside.slice(0, 3).every((c, i) => Math.abs(c - TILE_COLOR[i]) <= 8), `tile colour ${inside}`);
  const box = contentBox(img);
  assert.ok(box && box.x >= 100 && box.x + box.width <= 924 && box.y >= 100 && box.y + box.height <= 924, JSON.stringify(box));
  let ink = 0;
  for (let i = 0; i < img.data.length; i += 4) if (img.data[i + 3] === 255 && img.data[i] < 40 && img.data[i + 1] < 40 && img.data[i + 2] < 40) ink++;
  assert.ok(ink > 5000, `black ink pixels: ${ink}`);
  let red = 0;
  for (let i = 0; i < img.data.length; i += 4) if (img.data[i] > 180 && img.data[i + 1] < 90 && img.data[i + 2] < 90) red++;
  assert.ok(red > 500, `crown pixels: ${red}`);
});

test("box resample preserves average colour and handles alpha without dark fringes", () => {
  const w = 64, data = new Uint8Array(w * w * 4);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    // left half opaque red, right half fully transparent black: the edge must stay red, not brown.
    if (x < 32) data.set([255, 0, 0, 255], o); else data.set([0, 0, 0, 0], o);
  }
  const s = resize({ width: w, height: w, data }, 5, 5);
  const mid = s.data.subarray((2 * 5 + 2) * 4, (2 * 5 + 2) * 4 + 4); // straddles the edge
  assert.deepEqual([mid[0], mid[1], mid[2]], [255, 0, 0]);
  assert.ok(mid[3] > 100 && mid[3] < 155, String(mid[3]));
  const sq = placeOnSquare(decodePNG(ICON), 48, 0.8);
  assert.deepEqual([sq.width, sq.height], [48, 48]);
});

test("ICO: valid header, one directory entry per size, offsets inside the file, frames decodable", () => {
  const ico = icoFromPNG(ICON);
  assert.equal(ico.readUInt16LE(0), 0, "reserved");
  assert.equal(ico.readUInt16LE(2), 1, "type 1 = icon");
  assert.equal(ico.readUInt16LE(4), ICO_SIZES.length);
  const entries = readICO(ico);
  assert.deepEqual(entries.map((e: any) => e.width), [16, 24, 32, 48, 64, 128, 256]);
  let expectOffset = 6 + 16 * entries.length;
  for (const e of entries) {
    assert.equal(e.height, e.width);
    assert.equal(e.planes, 1);
    assert.equal(e.bitCount, 32);
    assert.equal(e.offset, expectOffset, "frames are packed in directory order");
    expectOffset += e.size;
    const raw = ico.subarray(6 + 16 * entries.indexOf(e), 6 + 16 * entries.indexOf(e) + 16);
    assert.equal(raw[0], e.width === 256 ? 0 : e.width, "256 is written as 0");
    assert.equal(raw[2], 0, "no palette");
    if (e.format === "png") {
      const img = decodePNG(e.data);
      assert.deepEqual([img.width, img.height], [e.width, e.width]);
    } else {
      assert.equal(e.data.readUInt32LE(0), 40, "BITMAPINFOHEADER");
      assert.equal(e.data.readInt32LE(4), e.width);
      assert.equal(e.data.readInt32LE(8), e.width * 2, "height counts XOR + AND masks");
      assert.equal(e.data.readUInt16LE(14), 32);
      assert.equal(e.size, 40 + e.width * e.width * 4 + Math.ceil(e.width / 32) * 4 * e.width);
    }
  }
  assert.equal(expectOffset, ico.length, "no trailing bytes");
  assert.equal(entries.find((e: any) => e.width === 256).format, "png");
  assert.equal(entries.find((e: any) => e.width === 16).format, "dib");
  const allPng = readICO(icoFromPNG(ICON, [16, 256], "png"));
  assert.deepEqual(allPng.map((e: any) => e.format), ["png", "png"]);
  assert.throws(() => buildICO([{ width: 300, height: 300, data: new Uint8Array(300 * 300 * 4) }]), /1–256/);
});

test("ICO DIB frames are bottom-up BGRA with an AND mask for transparent pixels", () => {
  const data = new Uint8Array(2 * 2 * 4);
  data.set([10, 20, 30, 255], 0); data.set([0, 0, 0, 0], 4); data.set([40, 50, 60, 255], 8); data.set([70, 80, 90, 128], 12);
  const dib = dibFrame({ width: 2, height: 2, data });
  // bottom row (y=1) first: pixel (0,1) = 40,50,60 → BGRA 60,50,40,255
  assert.deepEqual([...dib.subarray(40, 44)], [60, 50, 40, 255]);
  assert.deepEqual([...dib.subarray(48, 52)], [30, 20, 10, 255]);
  const mask = dib.subarray(40 + 16);
  assert.equal(mask.length, 8);
  assert.equal(mask[0], 0, "bottom row fully opaque or partial alpha");
  assert.equal(mask[4], 0x40, "top row: second pixel transparent");
});

test("build --skip-compile stages a portable folder and refuses to clear foreign directories", () => {
  const out = join(mkdtempSync(join(tmpdir(), "crane-dist-")), "Crane");
  const lines: string[] = [];
  const r = build({ out, skipCompile: true, log: (s: string) => lines.push(s) });
  for (const f of ["src/cli.ts", "ui/dist/index.html", "roles", "bin/crane.js", "package.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "crane.ico"])
    assert.ok(existsSync(join(out, f)), f);
  assert.ok(!existsSync(join(out, "test")) && !existsSync(join(out, "node.exe")) && !existsSync(join(out, "Crane.exe")));
  assert.deepEqual(r.icon.map((i: any) => i.size), ICO_SIZES);
  assert.ok(lines.some((l) => /^total /.test(l)));
  build({ out, skipCompile: true, log: () => {} }); // rebuilding its own output is fine
  const foreign = mkdtempSync(join(tmpdir(), "crane-foreign-"));
  writeFileSync(join(foreign, "keep.txt"), "mine");
  assert.throws(() => build({ out: foreign, skipCompile: true, log: () => {} }), /refusing/);
  assert.equal(readFileSync(join(foreign, "keep.txt"), "utf8"), "mine");
  if (process.platform !== "win32") assert.throws(() => build({ out: join(foreign, "x"), log: () => {} }), /only be compiled on Windows/);
});
