#!/usr/bin/env node
// Crane objective code-only reviewer (客观纯代码审查).
//
//   npm run review                       run every check, print a pass/fail table, exit 1 on any failure
//   npm run review -- --only lint,icons  run only the named checks
//   npm run review -- --skip test        run everything except the named checks
//   npm run review -- --list             list the checks
//
// Nothing here looks at the UI with eyes: every check is a command or a static scan with a yes/no answer.
// Exemptions are explicit and reviewable: inline markers in the source, or scripts/review-allowlist.json.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");
const BIN = (name: string) => join(ROOT, "node_modules", ".bin", name);
const rel = (p: string) => relative(ROOT, p).split("\\").join("/");

// ---------------------------------------------------------------- allowlist

interface AllowEntry { file: string; contains?: string; reason: string }
interface Allowlist { colours?: AllowEntry[]; introText?: AllowEntry[]; badges?: AllowEntry[] }

function loadAllowlist(): Allowlist {
  const p = join(ROOT, "scripts", "review-allowlist.json");
  if (!existsSync(p)) return {};
  return JSON.parse(readFileSync(p, "utf8")) as Allowlist;
}
const ALLOW = loadAllowlist();

function allowed(list: AllowEntry[] | undefined, file: string, text: string): boolean {
  return (list ?? []).some((e) => e.file === file && (!e.contains || text.includes(e.contains)));
}

// ---------------------------------------------------------------- result plumbing

interface Result { ok: boolean; skipped?: boolean; summary: string; details?: string[] }
interface Check { name: string; title: string; run: () => Result }

function sh(cmd: string, args: string[], opts: { maxLines?: number } = {}): { code: number; out: string } {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" } });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`;
  return { code: r.status ?? 1, out: opts.maxLines ? out.split("\n").slice(-opts.maxLines).join("\n") : out };
}

function tailLines(out: string, n = 25): string[] {
  return out.trim().split("\n").filter(Boolean).slice(-n);
}

function walk(dir: string, exts: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, exts, out);
    else if (exts.test(name)) out.push(p);
  }
  return out.sort();
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> };

// ---------------------------------------------------------------- 1. typecheck

function typecheck(): Result {
  const r = sh(BIN("tsc"), ["-p", "tsconfig.json"]);
  const errors = (r.out.match(/error TS\d+/g) ?? []).length;
  return r.code === 0
    ? { ok: true, summary: "tsc -p tsconfig.json: 0 errors" }
    : { ok: false, summary: `tsc: ${errors || "?"} error(s)`, details: tailLines(r.out, 30) };
}

// ---------------------------------------------------------------- 2. lint

export const LINT_TARGETS = ["src", "scripts", "test", "bin", "desktop"];

function lint(): Result {
  const r = sh(BIN("eslint"), ["-c", "scripts/eslint.config.mjs", "--max-warnings", "0", ...LINT_TARGETS]);
  if (r.code === 0) return { ok: true, summary: `eslint (${LINT_TARGETS.join(", ")}): clean` };
  const m = /(\d+) problems? \((\d+) errors?, (\d+) warnings?\)/.exec(r.out);
  return { ok: false, summary: m ? `eslint: ${m[2]} error(s), ${m[3]} warning(s)` : "eslint failed", details: tailLines(r.out, 40) };
}

// ---------------------------------------------------------------- 3. build

function build(): Result {
  if (!pkg.scripts?.build) return { ok: true, skipped: true, summary: "no build script in package.json" };
  const r = sh("npm", ["run", "-s", "build"]);
  return r.code === 0 ? { ok: true, summary: "npm run build: ok" } : { ok: false, summary: `npm run build exited ${r.code}`, details: tailLines(r.out) };
}

// ---------------------------------------------------------------- 4. tests

function tests(): Result {
  const r = sh("npm", ["test", "--silent"]);
  const num = (k: string) => Number(new RegExp(`^# ${k} (\\d+)`, "m").exec(r.out)?.[1] ?? NaN);
  const [total, pass, fail, cancelled, skipped] = ["tests", "pass", "fail", "cancelled", "skipped"].map(num);
  const failing = [...r.out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => `not ok: ${m[1]}`);
  const summary = Number.isNaN(total) ? `npm test exited ${r.code} (no TAP summary)` : `${pass}/${total} passed, ${fail} failed, ${cancelled} cancelled, ${skipped} skipped`;
  const ok = r.code === 0 && fail === 0 && cancelled === 0;
  return { ok, summary, details: ok ? undefined : failing.length ? failing : tailLines(r.out) };
}

