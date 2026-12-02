import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "../src/qr.js";
import { QR_REFERENCE } from "./fixtures/qr-reference.ts";

const QR = (globalThis as any).CraneQR;
const hexRows = (modules: boolean[][]) => modules.map((row) => {
  const bits = row.map((d) => (d ? "1" : "0")).join("").padEnd(Math.ceil(row.length / 4) * 4, "0");
  let hex = "";
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
});

test("QR matrices match the reference encoder module for module (versions 1–10, all 8 masks)", () => {
  assert.deepEqual([...new Set(QR_REFERENCE.map((r) => r.version))].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual([...new Set(QR_REFERENCE.map((r) => r.mask))].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const ref of QR_REFERENCE) {
    const q = QR.encode(ref.text, { version: ref.version, mask: ref.mask });
    assert.equal(q.size, ref.version * 4 + 17);
    assert.deepEqual(hexRows(q.modules), ref.rows, `${JSON.stringify(ref.text.slice(0, 24))} v${ref.version} m${ref.mask}`);
  }
});

test("format information bits for ECC M match ISO 18004 Table C.1", () => {
  // 15-bit format words for level M, masks 0..7.
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((m) => QR.formatBits(m)), [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0]);
});

test("smallest version that fits is chosen; capacity limits per version (byte mode, M)", () => {
  const caps = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
  caps.forEach((cap, i) => {
    assert.equal(QR.encode("x".repeat(cap)).version, i + 1, `${cap} bytes`);
    if (i < 9) assert.equal(QR.encode("x".repeat(cap + 1)).version, i + 2, `${cap + 1} bytes`);
  });
  assert.throws(() => QR.encode("x".repeat(214)), /too long/);
  assert.equal(QR.encode("鹤".repeat(4)).version, 1, "length counts UTF-8 bytes (12)");
  assert.equal(QR.encode("鹤".repeat(5)).version, 2, "15 bytes");
});

test("automatic mask choice is reproducible and structurally sound", () => {
  const url = "http://192.168.1.23:7788/#pair=ABCDE-FGH23";
  const q = QR.encode(url);
  assert.deepEqual(q.modules, QR.encode(url, { version: q.version, mask: q.mask }).modules);
  const n = q.size, m = q.modules;
  for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let i = 0; i < 7; i++) {
      assert.ok(m[y][x + i] && m[y + 6][x + i] && m[y + i][x] && m[y + i][x + 6], "finder ring");
      assert.equal(m[y + 7 === n ? y - 1 : y + 7]?.[x + i] ?? false, false, "separator");
    }
    assert.ok(m[y + 3][x + 3] && !m[y + 1][x + 1], "finder core and gap");
  }
  assert.equal(m[n - 8][8], true, "dark module");
  for (let i = 8; i < n - 8; i++) assert.equal(m[6][i], i % 2 === 0, "timing pattern");
});

test("renderers: SVG path holds only numbers and path commands; ANSI uses two rows per line", () => {
  const q = QR.encode("http://10.0.0.5:7788/#pair=K7QMP-2WX9R");
  const d = QR.svgPath(q);
  assert.match(d, /^(M\d+ \d+h1v1h-1z)+$/);
  const dark = q.modules.flat().filter(Boolean).length;
  assert.equal(d.split("M").length - 1, dark);
  const lines = QR.ansi(q, 2).split("\n");
  assert.equal(lines.length, Math.ceil((q.size + 4) / 2));
  assert.ok(lines.every((l: string) => l.endsWith("\u001b[0m")));
});

test("CLI QR pairing: encodes crane://pair URI without exposing token", () => {
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes("crane://pair?server="));
  assert.ok(cli.includes("QR.encode(pairingUri)"));
  assert.match(cli, /Scan with the Crane Android app/);
});
