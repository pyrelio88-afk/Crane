// Lint for agent-facing instructions (agent-text audit). Run by `npm run lint`.
// 1. AGENTS.md exists and stays within its byte budget.
// 2. Every repo path an agent-facing instruction file cites still exists (stale references were the most
//    common defect found by the audit: docs kept pointing at deleted files and outdated facts).
//
// What counts as a citation (scope fixed after the first version over- and under-matched):
//   - inline code spans and Markdown link targets in prose; fenced code blocks are examples, not citations;
//   - a path rooted at a top-level repo entry (`src/vault.ts`, `ui/src/`, `.github/workflows/test.yml`)
//     must exist exactly; `./x` and `../x` resolve against the citing doc's own directory;
//   - a bare file name or a partial path with a source extension (`vault.ts`, `lib/attention.ts`) must be
//     the tail of some file in the repo (shorthand is fine, a deleted file is not);
//   - URLs, npm packages (`@scope/pkg`), `owner/repo`, MIME types, absolute or home paths, and
//     placeholders (`<x>`, `{base}`, `$VAR`, `*`, `…`) are not repo paths and are skipped.
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const BUDGET = 2048;
// Files an agent loads as instructions. Optional ones are checked whenever they exist.
const OPTIONAL_DOCS = ["CLAUDE.md", ".cursorrules", ".github/copilot-instructions.md"];
const SOURCE_EXT = /\.(?:mdc?|ts|tsx|mts|cts|mjs|cjs|js|jsx|json|ya?ml|css|html|sh|ps1|py|cs|java|txt)$/;
const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "core-dist", ".gate", ".generated", "build", ".gradle",
  ".out", "coverage", "target", ".build", ".swiftpm", "DerivedData",
]);

export function agentDocs(root, files = repoIndex(root).files) {
  const present = new Set(files);
  const legacy = ["AGENTS.md", ...OPTIONAL_DOCS].filter((p) => present.has(p));
  return legacy.concat(files.filter((p) => p !== "AGENTS.md" && (
    /(?:^|\/)AGENTS(?:\.override)?\.md$/.test(p) ||
    /^docs\/agents\/[^/]+\.md$/.test(p) ||
    /^\.cursor\/rules\/.+\.mdc?$/.test(p) ||
    /^(?:\.agents\/)?skills\/(?:[^/]+\/)*SKILL\.md$/.test(p)
  )).sort());
}

export function repoIndex(root) {
  const top = new Set();
  const files = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (SKIP_DIRS.has(e.name) || p === "desktop/tauri/src-tauri/gen") continue;
      if (!e.isDirectory() && !e.isFile()) continue;
      if (!rel) top.add(e.name);
      if (e.isDirectory()) walk(p); else files.push(p);
    }
  };
  walk("");
  return { top, files };
}

/** Candidate repo-path citations in one Markdown text, with 1-based line numbers. */
export function citations(text) {
  const out = [];
  let fence;
  text.split(/\r?\n/).forEach((line, i) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return;
    }
    if (marker) { fence = marker[1]; return; }
    for (const m of line.matchAll(/`([^`\s]+)`/g)) out.push({ line: i + 1, raw: m[1] });
    for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) out.push({ line: i + 1, raw: m[1], link: true });
  });
  return out;
}

const NOT_A_PATH = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|#|\/|~|\$|@)|[<>{}*?…|]/i;

/** Returns a reason string when `raw` (cited in `doc`) looks like a repo path that does not exist, else null. */
export function brokenRef(raw, doc, { root, top, files }) {
  if (NOT_A_PATH.test(raw)) return null;
  const p = raw.replace(/[:#].*$/, "").replace(/[),.;，。；]+$/, "");
  if (!p || p === "." || p === "..") return null;
  if (/^\.{1,2}\//.test(p)) {
    const rel = normalize(join(dirname(doc), p)).replace(/\\/g, "/");
    if (rel === ".." || rel.startsWith("../")) return null;
    return existsSync(join(root, rel)) ? null : `relative path resolves to ${rel}, which does not exist`;
  }
  const first = p.split("/")[0];
  if (p.includes("/") && top.has(first)) return existsSync(join(root, p)) ? null : "does not exist";
  if (!SOURCE_EXT.test(p)) return null; // owner/repo, git refs, prose like 0/N: not repo paths
  const tail = `/${p}`;
  return files.some((f) => f === p || f.endsWith(tail)) ? null : "matches no file in the repo";
}

export function checkAgentDocs(root) {
  const errors = [];
  const rootDoc = lstatSync(join(root, "AGENTS.md"), { throwIfNoEntry: false });
  const size = rootDoc?.isFile() ? rootDoc.size : -1;
  if (size < 0) errors.push("AGENTS.md is missing");
  else if (size > BUDGET) errors.push(`AGENTS.md is ${size} bytes; budget is ${BUDGET}. Move checkable rules into tests/lint instead of adding prose.`);
  const index = { root, ...repoIndex(root) };
  const docs = agentDocs(root, index.files);
  for (const doc of docs) {
    for (const c of citations(readFileSync(join(root, doc), "utf8"))) {
      const why = brokenRef(c.raw, doc, index);
      if (why) errors.push(`${doc}:${c.line}: cites \`${c.raw}\`, which ${why}`);
    }
  }
  return { errors, docs, size };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const { errors, docs, size } = checkAgentDocs(join(dirname(fileURLToPath(import.meta.url)), ".."));
  if (errors.length) {
    for (const e of errors) console.error(`agent-docs: ${e}`);
    process.exit(1);
  }
  console.log(`agent-docs OK (${docs.length} file(s), AGENTS.md ${size}/${BUDGET} bytes)`);
}
