import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildICO, ICO_SIZES } from "../ico.mjs";
import { decodePNG, encodePNG, resize } from "../png.mjs";

const dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(dir, "../..");
const generated = join(dir, ".generated");
mkdirSync(generated, { recursive: true });

// R17.6: the C5 icon (ui/public/icon.png) already has its own rounded tile on a transparent canvas,
// so it is used whole: no extra seal, no second rounding, no rim.
const uiIcon = join(root, "ui", "public", "icon.png");
const webIcon = join(root, "web", "icon.png");
const rawPng = readFileSync(existsSync(uiIcon) ? uiIcon : webIcon);
const sealed = decodePNG(rawPng);
const frames = ICO_SIZES.map((s) => resize(sealed, s, s));
writeFileSync(join(generated, "crane.ico"), buildICO(frames));

// ICNS is a container of typed image chunks; ic09 is the 512×512 PNG slot.
const icon512 = encodePNG(resize(sealed, 512, 512));
const chunk = Buffer.concat([Buffer.from("ic09"), u32be(icon512.length + 8), icon512]);
writeFileSync(join(generated, "crane.icns"), Buffer.concat([Buffer.from("icns"), u32be(chunk.length + 8), chunk]));
writeFileSync(join(generated, "crane.png"), encodePNG(resize(sealed, 512, 512)));
function u32be(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }
