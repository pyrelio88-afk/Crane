import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { assertStoreWritable, loadJsonStore, type CorruptStore } from "./store-guard.ts";
import { parseExecutionSelection, type ExecutionSelection } from "./execution-selection.ts";

export interface ProjectScript {
  id: string;
  label: string;
  command: string;
  cwd?: string;
}

export interface ProjectConfig {
  id: string;
  name: string;
  color: string;
  monogram: string;
  repos: string[];
  primaryRepo: string;
  wslDistro?: string;
  worktreeBaseBranch?: string;
  scripts: ProjectScript[];
  execution?: ExecutionSelection | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateProjectInput {
  id?: string;
  name?: string;
  color?: string;
  monogram?: string;
  primaryRepo: string;
  repos?: string[];
  wslDistro?: string;
  worktreeBaseBranch?: string;
  scripts?: ProjectScript[];
  execution?: ExecutionSelection | null;
}

const PALETTE = ["#d9381e", "#2563eb", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#16a34a"];

export function deriveMonogram(name: string): string {
  const words = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (!words.length) return "CR";
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return words[0].slice(0, 2).toUpperCase();
}

export function deriveProjectColor(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return PALETTE[(h >>> 0) % PALETTE.length];
}

/**
 * Normalize WSL URI/path formats into host-accessible paths on Windows while leaving POSIX paths intact.
 */
const badId = (): never => { throw Object.assign(new Error("Project id must be a string"), { status: 400 }); };

export function normalizeWslOrLocalPath(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : ""; // a missing / non-string path from a JSON body → 400, not TypeError
  if (!trimmed) throw Object.assign(new Error("Project path must not be empty"), { status: 400 });
  const wslUri = /^wsl:\/\/([^/]+)(\/.*)$/i.exec(trimmed);
  if (wslUri) {
    if (platform === "win32") {
      return `\\\\wsl.localhost\\${wslUri[1]}${wslUri[2].replace(/\//g, "\\")}`;
    }
    return wslUri[2];
  }
  if (platform === "win32") {
    const mntMatch = /^\/mnt\/([a-zA-Z])(\/.*)?$/.exec(trimmed);
    if (mntMatch) {
      const rest = (mntMatch[2] || "").replace(/\//g, "\\");
      return `${mntMatch[1].toUpperCase()}:${rest || "\\"}`;
    }
  }
  return resolve(trimmed);
}

function detectPackageScripts(repoPath: string): ProjectScript[] {
  const pkgPath = join(repoPath, "package.json");
  if (!existsSync(pkgPath)) return [];
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const scriptsObj = pkg?.scripts;
    if (!scriptsObj || typeof scriptsObj !== "object") return [];
    const interesting = ["dev", "test", "build", "lint", "typecheck"];
    const out: ProjectScript[] = [];
    for (const key of interesting) {
      if (typeof scriptsObj[key] === "string" && scriptsObj[key].trim()) {
        out.push({ id: key, label: key, command: `npm run ${key}` });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export class ProjectStore {
  home: string;
  file: string;
  private projects = new Map<string, ProjectConfig>();
  // Private restore lineage: a project ID, name, repo or creation clock can be reused.
  // Stored with the project, never taken from an HTTP create/update body or returned as config.
  private restoredFrom = new Map<string, string>();
  private pending = new Map<string, Promise<void>>();
  private corrupt?: CorruptStore;

  constructor(home: string) {
    this.home = resolve(home);
    this.file = join(this.home, "projects.json");
    this.load();
  }

  private load() {
    this.projects.clear();
    this.restoredFrom.clear();
    const loaded = loadJsonStore(this.file); // BC-10: unreadable → backed up, saves refused
    if (loaded.state === "corrupt") this.corrupt = loaded.corrupt;
    if (loaded.state !== "ok") return;
    try {
      const raw = loaded.value as any;
      const list: any[] = Array.isArray(raw?.projects) ? raw.projects : Array.isArray(raw) ? raw : [];
      for (const item of list) {
        if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.primaryRepo !== "string") continue;
        if (typeof item.restoredFrom === "string") this.restoredFrom.set(item.id, item.restoredFrom);
        else this.restoredFrom.delete(item.id);
        let execution: ExecutionSelection | null | undefined;
        try { if (item.execution !== undefined) execution = parseExecutionSelection(item.execution); } catch {}
        this.projects.set(item.id, {
          id: item.id,
          name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : basename(item.primaryRepo),
          color: typeof item.color === "string" ? item.color : deriveProjectColor(item.id),
          monogram: typeof item.monogram === "string" ? item.monogram : deriveMonogram(item.name || item.primaryRepo),
          repos: Array.isArray(item.repos) && item.repos.length ? item.repos.map(String) : [item.primaryRepo],
          primaryRepo: item.primaryRepo,
          ...(typeof item.wslDistro === "string" ? { wslDistro: item.wslDistro } : {}),
          ...(typeof item.worktreeBaseBranch === "string" ? { worktreeBaseBranch: item.worktreeBaseBranch } : {}),
          scripts: Array.isArray(item.scripts) ? item.scripts : [],
          ...(execution !== undefined ? { execution } : {}),
          createdAt: Number(item.createdAt || Date.now()),
          updatedAt: Number(item.updatedAt || Date.now()),
        });
      }
    } catch {}
  }

  private save() {
    assertStoreWritable(this.corrupt);
    mkdirSync(dirname(this.file), { recursive: true });
    const projects = [...this.projects.values()].map(p => ({ ...p, restoredFrom: this.restoredFrom.get(p.id) }));
    writeJsonAtomic(this.file, { version: 1, projects });
  }

  list(): ProjectConfig[] {
    return [...this.projects.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((p) => structuredClone(p));
  }

  get(id: string): ProjectConfig | undefined {
    const p = this.projects.get(id);
    return p ? structuredClone(p) : undefined;
  }

  isRestoredFrom(id: string, generation: string) {
    return this.projects.has(id) && this.restoredFrom.get(id) === generation;
  }

  trashPath(id: string) {
    return join(this.home, "state", "projects-trash", `${id.replace(/[^\w-]/g, "_")}.json`);
  }

  /** Async binding changes queue per project, including the Git probe, publication and any compensation.
   * Reserve synchronously: even a queued parallel creation must not be overtaken by a delete. */
  async withBindingChange<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(id) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(() => {}, () => {}); // a failed creation mustn't poison the next one
    this.pending.set(id, tail);
    try { return await result; }
    finally { if (this.pending.get(id) === tail) this.pending.delete(id); }
  }

  /** Other project writes are synchronous. Check before the FIRST write (including the trash manifest). */
  assertIdle(id: string) {
    if (this.pending.has(id)) throw Object.assign(new Error("项目正在更新会话，请稍后重试。"), {
      status: 409, code: "project_mutation_in_progress",
    });
  }

  create(input: CreateProjectInput, restoredFrom?: string): ProjectConfig {
    const primaryRepo = normalizeWslOrLocalPath(input.primaryRepo);
    if (!existsSync(primaryRepo) || !statSync(primaryRepo).isDirectory()) {
      throw Object.assign(new Error(`Project directory does not exist: ${primaryRepo}`), { status: 400 });
    }
    const repos = (Array.isArray(input.repos) && input.repos.length ? input.repos : [primaryRepo]).map((r) => normalizeWslOrLocalPath(r));
    if (!repos.includes(primaryRepo)) repos.unshift(primaryRepo);

    const id = (typeof input.id === "string" ? input.id.trim() : input.id == null ? "" : badId()) || `proj-${randomUUID().slice(0, 8)}`;
    this.assertIdle(id);
    if (this.projects.has(id)) throw Object.assign(new Error(`Project already exists: ${id}`), { status: 409 });
    assertStoreWritable(this.corrupt); // refuse before changing anything: a 503 leaves no ghost in memory (RB1 S-1)
    const name = input.name?.trim() || basename(primaryRepo) || id;
    const now = Date.now();
    const scripts = input.scripts?.length ? input.scripts : detectPackageScripts(primaryRepo);

    const proj: ProjectConfig = {
      id,
      name,
      color: input.color?.trim() || deriveProjectColor(name),
      monogram: input.monogram?.trim() || deriveMonogram(name),
      repos,
      primaryRepo,
      ...(input.wslDistro?.trim() ? { wslDistro: input.wslDistro.trim() } : {}),
      ...(input.worktreeBaseBranch?.trim() ? { worktreeBaseBranch: input.worktreeBaseBranch.trim() } : {}),
      scripts,
      ...(input.execution !== undefined ? { execution: parseExecutionSelection(input.execution) } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(id, proj);
    if (restoredFrom) this.restoredFrom.set(id, restoredFrom);
    this.save();
    return structuredClone(proj);
  }

  update(id: string, patch: Partial<Omit<ProjectConfig, "id" | "createdAt">>): ProjectConfig {
    this.assertIdle(id);
    const cur = this.projects.get(id);
    if (!cur) throw Object.assign(new Error(`No such project: ${id}`), { status: 404 });
    assertStoreWritable(this.corrupt); // RB1 S-1
    const next: ProjectConfig = {
      ...cur,
      ...(typeof patch.name === "string" && patch.name.trim() ? { name: patch.name.trim() } : {}),
      ...(typeof patch.color === "string" && patch.color.trim() ? { color: patch.color.trim() } : {}),
      ...(typeof patch.monogram === "string" && patch.monogram.trim() ? { monogram: patch.monogram.trim() } : {}),
      ...(typeof patch.worktreeBaseBranch === "string" ? { worktreeBaseBranch: patch.worktreeBaseBranch.trim() || undefined } : {}),
      ...(Array.isArray(patch.scripts) ? { scripts: patch.scripts } : {}),
      ...(patch.execution !== undefined ? { execution: parseExecutionSelection(patch.execution) } : {}),
      ...(Array.isArray(patch.repos) && patch.repos.length
        ? { repos: patch.repos.map((r) => normalizeWslOrLocalPath(r)) }
        : {}),
      updatedAt: Date.now(),
    };
    this.projects.set(id, next);
    this.save();
    return structuredClone(next);
  }

  remove(id: string): boolean {
    this.assertIdle(id);
    assertStoreWritable(this.corrupt); // RB1 S-1
    const deleted = this.projects.delete(id);
    this.restoredFrom.delete(id);
    if (deleted) this.save();
    return deleted;
  }
}
