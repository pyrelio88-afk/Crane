/**
 * Agent Skills (SKILL.md, https://agentskills.io/specification) with progressive disclosure.
 *
 * - Scanned dirs, nearest first (a name found earlier wins): the role's own skills
 *   (<home>/roles/<id>/skills and role.skillsDir), <home>/skills (~/.crane/skills), then — if
 *   present — ~/.claude/skills and ~/.agents/skills.
 * - Only `name: description` goes into the system prompt; the `skill` tool loads the body on demand.
 * - `allowed-tools` can only NARROW the role's tools for the rest of the turn; it never grants a tool
 *   or a permission (all calls still go through modes and rules).
 * - Every SKILL.md is tracked by sha256; a skill whose file changed since it was last seen is flagged.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep, isAbsolute } from "node:path";
import { splitFrontmatter } from "./frontmatter.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { globToRegExp } from "./permissions.ts";

export type SkillSource = "role" | "crane" | "claude" | "agents";

export interface Skill {
  name: string;
  description: string;
  dir: string;
  path: string;
  source: SkillSource;
  hash: string;
  allowedTools?: string[];
  modelInvocable: boolean;
  changed?: { since: string; previousHash: string };
  warnings: string[];
}

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MAX_SKILL_BYTES = 256 * 1024;

export function skillDirs(o: { home: string; roleId: string; userHome?: string; roleSkillsDir?: string; extraDirs?: string[] }): { dir: string; source: SkillSource }[] {
  const out: { dir: string; source: SkillSource }[] = [];
  if (o.roleSkillsDir) out.push({ dir: o.roleSkillsDir, source: "role" });
  out.push({ dir: join(o.home, "roles", o.roleId, "skills"), source: "role" });
  out.push({ dir: join(o.home, "skills"), source: "crane" });
  for (const extra of o.extraDirs ?? []) {
    if (extra && typeof extra === "string") out.push({ dir: extra, source: "crane" });
  }
  if (o.userHome) {
    out.push({ dir: join(o.userHome, ".claude", "skills"), source: "claude" });
    out.push({ dir: join(o.userHome, ".agents", "skills"), source: "agents" });
  }
  return out;
}

const listOf = (v: unknown): string[] | undefined => {
  if (v === undefined || v === "") return undefined;
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof v === "string") {
    // "Bash(git:*) Read" or "Read, Grep" — split on commas/whitespace outside parentheses
    const out: string[] = [];
    let cur = "", depth = 0;
    for (const c of v) {
      if (c === "(") depth++;
      if (c === ")") depth = Math.max(0, depth - 1);
      if (depth === 0 && (c === "," || /\s/.test(c))) { if (cur.trim()) out.push(cur.trim()); cur = ""; continue; }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  return undefined;
};

/** Parse one SKILL.md. Returns null (with a reason) when it cannot be used. */
export function parseSkill(path: string, source: SkillSource): { skill?: Skill; error?: string } {
  let text: string;
  try {
    if (statSync(path).size > MAX_SKILL_BYTES) return { error: `${path}: larger than ${MAX_SKILL_BYTES} bytes` };
    text = readFileSync(path, "utf8");
  } catch (e: any) { return { error: `${path}: ${e.message}` }; }
  const dir = dirname(path);
  const folder = dir.split(/[\\/]/).at(-1) ?? "";
  const { data, hasFrontmatter } = splitFrontmatter(text);
  const warnings: string[] = [];
  if (!hasFrontmatter) return { error: `${path}: no YAML front matter` };
  let name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name) { name = folder; warnings.push("name missing; using the folder name"); }
  if (!NAME_RE.test(name)) {
    if (NAME_RE.test(folder)) { warnings.push(`name "${name}" is not lowercase-hyphen; using folder name`); name = folder; }
    else return { error: `${path}: invalid skill name "${name}"` };
  }
  if (name !== folder) warnings.push(`name "${name}" does not match folder "${folder}"`);
  let description = typeof data.description === "string" ? data.description.replace(/\s+/g, " ").trim() : "";
  if (!description) return { error: `${path}: description is required` };
  if (description.length > 1024) { warnings.push("description longer than 1024 chars (cut)"); description = description.slice(0, 1024); }
  const allowedTools = listOf(data["allowed-tools"] ?? data.allowedTools);
  const modelInvocable = data["disable-model-invocation"] !== true;
  const hash = createHash("sha256").update(text).digest("hex");
  return { skill: { name, description, dir, path, source, hash, allowedTools, modelInvocable, warnings } };
}

