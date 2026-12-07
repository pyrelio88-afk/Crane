// 生成 PWA / iOS 图标（零依赖）：node scripts/make-icons.mjs
// R17.6: the source ui/public/icon.png is the C5 artwork (1024 px RGBA) that already carries its own
// rounded white tile on a transparent canvas. So:
//  - icon-192 / icon-512 (purpose "any") are the whole C5 image, only resized: no extra seal,
//    no second rounding, transparent corners stay transparent.
//  - icon-maskable-512 and apple-touch-icon are opaque: a square cut from INSIDE the tile (the
//    crane plus plain tile colour, no tile corners) laid on the tile colour. The launcher / iOS
//    applies the only rounding, and the crane stays inside the maskable 80 % safe circle.
// Deterministic: running it again produces identical bytes.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePNG, encodePNG, placeOnSquare, resize } from "../desktop/png.mjs";

const UI_PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "ui", "public");
export const TILE_COLOR = [0xfa, 0xf5, 0xed, 255]; // 2026-12-03 user icon (felt crane) tile colour (#FAF5ED); C5 was #FBFBFE
/** Inset of the square cut from inside the tile: clears the felt-crane tile's rounded corners (r ≈ 170 px; C5: 20.5 %). */
export const INNER_INSET = 0.18;

export const ICONS = [
  { file: "icon-192.png", size: 192, kind: "full" },
  { file: "icon-512.png", size: 512, kind: "full" },
  { file: "icon-maskable-512.png", size: 512, kind: "inner", fraction: 0.64 }, // crane stays inside the 0.40-radius maskable safe circle
  { file: "apple-touch-icon.png", size: 180, kind: "inner", fraction: 0.9 },
];

/** Square cut from the interior of the C5 tile: everything but the tile's rounded corners. */
export function innerTile(img) {
  const s = img.width, x0 = Math.round(s * INNER_INSET), side = s - 2 * x0;
  const out = { width: side, height: side, data: new Uint8Array(side * side * 4) };
  for (let y = 0; y < side; y++) {
    const src = ((y + x0) * s + x0) * 4;
    out.data.set(img.data.subarray(src, src + side * 4), y * side * 4);
  }
  // Feather the outer band into transparency so the cut melts into the flat tile colour it is laid on
  // (the C5 tile has a faint vertical gradient; a hard edge would show as a seam).
  const band = side * 0.1;
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const d = Math.min(x, y, side - 1 - x, side - 1 - y);
    out.data[(y * side + x) * 4 + 3] = d >= band ? 255 : Math.round(255 * (d / band) ** 1.5);
  }
  return out;
}

export function renderIcons(source = readFileSync(join(UI_PUBLIC, "icon.png"))) {
  const img = decodePNG(source);
  const inner = innerTile(img);
  return ICONS.map((i) => {
    const out = i.kind === "full" ? resize(img, i.size, i.size) : placeOnSquare(inner, i.size, i.fraction, TILE_COLOR);
    return { ...i, png: encodePNG(out) };
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const i of renderIcons()) { writeFileSync(join(UI_PUBLIC, i.file), i.png); console.log(`${i.file}  ${i.size}px  ${(i.png.length / 1024).toFixed(1)} KB`); }
}
