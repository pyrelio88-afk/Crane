/**
 * Project instructions: AGENTS.md / CLAUDE.md, read from the global dir (~/.crane) and then from
 * the project root down to the role's working dir, concatenated root → leaf (nearer files come
 * later, so they can refine earlier ones). Total capped at 32 KiB, like Codex's project_doc_max_bytes.
 * The project root is the nearest ancestor holding a .git entry (never above the user's home);
 * without one, only the working dir itself is read.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, relative, sep, isAbsolute } from "node:path";

export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];
export const INSTRUCTIONS_CAP = 32 * 1024;

export interface InstructionFile { path: string; bytes: number; truncated?: boolean; skipped?: boolean }

function projectRoot(workspace: string, userHome?: string): string {
  let d = resolve(workspace);
  const stop = userHome ? resolve(userHome) : undefined;
  for (;;) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d || d === stop) return resolve(workspace);
    d = up;
  }
}

/** Directories from the project root down to the workspace (inclusive). */
export function chain(workspace: string, userHome?: string): string[] {
  const root = projectRoot(workspace, userHome);
  const ws = resolve(workspace);
  const rel = relative(root, ws);
  if (!rel) return [root];
  if (rel.startsWith("..") || isAbsolute(rel)) return [ws];
  const out = [root];
  let cur = root;
  for (const part of rel.split(sep)) { cur = join(cur, part); out.push(cur); }
  return out;
}

export function loadInstructions(o: { globalDir: string; workspace: string; userHome?: string; cap?: number }): { text: string; files: InstructionFile[] } {
  const cap = o.cap ?? INSTRUCTIONS_CAP;
  const dirs = [o.globalDir, ...chain(o.workspace, o.userHome)];
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  const blocks: string[] = [];
  let used = 0;
  for (const d of dirs) {
    for (const name of INSTRUCTION_FILES) {
      const p = join(d, name);
      let real: string, identity: string;
      try {
        const stat = statSync(p, { bigint: true });
        if (!stat.isFile()) continue;
        real = realpathSync(p);
        identity = stat.ino ? `${stat.dev}:${stat.ino}` : real;
      } catch { continue; }
      if (seen.has(real) || seen.has(identity)) continue;
      seen.add(real); seen.add(identity);
      let text = readFileSync(p, "utf8").trim();
      const bytes = Buffer.byteLength(text);
      if (!text) continue;
      if (used >= cap) { files.push({ path: p, bytes, skipped: true }); continue; }
      let truncated = false;
      if (used + bytes > cap) {
        text = Buffer.from(text).subarray(0, cap - used).toString("utf8").replace(/\uFFFD$/, "");
        truncated = true;
      }
      used += Buffer.byteLength(text);
      files.push({ path: p, bytes, truncated: truncated || undefined });
      blocks.push(`### ${p}\n${text}${truncated ? "\n…[truncated: project instructions are capped at 32 KiB]" : ""}`);
    }
  }
  const text = blocks.length
    ? `## Project instructions (AGENTS.md / CLAUDE.md — later files are closer to the working dir and take precedence)\n${blocks.join("\n\n")}`
    : "";
  return { text, files };
}