/** Scan dirs (nearest first). A name found earlier shadows later ones. */
export function scanSkills(dirs: { dir: string; source: SkillSource }[]): { skills: Skill[]; errors: string[] } {
  const skills: Skill[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const { dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    const directSkill = join(dir, "SKILL.md");
    if (existsSync(directSkill)) {
      const r = parseSkill(directSkill, source);
      if (r.error) errors.push(r.error);
      else if (r.skill && !seen.has(r.skill.name)) {
        seen.add(r.skill.name);
        skills.push(r.skill);
      }
    }
    let names: string[] = [];
    try { names = readdirSync(dir).sort(); } catch { continue; }
    for (const n of names) {
      const p = join(dir, n, "SKILL.md");
      if (!existsSync(p)) continue;
      const r = parseSkill(p, source);
      if (r.error) { errors.push(r.error); continue; }
      const s = r.skill!;
      if (seen.has(s.name)) continue;
      seen.add(s.name);
      skills.push(s);
    }
  }
  return { skills, errors };
}

// ---------- tool narrowing ----------

/** Claude Code / Agent Skills tool names → Crane tool names. */
const TOOL_ALIASES: Record<string, string[]> = {
  bash: ["bash"], read: ["read_file"], write: ["write_file"], edit: ["edit_file"], multiedit: ["edit_file"],
  grep: ["grep"], glob: ["list_dir"], ls: ["list_dir"], webfetch: ["web_fetch"], websearch: ["web_fetch"],
  todowrite: ["todo"], browser: ["browser"],
};

/** Tool name → allowed resource globs (null = any resource of that tool). */
export type ToolLimit = Map<string, string[] | null>;

export function parseAllowedTools(list: string[]): ToolLimit {
  const out: ToolLimit = new Map();
  for (const raw of list) {
    const m = /^([^()]+?)(?:\((.*)\))?$/.exec(raw.trim());
    if (!m) continue;
    const base = m[1].trim();
    const names = TOOL_ALIASES[base.toLowerCase()] ?? [base];
    let pattern: string | undefined;
    if (m[2] !== undefined && m[2].trim() && m[2].trim() !== "*") {
      pattern = m[2].trim().replace(/:\*$/, "*"); // Claude's `git:*` prefix form
    }
    for (const n of names) {
      const prev = out.get(n);
      if (pattern === undefined || prev === null) out.set(n, null);
      else out.set(n, [...(prev ?? []), pattern]);
    }
  }
  return out;
}

/** Intersection of two limits (narrowing only). */
export function intersectLimits(a: ToolLimit | null, b: ToolLimit): ToolLimit {
  if (!a) return b;
  const out: ToolLimit = new Map();
  for (const [name, pa] of a) {
    if (!b.has(name)) continue;
    const pb = b.get(name)!;
    out.set(name, pa === null ? pb : pb === null ? pa : pa.filter((p) => pb.includes(p)));
  }
  return out;
}

/** Is this call inside the limit? `resources` come from permissions.resourceOf. */
export function withinLimit(limit: ToolLimit, toolName: string, resources: string[], pathLike: boolean): boolean {
  if (!limit.has(toolName)) return false;
  const pats = limit.get(toolName);
  if (pats === null || pats === undefined) return true;
  return resources.every((r) => pats.some((p) => globToRegExp(p, pathLike ? "/" : undefined).test(r)));
}

// ---------- registry with hash tracking ----------

export class SkillRegistry {
  private stateFile: string;
  private dirs: { dir: string; source: SkillSource }[];
  private allow: string[];
  errors: string[] = [];

  constructor(o: { home: string; roleId: string; userHome?: string; roleSkillsDir?: string; extraDirs?: string[]; allow?: string[] }) {
    this.dirs = skillDirs(o);
    this.allow = o.allow ?? ["*"];
    this.stateFile = join(o.home, "state", `skills-${o.roleId}.json`);
  }

  /** Current skills (re-scanned on every call; cheap: a few stat/reads). */
  list(): Skill[] {
    const { skills, errors } = scanSkills(this.dirs);
    this.errors = errors;
    const allowed = this.allow.includes("*") ? skills : skills.filter((s) => this.allow.includes(s.name));
    this.track(allowed);
    return allowed;
  }

  get(name: string): Skill | undefined { return this.list().find((s) => s.name === name); }

  /** Remember each skill's hash; flag ones whose file changed since they were first recorded. */
  private track(skills: Skill[]) {
    let st: Record<string, { hash: string; path: string; firstSeen: string; changedAt?: string; previousHash?: string }> = {};
    try { st = JSON.parse(readFileSync(this.stateFile, "utf8")).skills ?? {}; } catch {}
    let dirty = false;
    const now = new Date().toISOString();
    for (const s of skills) {
      const k = `${s.name}@${s.path}`;
      const prev = st[k];
      if (!prev) { st[k] = { hash: s.hash, path: s.path, firstSeen: now }; dirty = true; continue; }
      if (prev.hash !== s.hash) {
        st[k] = { ...prev, previousHash: prev.hash, hash: s.hash, changedAt: now };
        dirty = true;
      }
      if (st[k].changedAt) s.changed = { since: st[k].changedAt!, previousHash: st[k].previousHash! };
    }
    if (dirty) {
      try { mkdirSync(dirname(this.stateFile), { recursive: true }); writeJsonAtomic(this.stateFile, { note: "SKILL.md hashes seen by Crane", skills: st }); } catch {}
    }
  }

  /** Mark the current version of a skill as reviewed (clears the "changed" flag). */
  acknowledge(name: string) {
    let st: any = {};
    try { st = JSON.parse(readFileSync(this.stateFile, "utf8")).skills ?? {}; } catch {}
    for (const k of Object.keys(st)) if (k.startsWith(`${name}@`)) { delete st[k].changedAt; delete st[k].previousHash; }
    mkdirSync(dirname(this.stateFile), { recursive: true });
    writeJsonAtomic(this.stateFile, { note: "SKILL.md hashes seen by Crane", skills: st });
  }

  /** Prompt section: one line per model-invocable skill. */
  promptSection(): string {
    const list = this.list().filter((s) => s.modelInvocable);
    if (!list.length) return "";
    return [
      "## Skills",
      "Skills are instructions for specific tasks. When a task matches a skill's description, load it with the skill tool before starting (skill {\"name\": …}).",
      ...list.map((s) => `- ${s.name}: ${s.description}`),
    ].join("\n");
  }
}

/** Read a file inside a skill directory (references/, scripts/, assets/). */
export function readSkillFile(skill: Skill, rel: string): string {
  if (!rel || rel.includes("\0")) throw new Error(`path escapes the skill folder: ${rel}`);
  const abs = resolve(skill.dir, rel);
  const r = relative(skill.dir, abs);
  if (r === ".." || r.startsWith(".." + sep) || isAbsolute(r) || (process.platform === "win32" && r.includes(":"))) {
    throw new Error(`path escapes the skill folder: ${rel}`);
  }
  const st = statSync(abs);
  const realRoot = realpathSync(skill.dir);
  const realTarget = realpathSync(abs);
  const realRel = relative(realRoot, realTarget);
  if (realRel === ".." || realRel.startsWith(".." + sep) || isAbsolute(realRel) || (process.platform === "win32" && realRel.includes(":"))) {
    throw new Error(`path escapes the skill folder through a symbolic link: ${rel}`);
  }
  if (st.isDirectory()) return readdirSync(abs).sort().join("\n");
  if (st.size > MAX_SKILL_BYTES) throw new Error(`${rel} is too large (${st.size} bytes)`);
  return readFileSync(abs, "utf8");
}

export function skillFiles(skill: Skill): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    for (const n of readdirSync(d).sort()) {
      if (n.startsWith(".")) continue;
      const p = join(d, n);
      const isDir = statSync(p).isDirectory();
      const rel = relative(skill.dir, p).split(sep).join("/");
      if (rel !== "SKILL.md") out.push(rel + (isDir ? "/" : ""));
      if (isDir && depth < 2 && out.length < 200) walk(p, depth + 1);
    }
  };
  try { walk(skill.dir, 0); } catch {}
  return out;
}