// ---------------------------------------------------------------- 5. brand icons up to date

function brandIcons(): Result {
  const r = sh(process.execPath, ["scripts/build-brand-icons.mjs", "--check"]);
  return r.code === 0 ? { ok: true, summary: "web/brand-icons.js matches assets/brand-icons/" } : { ok: false, summary: "web/brand-icons.js is stale", details: tailLines(r.out) };
}

// ---------------------------------------------------------------- 6. hard-coded colours

const HEX = /(?<![\w&/.$-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
const FUNC = /\b(?:rgba?|hsla?)\(\s*[-+]?[\d.]/g;

/** Colour literals that are not tokens. Exemptions: `theme-exempt` on the line (or alone on the line above),
 *  `theme-exempt-file` in a file's first 15 lines, `theme-exempt-start` … `theme-exempt-end` blocks,
 *  and scripts/review-allowlist.json → colours. */
export function scanColours(file: string, text: string): string[] {
  const hits: string[] = [];
  const lines = text.split("\n");
  if (lines.slice(0, 15).some((l) => l.includes("theme-exempt-file"))) return hits;
  let block = false;
  let exemptNext = false;
  lines.forEach((line, i) => {
    const exemptThis = exemptNext;
    exemptNext = false;
    if (line.includes("theme-exempt-start")) { block = true; return; }
    if (line.includes("theme-exempt-end")) { block = false; return; }
    if (block) return;
    const found = [...(line.match(HEX) ?? []), ...(line.match(FUNC) ?? [])];
    if (line.includes("theme-exempt")) { if (!found.length) exemptNext = true; return; }
    if (!found.length || exemptThis) return;
    if (allowed(ALLOW.colours, file, line)) return;
    hits.push(`${file}:${i + 1}  ${found.join(", ")}  │ ${line.trim().slice(0, 110)}`);
  });
  return hits;
}

function colours(): Result {
  const files = walk(WEB, /\.(css|js|mjs|html|svg|webmanifest|json)$/).filter((p) => rel(p) !== "web/theme.css");
  const hits = files.flatMap((p) => scanColours(rel(p), readFileSync(p, "utf8")));
  // The web manifest cannot reference CSS variables, so its literals are allowlisted; instead they must equal
  // the light theme's --bg in theme.css, which keeps the install splash and title bar on the token layer.
  const theme = readFileSync(join(WEB, "theme.css"), "utf8");
  const lightBg = /html\[data-theme="light"\][^{]*\{[^}]*?--bg:\s*(#[0-9a-fA-F]{6})/.exec(theme)?.[1];
  const manifestPath = join(WEB, "manifest.webmanifest");
  if (lightBg && existsSync(manifestPath)) {
    const mf = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, string>;
    for (const k of ["background_color", "theme_color"]) {
      if (mf[k] && mf[k].toUpperCase() !== lightBg.toUpperCase()) hits.push(`web/manifest.webmanifest  ${k} ${mf[k]} ≠ light --bg ${lightBg} in web/theme.css`);
    }
  }
  return hits.length
    ? { ok: false, summary: `${hits.length} colour finding(s) outside web/theme.css`, details: hits }
    : { ok: true, summary: `${files.length} files clean (theme.css is the only colour source)` };
}

// ---------------------------------------------------------------- 7. every provider preset has an icon

async function providerIcons(): Promise<Result> {
  const { PRESETS } = (await import("../src/providers/presets.ts")) as { PRESETS: Record<string, { id: string; label: string; baseUrl: string }> };
  const ctx: Record<string, any> = {};
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ["brand-icons.js", "provider-icons.js"]) vm.runInContext(readFileSync(join(WEB, f), "utf8"), ctx, { filename: f });
  const P = ctx.CraneProviderIcons;
  if (!P?.specFor) return { ok: false, summary: "web/provider-icons.js did not expose CraneProviderIcons.specFor" };
  const missing: string[] = [];
  for (const p of Object.values(PRESETS)) {
    const spec = P.specFor({ preset: p.id, id: p.id, name: p.label, baseUrl: p.baseUrl });
    if (!spec || spec.fallback) missing.push(`preset "${p.id}" (${p.label}) falls back to the seal`);
  }
  const n = Object.keys(PRESETS).length;
  return missing.length
    ? { ok: false, summary: `${missing.length} provider(s) without an icon`, details: missing }
    : { ok: true, summary: `${n} presets all resolve to a brand or Crane mark` };
}

// ---------------------------------------------------------------- 8. short intros / empty states

export const INTRO_LIMIT = { cjk: 40, words: 25 };
const INTRO_CLASS = /(?:^|[\s"'])(?:[\w-]*empty[\w-]*|[\w-]*intro[\w-]*|tagline|[\w-]*welcome[\w-]*|lead|blurb|subtitle|hero-sub)(?=$|[\s"'])/;
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g;

/** Size of one block of prose: CJK characters plus Latin words for Chinese text, words for everything else. */
export function introSize(s: string): { size: number; limit: number; unit: string } {
  const cjk = (s.match(CJK) ?? []).length;
  const words = s.replace(CJK, " ").split(/[\s/·—–-]+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
  return cjk > 0 ? { size: cjk + words, limit: INTRO_LIMIT.cjk, unit: "字" } : { size: words, limit: INTRO_LIMIT.words, unit: "words" };
}

/** Prose literals inside one JS expression (skips class names, ids and other identifier-like strings). */
function proseLiterals(expr: string): string[] {
  const out: string[] = [];
  for (const m of expr.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    const s = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, "…");
    if (CJK.test(s) || /\S+\s+\S+\s+\S+/.test(s)) out.push(s);
    CJK.lastIndex = 0;
  }
  return out;
}

/** The balanced (...) argument list that starts at `open` (the index of "("). */
function argsAt(src: string, open: number): string {
  let depth = 0, q = "";
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = ""; continue; }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

interface Block { file: string; line: number; text: string; lineText: string }

/** Empty-state and intro text blocks in web/: el(tag, "<intro class>", text) calls, children appended to a
 *  variable that holds such an element, and HTML elements carrying such a class. */
export function introBlocks(file: string, src: string): Block[] {
  const blocks: Block[] = [];
  const lineOf = (idx: number) => src.slice(0, idx).split("\n").length;
  const lines = src.split("\n");
  const push = (idx: number, text: string) => { const line = lineOf(idx); blocks.push({ file, line, text, lineText: lines[line - 1] ?? "" }); };
  const introVars = new Set<string>();
  if (/\.(js|mjs|html)$/.test(file)) {
    for (const m of src.matchAll(/(?:(\w+)\s*=\s*)?\bel\(\s*["'`]\w+["'`]\s*,\s*(["'`])([^"'`]*)\2/g)) {
      if (!INTRO_CLASS.test(` ${m[3]} `)) continue;
      if (m[1]) introVars.add(m[1]);
      const args = argsAt(src, (m.index ?? 0) + m[0].indexOf("("));
      const rest = args.slice(args.indexOf(m[2] + m[3] + m[2]) + m[3].length + 2);
      for (const s of proseLiterals(rest)) push(m.index ?? 0, s);
    }
    for (const v of introVars) {
      for (const m of src.matchAll(new RegExp(`\\b${v}\\.(?:append|prepend|appendChild)\\(`, "g"))) {
        const open = (m.index ?? 0) + m[0].length - 1;
        for (const s of proseLiterals(argsAt(src, open))) push(m.index ?? 0, s);
      }
    }
  }
  if (/\.html$/.test(file)) {
    for (const m of src.matchAll(/<(\w+)\b[^>]*\bclass="([^"]*)"[^>]*>([\s\S]*?)<\/\1>/g)) {
      if (!INTRO_CLASS.test(` ${m[2]} `)) continue;
      const text = m[3].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (text) push(m.index ?? 0, text);
    }
  }
  // Empty-state messages wherever they are built: prose literals that open the way empty states do.
  if (/\.(js|mjs|html)$/.test(file)) {
    for (const m of src.matchAll(/(["'`])((?:还没有|暂无|尚无|这里空|空空|No |Nothing |Not yet )(?:(?!\1)[^\\\n]|\\.)*)\1/g)) push(m.index ?? 0, m[2]);
  }
  const seen = new Set<string>();
  return blocks.filter((b) => { const k = `${b.line}\u0000${b.text}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

function intros(): Result {
  const files = walk(WEB, /\.(js|html)$/).filter((p) => !/brand-icons\.js$/.test(p));
  let count = 0;
  const over: string[] = [];
  for (const p of files) {
    const file = rel(p);
    for (const b of introBlocks(file, readFileSync(p, "utf8"))) {
      count++;
      const { size, limit, unit } = introSize(b.text);
      if (size <= limit) continue;
      if (b.lineText.includes("intro-exempt") || allowed(ALLOW.introText, file, b.text)) continue;
      over.push(`${file}:${b.line}  ${size} ${unit} > ${limit}  │ ${b.text.slice(0, 90)}`);
    }
  }
  return over.length
    ? { ok: false, summary: `${over.length} intro/empty-state block(s) too long (limit ${INTRO_LIMIT.cjk} 字 / ${INTRO_LIMIT.words} words)`, details: over }
    : { ok: true, summary: `${count} intro/empty-state blocks within ${INTRO_LIMIT.cjk} 字 / ${INTRO_LIMIT.words} words` };
}

// ---------------------------------------------------------------- 9. SVG sprites are well-formed XML

/** Well-formedness problems in one SVG/XML document: "--" inside a comment, unbalanced or mismatched tags,
 *  unquoted attributes. A single error makes the browser drop the whole sprite, so every icon vanishes at once. */
export function xmlProblems(src: string): string[] {
  const out: string[] = [];
  const lineOf = (i: number) => src.slice(0, i).split("\n").length;
  for (const m of src.matchAll(/<!--([\s\S]*?)-->/g)) if (m[1].includes("--") || m[1].endsWith("-")) out.push(`line ${lineOf(m.index ?? 0)}: "--" inside a comment`);
  const body = src.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " ")).replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "").replace(/<\?[\s\S]*?\?>/g, "");
  const stack: { name: string; at: number }[] = [];
  for (const m of body.matchAll(/<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<[^>]*>/g)) {
    if (!m[2]) { out.push(`line ${lineOf(m.index ?? 0)}: malformed tag ${m[0].slice(0, 40)}`); continue; }
    if (m[1]) {
      const top = stack.pop();
      if (!top || top.name !== m[2]) out.push(`line ${lineOf(m.index ?? 0)}: </${m[2]}> closes ${top ? `<${top.name}> from line ${lineOf(top.at)}` : "nothing"}`);
    } else if (!m[4]) stack.push({ name: m[2], at: m.index ?? 0 });
  }
  for (const t of stack) out.push(`line ${lineOf(t.at)}: <${t.name}> never closed`);
  return out;
}

function svgSprites(): Result {
  const files = walk(WEB, /\.svg$/);
  const hits = files.flatMap((p) => xmlProblems(readFileSync(p, "utf8")).map((d) => `${rel(p)}  ${d}`));
  return hits.length ? { ok: false, summary: `${hits.length} XML problem(s) in SVG files`, details: hits } : { ok: true, summary: `${files.length} SVG file(s) well-formed` };
}


// ---------------------------------------------------------------- 9b. icons stay pixel-crisp at 16px

/** UI glyphs are drawn on a 16 grid, one path of whole-pixel runs, so the 16px sidebar never shows grey edges.
 *  Decorative crane drawings keep their own grids. */
const ICON_EXEMPT = new Set(["cr-crane-wing-color", "cr-crane-emblem", "cr-crane-line"]);

function iconGrid(): Result {
  const src = readFileSync(join(WEB, "icons.svg"), "utf8");
  const bad: string[] = [];
  let n = 0;
  for (const m of src.matchAll(/<symbol id="([^"]+)"([^>]*)>([\s\S]*?)<\/symbol>/g)) {
    const [, id, attrs, body] = m;
    if (ICON_EXEMPT.has(id)) continue;
    n++;
    if (!/viewBox="0 0 16 16"/.test(attrs)) bad.push(`${id}: not on the 16 grid`);
    if (!/shape-rendering="crispEdges"/.test(attrs)) bad.push(`${id}: missing crispEdges`);
    for (const d of body.matchAll(/\sd="([^"]*)"/g)) if (/[.]/.test(d[1])) bad.push(`${id}: fractional coordinate`);
    if (/<(circle|ellipse|line|polyline|polygon|rect)\b/.test(body)) bad.push(`${id}: non-path shape`);
  }
  return bad.length ? { ok: false, summary: `${bad.length} icon grid problem(s)`, details: bad } : { ok: true, summary: `${n} UI icons on the 16 pixel grid (crispEdges, whole pixels)` };
}

// ---------------------------------------------------------------- 10. the single accent stays scarce

/** 朱砂 (the crane's red crown) is the one accent: Send, the seal, attention. Every reference outside theme.css
 *  counts against a budget; raising the budget is a reviewed decision, lowering it is always welcome. */
export const ACCENT_BUDGET = 25;
const ACCENT = /var\(--(?:crown|crown-solid|crown-soft|seal|zhusha)\)/g;

function accent(): Result {
  const files = walk(WEB, /\.(css|js|html)$/).filter((p) => rel(p) !== "web/theme.css" && !/brand-icons\.js$/.test(p));
  const per = files.map((p) => ({ f: rel(p), n: (readFileSync(p, "utf8").match(ACCENT) ?? []).length })).filter((x) => x.n);
  const total = per.reduce((a, x) => a + x.n, 0);
  const detail = per.map((x) => `${x.f}: ${x.n}`);
  return total <= ACCENT_BUDGET
    ? { ok: true, summary: `${total} 朱砂 accent reference(s) ≤ budget ${ACCENT_BUDGET}` }
    : { ok: false, summary: `${total} 朱砂 accent references > budget ${ACCENT_BUDGET}`, details: detail };
}

// ---------------------------------------------------------------- 11. !important stays rare

/** Style layers win by load order (theme → page → components → roles/settings → classical → layout), not by
 *  !important. The few that remain (the global [hidden], reduced motion, the iOS 16px field rule, the drag cursor)
 *  are counted against a budget that only goes down. */
export const IMPORTANT_BUDGET = 10;

function important(): Result {
  const files = walk(WEB, /\.(css|js|html)$/).filter((p) => !/brand-icons\.js$/.test(p));
  const per = files.map((p) => ({ f: rel(p), n: readFileSync(p, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/\*)/.test(l)).join("\n").split("!important").length - 1 })).filter((x) => x.n);
  const total = per.reduce((a, x) => a + x.n, 0);
  return total <= IMPORTANT_BUDGET
    ? { ok: true, summary: `${total} !important declaration(s) ≤ budget ${IMPORTANT_BUDGET}` }
    : { ok: false, summary: `${total} !important declarations > budget ${IMPORTANT_BUDGET}`, details: per.map((x) => `${x.f}: ${x.n}`) };
}

// ---------------------------------------------------------------- 12. every role has its own motion

interface MotionModel { MOTION_STATES: string[]; MOTION_PRESETS: Record<string, Record<string, string>>; ROLE_DEFAULT_MOTION: Record<string, string>; MOTION_KEYS?: string[] }

/** Static motion audit: every built-in role maps to a preset, every preset names a keyframe for every state, every
 *  named keyframe exists in motion.css (as m-<name>), motion uses transform/opacity only, and both the
 *  prefers-reduced-motion rule and the settings switch (html[data-motion="off"]) hold avatars still. */
export function motionProblems(model: MotionModel, roleIds: string[], css: string): string[] {
  const out: string[] = [];
  const { MOTION_STATES: states, MOTION_PRESETS: presets, ROLE_DEFAULT_MOTION: defaults } = model;
  for (const id of roleIds) {
    const p = defaults[id];
    if (!p) out.push(`role ${id}: no default motion preset in web/logic.js ROLE_DEFAULT_MOTION`);
    else if (!presets[p]) out.push(`role ${id}: preset "${p}" is not defined`);
  }
  // each built-in role moves in its own way: no two share a default preset
  const owners = new Map<string, string>();
  for (const id of roleIds) { const p = defaults[id]; if (!p) continue; if (owners.has(p)) out.push(`roles ${owners.get(p)} and ${id} share the default preset "${p}"; give each built-in role its own motion`); else owners.set(p, id); }
  const frames = new Set([...css.matchAll(/@keyframes\s+m-([a-z-]+)/g)].map((m) => m[1]));
  for (const [name, preset] of Object.entries(presets)) {
    for (const st of states) {
      const k = preset[st];
      if (!k) out.push(`preset ${name}: no motion for state "${st}"`);
      else if (k !== "none" && !frames.has(k)) out.push(`preset ${name}.${st}: keyframe m-${k} missing from web/motion.css`);
    }
  }
  for (const k of model.MOTION_KEYS ?? []) if (k !== "none" && !frames.has(k)) out.push(`MOTION_KEYS: custom keyframe m-${k} missing from web/motion.css`);
  for (const m of css.matchAll(/@keyframes\s+(m-[a-z-]+)\s*\{([\s\S]*?\})\s*\}/g)) {
    const props = [...m[2].matchAll(/([a-z-]+)\s*:/g)].map((x) => x[1]).filter((x) => x !== "transform" && x !== "opacity");
    if (props.length) out.push(`@keyframes ${m[1]}: animates ${[...new Set(props)].join(", ")} (only transform / opacity)`);
  }
  // performance: an idle keyframe runs forever, so it may only play on a lone avatar (home greeting / editor preview)
  const idleKeys = new Set(Object.values(presets).map((p) => p.idle).filter((k) => k && k !== "none"));
  for (const r of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const sel = r[1].trim(), body = r[2];
    if (!/infinite/.test(body) || sel.startsWith("@")) continue;
    for (const k of idleKeys) {
      if (!sel.includes(`data-mkey="${k}"`)) continue;
      for (const part of sel.split(",")) if (part.includes(`data-mkey="${k}"`) && !/\.home-av|\[data-preview\]/.test(part))
        out.push(`web/motion.css: idle motion m-${k} loops on every avatar (${part.trim()}); scope it to .home-av or [data-preview]`);
    }
  }
  if (!/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^@]*animation:\s*none/.test(css)) out.push("web/motion.css: no prefers-reduced-motion rule that stops avatar animation");
  if (!/html\[data-hidden\][^{]*\{[^}]*animation-play-state:\s*paused/.test(css)) out.push("web/motion.css: no html[data-hidden] rule pausing avatar motion in a hidden tab");
  if (!/html\[data-motion-tier="lite"\][^{]*\{[^}]*animation:\s*none/.test(css)) out.push('web/motion.css: no html[data-motion-tier="lite"] rule for weak devices');
  if (!/html\[data-motion="off"\][^{]*\{[^}]*animation:\s*none/.test(css)) out.push('web/motion.css: no html[data-motion="off"] rule for the 动效 switch');
  return out;
}

function motion(): Result {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(join(WEB, "logic.js"), "utf8"), ctx, { filename: "logic.js" });
  const model = (ctx as { CraneLogic?: MotionModel }).CraneLogic;
  if (!model?.MOTION_PRESETS) return { ok: false, summary: "web/logic.js exports no MOTION_PRESETS" };
  const rolesDir = join(ROOT, "roles");
  const ids = readdirSync(rolesDir).filter((f) => f.endsWith(".json")).map((f) => (JSON.parse(readFileSync(join(rolesDir, f), "utf8")) as { id: string }).id);
  const cssPath = join(WEB, "motion.css");
  const css = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
  const hits = motionProblems(model, ids, css);
  return hits.length
    ? { ok: false, summary: `${hits.length} motion finding(s)`, details: hits }
    : { ok: true, summary: `${ids.length} roles × ${model.MOTION_STATES.length} states covered by ${Object.keys(model.MOTION_PRESETS).length} presets; reduced-motion + switch hold still` };
}

// ---------------------------------------------------------------- 13. no badges

/** A class that names a badge, tag, chip, pill or count bubble. The user's standing rule (2026-11-20): no badges
 *  anywhere in the UI; information goes in a row's quiet secondary line, as a bare icon, or nowhere. Syntax-highlight
 *  tokens (hljs-*) are code colouring, not labels. */
export const BADGE_CLASS = /(?:^|[-_])(?:badges?|tags?|chips?|pills?|counts?|bubbles?)(?:[-_]|$)|badge|chip|pill/i;
const isBadgeClass = (c: string) => BADGE_CLASS.test(c) && !/^hljs-/.test(c);

function stripCssComments(s: string): string { return s.replace(/\/\*[\s\S]*?\*\//g, ""); }
function stripJsComments(s: string): string { return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1"); }

/** Class names used by CSS selectors (attribute selectors and :not()/:is() arguments without dots are ignored). */
export function cssClassNames(css: string): string[] {
  const out: string[] = [];
  for (const m of stripCssComments(css).matchAll(/([^{}]+)\{/g)) {
    const sel = m[1].trim();
    if (sel.startsWith("@") || /^(from|to|\d+%)/.test(sel)) continue;
    for (const c of sel.replace(/\[[^\]]*\]/g, "").matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)) out.push(c[1]);
  }
  return out;
}

/** Class names a script puts on elements: el()/node()/btn() class arguments, className / class= strings,
 *  classList calls, querySelector / closest / matches selectors, and the CSS held in template strings. */
export function jsClassNames(js: string): string[] {
  const src = stripJsComments(js), out: string[] = [];
  const toks = (s: string) => s.split(/\s+/).filter((x) => /^-?[a-zA-Z_][\w-]*$/.test(x));
  for (const m of src.matchAll(/\b(?:el|node|btn)\(\s*[^,()]*?,\s*(["'`])([^"'`]*)\1/g)) out.push(...toks(m[2]));
  for (const m of src.matchAll(/\bclass(?:Name)?\s*[=:]\s*\\?(["'`])([^"'`\\]*)/g)) out.push(...toks(m[2]));
  for (const m of src.matchAll(/classList\.(?:add|remove|toggle|contains|replace)\(([^)]*)\)/g)) for (const s of m[1].matchAll(/(["'`])([^"'`]*)\1/g)) out.push(...toks(s[2]));
  for (const m of src.matchAll(/(?:querySelector(?:All)?|closest|matches)\(\s*(["'`])([^"'`]*)\1/g)) for (const c of m[2].matchAll(/\.([a-zA-Z_][\w-]*)/g)) out.push(c[1]);
  for (const m of src.matchAll(/(?:\bcss\s*=|textContent\s*=)\s*`([^`]*)`/g)) out.push(...cssClassNames(m[1].replace(/\$\{[^}]*\}/g, "")));
  return out;
}

/** Every badge-like class in one web file, deduplicated. */
export function badgeClasses(file: string, text: string): string[] {
  let names: string[] = [];
  if (file.endsWith(".css")) names = cssClassNames(text);
  else if (file.endsWith(".js")) names = jsClassNames(text);
  else {
    for (const m of text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) names.push(...cssClassNames(m[1]));
    for (const m of text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) names.push(...jsClassNames(m[1]));
    for (const m of text.matchAll(/\sclass="([^"]*)"/g)) names.push(...m[1].split(/\s+/));
  }
  return [...new Set(names.filter(isBadgeClass))].sort();
}

function badges(): Result {
  const files = walk(WEB, /\.(css|js|html)$/).filter((p) => !/brand-icons\.js$/.test(p));
  const legacy = ALLOW.badges ?? [], hits: string[] = [], used = new Set<AllowEntry>();
  let left = 0;
  for (const p of files) {
    const f = rel(p);
    for (const c of badgeClasses(f, readFileSync(p, "utf8"))) {
      const e = legacy.find((x) => x.file === f && x.contains === c);
      if (e) { used.add(e); left++; } else hits.push(`${f}: .${c} looks like a badge / tag / chip / pill; use quiet secondary text, a bare icon, or a plain control`);
    }
  }
  for (const e of legacy) if (!used.has(e)) hits.push(`scripts/review-allowlist.json: stale badges entry ${e.file} .${e.contains ?? "?"} (remove it)`);
  return hits.length
    ? { ok: false, summary: `${hits.length} badge finding(s)`, details: hits }
    : { ok: true, summary: left ? `no new badge classes; ${left} legacy class(es) still on the burn-down list` : "no badge, tag, chip, pill or count classes in web/" };
}

// ---------------------------------------------------------------- runner

let iconsResult: Result | undefined;
const CHECKS: Check[] = [
  { name: "typecheck", title: "Typecheck (tsc)", run: typecheck },
  { name: "lint", title: "Lint (eslint)", run: lint },
  { name: "build", title: "Build", run: build },
  { name: "test", title: "Test suite", run: tests },
  { name: "brand-icons", title: "Brand icons --check", run: brandIcons },
  { name: "colours", title: "No hard-coded colours", run: colours },
  { name: "icons", title: "Every provider has an icon", run: () => iconsResult! },
  { name: "intros", title: "Short intros / empty states", run: intros },
  { name: "svg", title: "SVG sprites well-formed", run: svgSprites },
  { name: "icon-grid", title: "Icons on the 16px pixel grid", run: iconGrid },
  { name: "accent", title: "朱砂 accent budget", run: accent },
  { name: "important", title: "!important budget", run: important },
  { name: "motion", title: "Every role has motion", run: motion },
  { name: "badges", title: "No badges / chips / pills", run: badges },
];

function parseList(flag: string): string[] | undefined {
  const i = process.argv.indexOf(flag);
  return i < 0 ? undefined : (process.argv[i + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function pad(s: string, n: number): string {
  const w = [...s].reduce((a, c) => a + (/[\u1100-\uffff]/.test(c) ? 2 : 1), 0);
  return s + " ".repeat(Math.max(0, n - w));
}

async function main(): Promise<void> {
  if (process.argv.includes("--list")) { for (const c of CHECKS) console.log(`${c.name.padEnd(12)} ${c.title}`); return; }
  const only = parseList("--only"), skip = parseList("--skip") ?? [];
  const unknown = [...(only ?? []), ...skip].filter((n) => !CHECKS.some((c) => c.name === n));
  if (unknown.length) { console.error(`unknown check(s): ${unknown.join(", ")} (see --list)`); process.exit(2); }
  const chosen = CHECKS.filter((c) => (!only || only.includes(c.name)) && !skip.includes(c.name));

  const rows: { check: Check; res: Result; ms: number }[] = [];
  for (const check of chosen) {
    process.stdout.write(`… ${check.title}\n`);
    const t0 = Date.now();
    let res: Result;
    try {
      if (check.name === "icons") iconsResult = await providerIcons();
      res = check.run();
    } catch (err) {
      res = { ok: false, summary: `crashed: ${(err as Error).message}`, details: String((err as Error).stack ?? "").split("\n").slice(0, 8) };
    }
    rows.push({ check, res, ms: Date.now() - t0 });
  }

  for (const { check, res } of rows) {
    if (res.ok || !res.details?.length) continue;
    console.log(`\n── ${check.title} ──`);
    for (const d of res.details.slice(0, 60)) console.log(`  ${d}`);
    if (res.details.length > 60) console.log(`  … ${res.details.length - 60} more`);
  }

  const W = 30;
  console.log("\nCrane review — objective, code-only\n");
  console.log(`  ${pad("CHECK", W)} ${pad("RESULT", 6)} ${pad("TIME", 8)} DETAIL`);
  console.log(`  ${"─".repeat(W)} ${"─".repeat(6)} ${"─".repeat(8)} ${"─".repeat(50)}`);
  for (const { check, res, ms } of rows) {
    const verdict = res.skipped ? "SKIP" : res.ok ? "PASS" : "FAIL";
    console.log(`  ${pad(check.title, W)} ${pad(verdict, 6)} ${pad(`${(ms / 1000).toFixed(1)}s`, 8)} ${res.summary}`);
  }
  const failed = rows.filter((r) => !r.res.ok);
  console.log(`\n  ${failed.length ? `FAIL — ${failed.length} of ${rows.length} checks failed: ${failed.map((r) => r.check.name).join(", ")}` : `PASS — all ${rows.length} checks passed`}\n`);
  process.exitCode = failed.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
