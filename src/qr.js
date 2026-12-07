// Crane QR 编码器（零依赖）：byte 模式、纠错 M、版本 1–10，含掩码选择、格式信息与版本信息。
// Classic script: in the page it sets window.CraneQR; the CLI imports it for its side effect
// (globalThis.CraneQR). Follows ISO/IEC 18004; structure after Project Nayuki's reference encoder.
// Used only for pairing links (a one-time code, never a device token).
(function (root) {
  "use strict";

  var MAX_VERSION = 10;
  // Error correction level M, versions 1..10: ECC codewords per block, number of blocks.
  var ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  var NUM_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  var FORMAT_BITS_M = 0; // L=1, M=0, Q=3, H=2

  function rawDataModules(ver) {
    var result = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      var numAlign = Math.floor(ver / 7) + 2;
      result -= (25 * numAlign - 10) * numAlign - 55;
      if (ver >= 7) result -= 36;
    }
    return result;
  }
  function dataCodewords(ver) { return Math.floor(rawDataModules(ver) / 8) - ECC_PER_BLOCK[ver] * NUM_BLOCKS[ver]; }

  function alignmentPositions(ver) {
    if (ver === 1) return [];
    var num = Math.floor(ver / 7) + 2, size = ver * 4 + 17;
    var step = Math.floor((ver * 8 + num * 3 + 5) / (num * 4 - 4)) * 2;
    var result = [6];
    for (var pos = size - 7; result.length < num; pos -= step) result.splice(1, 0, pos);
    return result;
  }

  // ---- Reed–Solomon over GF(2^8), polynomial 0x11D ----
  function gfMul(x, y) {
    var z = 0;
    for (var i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
    return z & 0xff;
  }
  function rsDivisor(degree) {
    var result = [];
    for (var i = 0; i < degree - 1; i++) result.push(0);
    result.push(1);
    var r = 1;
    for (i = 0; i < degree; i++) {
      for (var j = 0; j < result.length; j++) { result[j] = gfMul(result[j], r); if (j + 1 < result.length) result[j] ^= result[j + 1]; }
      r = gfMul(r, 0x02);
    }
    return result;
  }
  function rsRemainder(data, divisor) {
    var result = divisor.map(function () { return 0; });
    for (var k = 0; k < data.length; k++) {
      var factor = data[k] ^ result.shift();
      result.push(0);
      for (var i = 0; i < divisor.length; i++) result[i] ^= gfMul(divisor[i], factor);
    }
    return result;
  }

  function utf8(text) {
    if (typeof TextEncoder !== "undefined") return Array.prototype.slice.call(new TextEncoder().encode(text));
    var s = unescape(encodeURIComponent(text)), out = [];
    for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
    return out;
  }

  /** Data codewords: mode 0100 (byte), length, bytes, terminator, bit padding, 0xEC/0x11 pad bytes. */
  function encodeData(bytes, ver) {
    var bits = [];
    var push = function (val, len) { for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    push(4, 4);
    push(bytes.length, ver <= 9 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) push(bytes[i], 8);
    var capacity = dataCodewords(ver) * 8;
    if (bits.length > capacity) return null;
    push(0, Math.min(4, capacity - bits.length));
    push(0, (8 - (bits.length % 8)) % 8);
    for (var pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8);
    var out = [];
    for (i = 0; i < bits.length; i += 8) { var b = 0; for (var j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; out.push(b); }
    return out;
  }

  function addEccAndInterleave(data, ver) {
    var numBlocks = NUM_BLOCKS[ver], eccLen = ECC_PER_BLOCK[ver];
    var raw = Math.floor(rawDataModules(ver) / 8);
    var numShort = numBlocks - (raw % numBlocks), shortLen = Math.floor(raw / numBlocks);
    var divisor = rsDivisor(eccLen), blocks = [];
    for (var i = 0, k = 0; i < numBlocks; i++) {
      var dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
      k += dat.length;
      var ecc = rsRemainder(dat, divisor);
      if (i < numShort) dat.push(0); // placeholder so all blocks line up while interleaving
      blocks.push(dat.concat(ecc));
    }
    var result = [];
    for (i = 0; i < blocks[0].length; i++)
      for (var j = 0; j < blocks.length; j++)
        if (i !== shortLen - eccLen || j >= numShort) result.push(blocks[j][i]);
    return result;
  }

  function Grid(ver) {
    this.size = ver * 4 + 17;
    this.dark = []; this.fn = [];
    for (var y = 0; y < this.size; y++) { this.dark.push(new Array(this.size).fill(false)); this.fn.push(new Array(this.size).fill(false)); }
  }
  Grid.prototype.set = function (x, y, d) { this.dark[y][x] = d; this.fn[y][x] = true; };

  function drawFunctionPatterns(g, ver) {
    var size = g.size, i, j;
    for (i = 0; i < size; i++) { g.set(6, i, i % 2 === 0); g.set(i, 6, i % 2 === 0); }
    var finder = function (cx, cy) {
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) g.set(x, y, d !== 2 && d !== 4);
      }
    };
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
    var pos = alignmentPositions(ver), n = pos.length;
    for (i = 0; i < n; i++) for (j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) g.set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
    drawFormatBits(g, 0); // reserve; real bits are drawn after masking
    if (ver >= 7) {
      var rem = ver;
      for (i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      var bits = (ver << 12) | rem;
      for (i = 0; i < 18; i++) {
        var bit = ((bits >>> i) & 1) !== 0, a = size - 11 + (i % 3), b = Math.floor(i / 3);
        g.set(a, b, bit); g.set(b, a, bit);
      }
    }
  }

  function formatBits(mask) {
    var data = (FORMAT_BITS_M << 3) | mask, rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
  }

  function drawFormatBits(g, mask) {
    var bits = formatBits(mask), size = g.size, i;
    var bit = function (k) { return ((bits >>> k) & 1) !== 0; };
    for (i = 0; i <= 5; i++) g.set(8, i, bit(i));
    g.set(8, 7, bit(6)); g.set(8, 8, bit(7)); g.set(7, 8, bit(8));
    for (i = 9; i < 15; i++) g.set(14 - i, 8, bit(i));
    for (i = 0; i < 8; i++) g.set(size - 1 - i, 8, bit(i));
    for (i = 8; i < 15; i++) g.set(8, size - 15 + i, bit(i));
    g.set(8, size - 8, true); // the always-dark module
  }

  function drawCodewords(g, data) {
    var i = 0, size = g.size;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) for (var j = 0; j < 2; j++) {
        var x = right - j, upward = ((right + 1) & 2) === 0, y = upward ? size - 1 - vert : vert;
        if (!g.fn[y][x] && i < data.length * 8) { g.dark[y][x] = ((data[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0; i++; }
      }
    }
  }

  var MASKS = [
    function (x, y) { return (x + y) % 2 === 0; },
    function (x, y) { return y % 2 === 0; },
    function (x, y) { return x % 3 === 0; },
    function (x, y) { return (x + y) % 3 === 0; },
    function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; },
    function (x, y) { return ((x * y) % 2) + ((x * y) % 3) === 0; },
    function (x, y) { return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; },
    function (x, y) { return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; },
  ];
  function applyMask(g, mask) {
    for (var y = 0; y < g.size; y++) for (var x = 0; x < g.size; x++) if (!g.fn[y][x] && MASKS[mask](x, y)) g.dark[y][x] = !g.dark[y][x];
  }

  // ---- penalty (N1=3, N2=3, N3=40, N4=10) ----
  function penalty(g) {
    var size = g.size, m = g.dark, result = 0, x, y, i;
    var addHistory = function (len, h) { if (h[0] === 0) len += size; h.pop(); h.unshift(len); };
    var countPatterns = function (h) {
      var n = h[1], core = n > 0 && h[2] === n && h[3] === n * 3 && h[4] === n && h[5] === n;
      return (core && h[0] >= n * 4 && h[6] >= n ? 1 : 0) + (core && h[6] >= n * 4 && h[0] >= n ? 1 : 0);
    };
    var terminate = function (color, len, h) { if (color) { addHistory(len, h); len = 0; } len += size; addHistory(len, h); return countPatterns(h); };
    for (var pass = 0; pass < 2; pass++) {
      for (var a = 0; a < size; a++) {
        var color = false, run = 0, h = [0, 0, 0, 0, 0, 0, 0];
        for (var b = 0; b < size; b++) {
          var v = pass === 0 ? m[a][b] : m[b][a];
          if (v === color) { run++; if (run === 5) result += 3; else if (run > 5) result++; }
          else { addHistory(run, h); if (!color) result += countPatterns(h) * 40; color = v; run = 1; }
        }
        result += terminate(color, run, h) * 40;
      }
    }
    for (y = 0; y < size - 1; y++) for (x = 0; x < size - 1; x++) {
      var c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) result += 3;
    }
    var dark = 0;
    for (y = 0; y < size; y++) for (i = 0; i < size; i++) if (m[y][i]) dark++;
    var total = size * size;
    result += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
    return result;
  }

  /**
   * Encode text (UTF-8, byte mode, ECC M). opts.version / opts.mask force a choice (tests).
   * Returns { version, mask, size, modules } with modules[y][x] === true for dark.
   */
  function encode(text, opts) {
    opts = opts || {};
    var bytes = utf8(String(text)), ver, data = null;
    for (ver = opts.version || 1; ver <= (opts.version || MAX_VERSION); ver++) { data = encodeData(bytes, ver); if (data) break; }
    if (!data) throw new Error("QR: text too long for version " + (opts.version || MAX_VERSION) + "-M (" + bytes.length + " bytes)");
    var g = new Grid(ver);
    drawFunctionPatterns(g, ver);
    drawCodewords(g, addEccAndInterleave(data, ver));
    var mask = opts.mask;
    if (mask === undefined) {
      var best = Infinity;
      for (var k = 0; k < 8; k++) {
        applyMask(g, k); drawFormatBits(g, k);
        var p = penalty(g);
        if (p < best) { best = p; mask = k; }
        applyMask(g, k); // XOR again to undo
      }
    }
    applyMask(g, mask); drawFormatBits(g, mask);
    return { version: ver, mask: mask, size: g.size, modules: g.dark };
  }

  /** SVG path data for the dark modules, offset by a quiet zone (default 4). Numbers and commands only. */
  function svgPath(qr, quiet) {
    quiet = quiet === undefined ? 4 : quiet;
    var parts = [];
    for (var y = 0; y < qr.size; y++) for (var x = 0; x < qr.size; x++) if (qr.modules[y][x]) parts.push("M" + (x + quiet) + " " + (y + quiet) + "h1v1h-1z");
    return parts.join("");
  }

  /** Terminal rendering with half blocks: two module rows per text row, explicit black-on-white colours. */
  function ansi(qr, quiet) {
    quiet = quiet === undefined ? 2 : quiet;
    var n = qr.size + quiet * 2, lines = [];
    var dark = function (x, y) { x -= quiet; y -= quiet; return x >= 0 && y >= 0 && x < qr.size && y < qr.size && qr.modules[y][x]; };
    for (var y = 0; y < n; y += 2) {
      var line = "";
      for (var x = 0; x < n; x++) {
        var top = dark(x, y), bottom = y + 1 < n ? dark(x, y + 1) : false;
        line += "\u001b[38;5;" + (top ? 16 : 231) + "m\u001b[48;5;" + (bottom ? 16 : 231) + "m\u2580";
      }
      lines.push(line + "\u001b[0m");
    }
    return lines.join("\n");
  }

  root.CraneQR = { encode: encode, svgPath: svgPath, ansi: ansi, dataCodewords: dataCodewords, formatBits: formatBits, MAX_VERSION: MAX_VERSION };
})(typeof window !== "undefined" ? window : globalThis);
