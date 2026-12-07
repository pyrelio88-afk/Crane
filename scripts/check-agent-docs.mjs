// Lint for agent-facing instructions (agent-text audit). Run by `npm run lint`.
// 1. AGENTS.md exists and stays within its byte budget.
// 2. Every repo path cited in backticks in an agent-facing doc exists (stale references were the most
//    common defect found by the audit: docs kept pointing at deleted files and outdated facts).
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const BUDGET = 2048;
const AGENT_DOCS = ["AGENTS.md", ...(existsSync(join(ROOT, "docs/agents")) ? readdirSync(join(ROOT, "docs/agents")).filter((f) => f.endsWith(".md")).map((f) => `docs/agents/${f}`) : [])];
const errors = [];

const size = existsSync(join(ROOT, "AGENTS.md")) ? statSync(join(ROOT, "AGENTS.md")).size : -1;
if (size < 0) errors.push("AGENTS.md is missing");
else if (size > BUDGET) errors.push(`AGENTS.md is ${size} bytes; budget is ${BUDGET}. Move checkable rules into tests/lint instead of adding prose.`);

const PATHLIKE = /^(?:\.{0,2}[\w@-][\w.@-]*\/)+[\w.@*-]+$|^[\w.-]+\.(?:md|ts|tsx|mjs|cjs|js|json|ya?ml|css)$/;
for (const doc of AGENT_DOCS) {
  if (!existsSync(join(ROOT, doc))) continue;
  const text = readFileSync(join(ROOT, doc), "utf8");
  for (const m of text.matchAll(/`([^`\s]+)`/g)) {
    const p = m[1].replace(/[:#].*$/, "");
    if (!PATHLIKE.test(p) || p.includes("*") || /^https?:/.test(p)) continue;
    if (!existsSync(join(ROOT, p))) errors.push(`${doc}: cites \`${m[1]}\`, which does not exist`);
  }
}

if (errors.length) {
  for (const e of errors) console.error(`agent-docs: ${e}`);
  process.exit(1);
}
console.log(`agent-docs OK (${AGENT_DOCS.length} file(s), AGENTS.md ${size}/${BUDGET} bytes)`);
