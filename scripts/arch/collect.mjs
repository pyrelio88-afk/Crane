// 静态指标采集（逐文件）。只读：git ls-files 列出的受跟踪文件。定义见 docs/architecture/METRICS.md。
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage", "out", "build"]);

/** Source shipped without .git (ZIP hand-off): list the scanned trees from disk, same prefixes, no build output. */
function walkTracked(root) {
  const out = [];
  const walk = (rel) => {
    let entries = [];
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); }
      else if (e.isFile()) out.push(p);
    }
  };
  for (const top of ["src", "ui/src", "desktop"]) walk(top);
  return out.sort();
}

function listTracked(root) {
  try {
    return execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
  } catch {
    return walkTracked(root);
  }
}

const BINARY = /\.(png|webp|woff2?|ico|icns|jpg|jpeg|gif|zip|jar|keystore|ttf|otf|mp3|mp4|wav)$/i;
const HEX = /(?<![\w&/-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g;
const stripCss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "");
const stripTs = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** 魔法圆角豁免：冻结资产的栅格品牌图标裁切（BrandIcons.tsx ❄ VendorBrandIcon 的 `.crane-brand-raster`，
 *  22.5% 是图标栅格的超椭圆近似，属于品牌图标外观，不进 token；R1-09 登记）。只匹配这一条完整规则。 */
const RADIUS_EXEMPT = [
  { file: "ui/src/styles/system.css", rule: /\.crane-brand-raster\s*\{\s*border-radius:\s*22\.5%;\s*\}/ },
];

/** 收集 root 下的静态指标；每项都是 { 文件: 数值 } 以便逐文件棘轮。 */
export function collectStatic(root) {
  const tracked = listTracked(root);
  const cache = new Map();
  const read = (p) => {
    if (!cache.has(p)) cache.set(p, readFileSync(join(root, p), "utf8"));
    return cache.get(p);
  };
  const lineCount = (p) => { const t = read(p); return t.length === 0 ? 0 : t.split("\n").length - (t.endsWith("\n") ? 1 : 0); };

  const isUiTest = (p) => p.includes("/__tests__/") || /\.(test|spec)\.[jt]sx?$/.test(p);
  const isGenerated = (p) => p.startsWith("ui/src/generated/");
  const groups = {
    src: tracked.filter((p) => p.startsWith("src/") && /\.(ts|js|mjs)$/.test(p)),
    ui: tracked.filter((p) => p.startsWith("ui/src/") && /\.(ts|tsx)$/.test(p) && !isUiTest(p) && !isGenerated(p)),
    css: tracked.filter((p) => p.startsWith("ui/src/") && p.endsWith(".css")),
    desktop: tracked.filter((p) => p.startsWith("desktop/") && /\.(mjs|cjs|js|ts|cs)$/.test(p)),
  };
  const present = (list) => list.filter((p) => { try { read(p); return true; } catch { return false; } });
  for (const k of Object.keys(groups)) groups[k] = present(groups[k]);

  const lines = {};
  for (const list of Object.values(groups)) for (const p of list) lines[p] = lineCount(p);

  const crlf = [];
  for (const p of tracked) {
    if (BINARY.test(p)) continue;
    try { if (read(p).includes("\r")) crlf.push(p); } catch { /* 已删除或不可读 */ }
  }

  const rawHexCss = {}, rawHexTs = {};
  for (const p of groups.css) { if (p.endsWith("/tokens.css")) continue; const n = (stripCss(read(p)).match(HEX) ?? []).length; if (n) rawHexCss[p] = n; }
  for (const p of groups.ui) { const n = (stripTs(read(p)).match(HEX) ?? []).length; if (n) rawHexTs[p] = n; }

  // 魔法圆角：CSS 里自定义属性定义之外的字面量圆角；TSX 的 rounded-[Npx] 与内联 borderRadius 数字。
  // 豁免（R1-09）：只有冻结资产（spec §二）的规则，按“文件 + 完整规则文本”精确匹配，改动即重新计入。
  const radiusCss = {}, radiusTsx = {};
  for (const p of groups.css) {
    let n = 0;
    let text = stripCss(read(p));
    for (const ex of RADIUS_EXEMPT) if (ex.file === p) text = text.replace(ex.rule, "");
    for (const m of text.matchAll(/(^|[;{\s])border(?:-[a-z]+)*-radius\s*:\s*([^;}]+)/g)) {
      if (/\d+(?:\.\d+)?(?:px|rem|em|%)/.test(m[2].replace(/var\([^)]*\)/g, "")) && !/^(?:50%|999px|9999px)\s*(?:!important)?\s*$/.test(m[2].trim())) n++;
    }
    if (n) radiusCss[p] = n;
  }
  for (const p of groups.ui.filter((x) => x.endsWith(".tsx"))) {
    const t = read(p);
    const n = (t.match(/rounded(?:-[tblrsexy]{1,2})?-\[\d[^\]]*\]/g) ?? []).length + (t.match(/borderRadius\s*:\s*["'`]?\d/g) ?? []).length;
    if (n) radiusTsx[p] = n;
  }

  // 旧圆角别名 var(--cr-r-*)（R1-06 后只剩 tokens.css 的 --cr-r-1 别名，供冻结的 BrandIcons.tsx 读取）：逐文件计数，
  // 由 ratchet.compare 按 LEGACY_RADIUS_ALLOW 判定（R1c 修复 N-3）。注释不计。
  const legacyRadius = {};
  for (const p of [...groups.ui, ...groups.css]) {
    const n = ((p.endsWith(".css") ? stripCss(read(p)) : stripTs(read(p))).match(/var\(\s*--cr-r-/g) ?? []).length;
    if (n) legacyRadius[p] = n;
  }

  // 未使用的 @keyframes：定义在 ui/src 的 CSS 中，但没有任何 animation / animation-name 声明（CSS 或 TS 内联样式）引用。
  const defined = new Map();
  for (const p of groups.css) for (const m of stripCss(read(p)).matchAll(/@keyframes\s+([A-Za-z0-9_-]+)/g)) if (!defined.has(m[1])) defined.set(m[1], p);
  const used = new Set();
  const addTokens = (v) => { for (const tok of v.split(/[\s,]+/)) if (tok) used.add(tok); };
  for (const p of groups.css) for (const m of stripCss(read(p)).matchAll(/(?:^|[;{\s])animation(?:-name)?\s*:\s*([^;}]+)/g)) addTokens(m[1]);
  for (const p of groups.ui) for (const m of stripTs(read(p)).matchAll(/animation(?:Name)?\s*[:=]\s*(["'`])([^"'`]*)\1/g)) addTokens(m[2]);
  const unusedKeyframes = [...defined.keys()].filter((k) => !used.has(k)).sort();

  return { groups, lines, crlf, rawHex: { css: rawHexCss, ts: rawHexTs }, magicRadius: { css: radiusCss, tsx: radiusTsx }, legacyRadius, unusedKeyframes, keyframeFiles: Object.fromEntries(defined), read };
}

export const sumValues = (o) => Object.values(o).reduce((a, b) => a + b, 0);
