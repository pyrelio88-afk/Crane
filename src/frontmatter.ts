/**
 * Minimal YAML front matter (the subset SKILL.md / agent files use): `key: value` scalars,
 * quoted strings, `|` / `>` block scalars, `- item` lists, inline `[a, b]` lists, and one level
 * of nested maps (e.g. `metadata:`). Anything fancier is kept as a raw string. Zero dependencies.
 */
export type FmValue = string | boolean | string[] | Record<string, string>;

export function splitFrontmatter(text: string): { data: Record<string, FmValue>; body: string; hasFrontmatter: boolean } {
  const t = text.replace(/^\uFEFF/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(t);
  if (!m) return { data: {}, body: t, hasFrontmatter: false };
  return { data: parseYamlSubset(m[1]), body: t.slice(m[0].length), hasFrontmatter: true };
}

const unquote = (s: string): string => {
  const v = s.trim();
  if (v.length >= 2 && v[0] === '"' && v.at(-1) === '"') {
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }
  if (v.length >= 2 && v[0] === "'" && v.at(-1) === "'") return v.slice(1, -1).replace(/''/g, "'");
  return v;
};

const stripComment = (s: string) => {
  // ` #` starts a comment outside quotes
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s;
};

function scalar(raw: string): string | boolean | string[] {
  const v = stripComment(raw).trim();
  if (v === "true") return true;
  if (v === "false") return false;
  if (v.startsWith("[") && v.endsWith("]")) return v.slice(1, -1).split(",").map((x) => unquote(x)).filter((x) => x !== "");
  return unquote(v);
}

export function parseYamlSubset(src: string): Record<string, FmValue> {
  const lines = src.split(/\r?\n/);
  const out: Record<string, FmValue> = {};
  let i = 0;
  const indent = (l: string) => l.length - l.trimStart().length;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#") || indent(line) > 0) { i++; continue; }
    const m = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(line);
    if (!m) { i++; continue; }
    const key = m[1];
    const rest = m[2].trim();
    i++;
    if (/^[|>][+-]?$/.test(rest)) {
      const block: string[] = [];
      while (i < lines.length && (lines[i].trim() === "" || indent(lines[i]) > 0)) { block.push(lines[i]); i++; }
      const min = Math.min(...block.filter((l) => l.trim()).map(indent), Infinity);
      const body = block.map((l) => l.slice(Number.isFinite(min) ? min : 0));
      while (body.length && !body.at(-1)!.trim()) body.pop();
      out[key] = rest.startsWith("|") ? body.join("\n") : body.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ").trim();
      continue;
    }
    if (rest === "") {
      const block: string[] = [];
      while (i < lines.length && (lines[i].trim() === "" || indent(lines[i]) > 0)) { if (lines[i].trim()) block.push(lines[i].trim()); i++; }
      if (block.length && block.every((l) => l.startsWith("- ") || l === "-")) out[key] = block.map((l) => unquote(stripComment(l.slice(1))));
      else if (block.length) {
        const map: Record<string, string> = {};
        for (const l of block) { const mm = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(l); if (mm) map[mm[1]] = unquote(stripComment(mm[2])); }
        out[key] = map;
      } else out[key] = "";
      continue;
    }
    out[key] = scalar(rest);
  }
  return out;
}
