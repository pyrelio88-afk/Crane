import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { addTrackedWorktree } from "./worktree-create.ts";

const execFileAsync = promisify(execFile);

type BindingOptions = {
  repoOnly?: boolean;
  threadKey: string;
  projectId: string;
  repoPath: string;
  /** Publish a new session synchronously with the binding. Return its rollback for a failed save. */
  publishSession?: () => () => void;
};
type WorktreeOptions = BindingOptions & { branch?: string; baseBranch?: string };

/** The legacy fallback label `default` alone is not evidence that a user filed this thread. */
export function filedProjectId(binding?: ThreadWorktreeBinding) {
  if (binding?.projectScope === "project-v1" || (binding?.projectScope === undefined && binding?.projectId !== "default")) return binding?.projectId;
}

export interface ThreadWorktreeBinding {
  projectScope?: "project-v1" | "repo-v1";
  threadKey: string;
  projectId: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  mode: "local" | "worktree";
  createdAt: number;
}

export interface WorktreeCheckpoint {
  id: string;
  threadKey: string;
  turn: number;
  kind: "git-tree";
  treeSha: string;
  label: string;
  createdAt: number;
  purpose?: "turn" | "manual" | "safety";
  directory?: string;
}

export interface GitStatusEntry {
  path: string;
  origPath?: string;
  x: string;
  y: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitStatusSummary {
  git: boolean;
  branch: string;
  ahead: number;
  behind: number;
  clean: boolean;
  entries: GitStatusEntry[];
}

export interface DiffFileSummary {
  path: string;
  added: number;
  removed: number;
  status: "A" | "M" | "D" | "R";
}

function safeSlug(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "item";
}

function worktreeDirectoryName(key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `${safeSlug(key).replace(/^[.]+/, "") || "item"}-${hash}`;
}

function conflict(message: string): Error {
  return Object.assign(new Error(message), { status: 409 });
}

function realDirectory(directory: string): string {
  const path = realpathSync.native(directory);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

async function runGit(
  cwd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  try {
    // NT-SEC-03: workspace git config is agent-writable; its core.fsmonitor command must never run from Crane's git.
    const operation = execFileAsync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 60_000,
      windowsHide: true,
    });
    // Git can exit before consuming all input. The execFile result carries the command error.
    operation.child.stdin?.on("error", () => {});
    operation.child.stdin?.end(opts.input);
    return await operation;
  } catch (err: any) {
    throw Object.assign(new Error(String(err?.stderr || err?.message || "git command failed").trim()), {
      status: 400,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? ""),
    });
  }
}

/** Reject paths that could escape or cover the whole worktree. Returns a normalized relative path. */
export function validateDiscardPath(raw: string): string {
  const bad = (why: string) => Object.assign(new Error(`invalid discard path: ${why}`), { status: 400 });
  if (!raw.trim()) throw bad("empty");
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) throw bad("absolute paths are not allowed");
  if (raw.includes("\u0000")) throw bad("NUL byte");
  const relative = process.platform === "win32" ? raw.replace(/\\/g, "/") : raw;
  const segments = relative.split("/").filter((s) => s && s !== ".");
  if (!segments.length) throw bad("the worktree root cannot be discarded as a whole");
  if (segments.some((s) => s === "..")) throw bad("'..' is not allowed");
  if (segments[0] === ".git" || segments[0].startsWith(":")) throw bad("reserved path");
  return segments.join("/");
}

export function parsePorcelainV2Z(raw: string): Omit<GitStatusSummary, "git"> {
  const parts = raw.split("\u0000");
  let branch = "HEAD";
  let ahead = 0;
  let behind = 0;
  const entries: GitStatusEntry[] = [];

  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.startsWith("1 ")) {
      // Ordinary changed entry: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const fields = line.split(" ");
      const xy = fields[1] ?? "..";
      const filePath = fields.slice(8).join(" ");
      entries.push({
        path: filePath,
        x: xy[0] ?? ".",
        y: xy[1] ?? ".",
        staged: (xy[0] ?? ".") !== ".",
        unstaged: (xy[1] ?? ".") !== ".",
        untracked: false,
      });
    } else if (line.startsWith("2 ")) {
      // Rename/copy entry consumes next NUL-separated token for origPath
      const fields = line.split(" ");
      const xy = fields[1] ?? "..";
      const newPath = fields.slice(9).join(" ");
      const origPath = parts[++i];
      entries.push({
        path: newPath,
        origPath,
        x: xy[0] ?? ".",
        y: xy[1] ?? ".",
        staged: (xy[0] ?? ".") !== ".",
        unstaged: (xy[1] ?? ".") !== ".",
        untracked: false,
      });
    } else if (line.startsWith("u ")) {
      const fields = line.split(" ");
      const xy = fields[1] ?? "UU";
      const filePath = fields.slice(10).join(" ");
      entries.push({
        path: filePath,
        x: xy[0] ?? "U",
        y: xy[1] ?? "U",
        staged: false,
        unstaged: true,
        untracked: false,
      });
    } else if (line.startsWith("? ")) {
      entries.push({
        path: line.slice(2),
        x: "?",
        y: "?",
        staged: false,
        unstaged: true,
        untracked: true,
      });
    } else if (line.startsWith("! ")) {
      entries.push({ path: line.slice(2), x: "!", y: "!", staged: false, unstaged: false, untracked: true });
    }
  }

  return { branch, ahead, behind, clean: entries.length === 0, entries };
}

function fileStat(path: string) {
  try {
    return lstatSync(path);
  } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code !== "ENOENT") throw problem;
    return undefined;
  }
}

export function parseCheckpointTree(stdout: string): Map<string, string> {
  const paths = new Map<string, string>();
  for (const entry of stdout.split("\u0000").filter(Boolean)) {
    const separator = entry.indexOf("\t");
    paths.set(entry.slice(separator + 1), entry.slice(0, separator));
  }
  return paths;
}

/** Check for filesystem paths that git omitted from the safety tree, including ignored files. */
export function assertCheckpointRestorePaths(cwd: string, current: Map<string, string>, target: Map<string, string>) {
  const removed = new Set([...current.keys()].filter((path) => !target.has(path)));
  const blocked = (path: string) => conflict(`checkpoint restore would overwrite an unsnapshotted path: ${path}`);
  function checkDirectory(path: string) {
    for (const child of readdirSync(join(cwd, path), { withFileTypes: true })) {
      const childPath = `${path}/${child.name}`;
      if (child.isDirectory()) checkDirectory(childPath);
      else if (!removed.has(childPath)) throw blocked(childPath);
    }
  }

  for (const path of removed) {
    if (current.get(path)?.startsWith("160000 ")) throw conflict(`checkpoint restore requires changing a nested Git repository: ${path}`);
  }
  for (const [path, entry] of target) {
    const before = current.get(path);
    if (before === entry) continue;
    if (entry.startsWith("160000 ") || before?.startsWith("160000 ")) {
      throw conflict(`checkpoint restore requires changing a nested Git repository: ${path}`);
    }
    const parts = path.split("/");
    let prefix = "";
    for (const [index, component] of parts.entries()) {
      prefix = prefix ? `${prefix}/${component}` : component;
      const stat = fileStat(join(cwd, prefix));
      if (!stat) break;
      if (index === parts.length - 1) {
        if (stat.isDirectory()) checkDirectory(prefix);
        else if (!before) throw blocked(prefix);
      } else if (!stat.isDirectory()) {
        if (!removed.has(prefix)) throw blocked(prefix);
        break;
      }
    }
  }
  return [...removed, ...Array.from(target.keys()).filter((path) => target.get(path) !== current.get(path))];
}

export function summarizeUnifiedDiff(rawDiff: string): DiffFileSummary[] {
  const files: DiffFileSummary[] = [];
  let cur: DiffFileSummary | null = null;
  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      if (cur) files.push(cur);
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      cur = { path: m ? m[2] : line.slice(11), added: 0, removed: 0, status: "M" };
    } else if (cur) {
      if (line.startsWith("new file mode")) cur.status = "A";
      else if (line.startsWith("deleted file mode")) cur.status = "D";
      else if (line.startsWith("rename from")) cur.status = "R";
      else if (line.startsWith("+") && !line.startsWith("+++")) cur.added++;
      else if (line.startsWith("-") && !line.startsWith("---")) cur.removed++;
    }
  }
  if (cur) files.push(cur);
  return files;
}

export class WorktreeManager {
  home: string;
  file: string;
  private bindings = new Map<string, ThreadWorktreeBinding>();
  private checkpoints = new Map<string, WorktreeCheckpoint[]>();
  private changingBindings = new Set<string>();
  private restoring = new Set<string>();
  private capturing = new Map<string, number>();

  constructor(home: string) {
    this.home = resolve(home);
    this.file = join(this.home, "worktrees.json");
    this.load();
  }

  private load() {
    this.bindings.clear();
    this.checkpoints.clear();
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (raw?.bindings && typeof raw.bindings === "object") {
        for (const [k, v] of Object.entries(raw.bindings)) {
          if (v && typeof v === "object") this.bindings.set(k, v as ThreadWorktreeBinding);
        }
      }
      if (raw?.checkpoints && typeof raw.checkpoints === "object") {
        for (const [k, v] of Object.entries(raw.checkpoints)) {
          if (Array.isArray(v)) this.checkpoints.set(k, v as WorktreeCheckpoint[]);
        }
      }
    } catch {}
  }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, {
      version: 1,
      bindings: Object.fromEntries(this.bindings.entries()),
      checkpoints: Object.fromEntries(this.checkpoints.entries()),
    });
  }

  async isGitRepo(cwd: string): Promise<boolean> {
    if (!existsSync(cwd)) return false;
    try {
      const { stdout } = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  async branches(cwd: string): Promise<{ current: string; branches: string[]; git: boolean }> {
    if (!(await this.isGitRepo(cwd))) return { current: "", branches: [], git: false };
    const [{ stdout: refs }, { stdout: current }] = await Promise.all([
      runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
      runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ({ stdout: "" })),
    ]);
    return { current: current.trim(), branches: refs.trim().split(/\r?\n/).filter(Boolean), git: true };
  }

  getBinding(threadKey: string): ThreadWorktreeBinding | undefined {
    const b = this.bindings.get(threadKey);
    return b ? structuredClone(b) : undefined;
  }

  assertBindingIdle(threadKey: string) {
    if (this.changingBindings.has(threadKey)) throw conflict("a worktree operation is already in progress for this session");
  }

  /** Only after a generation-checked archive review. Legacy default rows start unfiled. */
  confirmArchivedBinding(key: string, projectId: string, createdAt: number | undefined) {
    const b = this.bindings.get(key);
    if (!b || b.projectId !== projectId || b.createdAt !== createdAt || b.projectScope === "repo-v1") throw conflict("binding changed");
    if (filedProjectId(b) === projectId) return;
    if (projectId !== "default" || b.projectScope !== undefined || !Number.isSafeInteger(createdAt)) throw conflict("unknown project scope");
    this.bindings.set(key, { ...b, projectScope: "project-v1" });
    try { this.save(); } catch (error) { this.bindings.set(key, b); throw error; }
  }

  listBindings(projectId?: string, byLabel = false): ThreadWorktreeBinding[] {
    return [...this.bindings.values()]
      .filter((b) => !projectId || (byLabel ? b.projectId : filedProjectId(b)) === projectId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((b) => structuredClone(b));
  }

  listCheckpoints(threadKey: string): WorktreeCheckpoint[] {
    return structuredClone(this.checkpoints.get(threadKey) ?? []);
  }

  private async changeBinding<T>(threadKey: string, operation: () => Promise<T>): Promise<T> {
    this.assertBindingIdle(threadKey);
    if (this.capturing.has(threadKey)) {
      throw conflict("a worktree operation is already in progress for this session");
    }
    this.changingBindings.add(threadKey);
    try {
      return await operation();
    } finally {
      this.changingBindings.delete(threadKey);
    }
  }

  private existingBinding(opts: BindingOptions, repoPath: string, mode: ThreadWorktreeBinding["mode"]) {
    const binding = this.getBinding(opts.threadKey);
    if (binding && (binding.repoPath !== repoPath || binding.projectId !== opts.projectId || binding.mode !== mode ||
        filedProjectId(binding) !== (opts.repoOnly ? undefined : opts.projectId))) {
      throw conflict("the session already has a working directory");
    }
    return binding;
  }

  private saveBinding(binding: ThreadWorktreeBinding, publishSession?: BindingOptions["publishSession"]) {
    const rollback = publishSession?.();
    this.bindings.set(binding.threadKey, binding);
    try {
      this.save();
    } catch (problem) {
      this.bindings.delete(binding.threadKey);
      rollback?.();
      throw problem;
    }
    return structuredClone(binding);
  }

  async bindLocal(opts: BindingOptions): Promise<ThreadWorktreeBinding> {
    return this.changeBinding(opts.threadKey, () => this.bindNewLocal(opts));
  }

  private async bindNewLocal(opts: BindingOptions): Promise<ThreadWorktreeBinding> {
    const repoPath = resolve(opts.repoPath);
    const existing = this.existingBinding(opts, repoPath, "local");
    if (existing) return existing;
    let branch = "local";
    if (await this.isGitRepo(repoPath)) {
      const { stdout } = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ({ stdout: "HEAD" }));
      branch = stdout.trim() || "HEAD";
    }
    const rec: ThreadWorktreeBinding = {
      threadKey: opts.threadKey,
      projectId: opts.projectId, projectScope: opts.repoOnly ? "repo-v1" : "project-v1",
      repoPath,
      worktreePath: repoPath,
      branch,
      baseBranch: branch,
      mode: "local",
      createdAt: Date.now(),
    };
    return this.saveBinding(rec, opts.publishSession);
  }

  async createWorktree(opts: WorktreeOptions): Promise<ThreadWorktreeBinding> {
    return this.changeBinding(opts.threadKey, () => this.createNewWorktree(opts));
  }

  private async createNewWorktree(opts: WorktreeOptions): Promise<ThreadWorktreeBinding> {
    const repoPath = resolve(opts.repoPath);
    const existing = this.existingBinding(opts, repoPath, "worktree");
    if (existing) {
      if ((opts.branch?.trim() && opts.branch.trim() !== existing.branch) ||
          (opts.baseBranch?.trim() && opts.baseBranch.trim() !== existing.baseBranch)) {
        throw conflict("the session already has a worktree on a different branch");
      }
      return existing;
    }
    if (!(await this.isGitRepo(repoPath))) {
      throw Object.assign(new Error(`Not a Git repository: ${repoPath}`), { status: 400 });
    }
    const baseBranch = opts.baseBranch?.trim()
      || (await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).then((r) => r.stdout.trim()))
      || "HEAD";
    const branch = opts.branch?.trim() || `crane/${safeSlug(opts.threadKey)}-${randomUUID().slice(0, 6)}`;
    const wtRoot = join(dirname(repoPath), ".crane-worktrees", worktreeDirectoryName(opts.projectId));
    const wtDir = join(wtRoot, worktreeDirectoryName(opts.threadKey));
    // BC-21: a run killed after `worktree add` but before the binding was saved left this directory behind.
    // Adopt it when it is this repository's worktree; refuse any other occupant before a branch is created.
    const orphan = await this.orphanWorktree(repoPath, wtDir);
    if (orphan && (!opts.branch?.trim() || opts.branch.trim() === orphan.branch)) {
      return this.saveBinding({
        threadKey: opts.threadKey,
        projectId: opts.projectId, projectScope: opts.repoOnly ? "repo-v1" : "project-v1",
        repoPath,
        worktreePath: wtDir,
        branch: orphan.branch,
        baseBranch,
        mode: "worktree",
        createdAt: Date.now(),
      }, opts.publishSession);
    }
    if (orphan || existsSync(wtDir)) throw conflict(`the session's worktree directory is already in use: ${wtDir}`);

    const rec: ThreadWorktreeBinding = {
      threadKey: opts.threadKey,
      projectId: opts.projectId, projectScope: opts.repoOnly ? "repo-v1" : "project-v1",
      repoPath,
      worktreePath: wtDir,
      branch,
      baseBranch,
      mode: "worktree",
      createdAt: Date.now(),
    };
    return addTrackedWorktree(this.home, runGit, rec, () => this.saveBinding(rec, opts.publishSession));
  }

  /** BC-21: `wtDir` as a registered worktree of `repoPath` on a branch, from `git worktree list --porcelain`. */
  private async orphanWorktree(repoPath: string, wtDir: string): Promise<{ branch: string } | undefined> {
    if (!existsSync(wtDir)) return undefined;
    const same = (a: string) => { try { return realpathSync(a) === realpathSync(wtDir); } catch { return false; } };
    const { stdout } = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
    for (const block of stdout.split(/\n\n+/)) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
      if (path && branch && same(path)) return { branch };
    }
    return undefined;
  }

  async status(cwd: string): Promise<GitStatusSummary> {
    if (!(await this.isGitRepo(cwd))) {
      return { git: false, branch: "", ahead: 0, behind: 0, clean: true, entries: [] };
    }
    const { stdout } = await runGit(cwd, ["status", "--porcelain=v2", "--branch", "-z"]);
    return { git: true, ...parsePorcelainV2Z(stdout) };
  }

  async diff(cwd: string, opts: { path?: string; staged?: boolean; base?: string } = {}): Promise<{ rawDiff: string; files: DiffFileSummary[] }> {
    if (!(await this.isGitRepo(cwd))) return { rawDiff: "", files: [] };
    const args = ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv"];
    if (opts.staged) args.push("--cached");
    if (opts.base) {
      const { stdout } = await runGit(cwd, ["rev-parse", "--verify", "--end-of-options", `${opts.base}^{tree}`]);
      args.push(stdout.trim());
    }
    args.push("--");
    if (opts.path) args.push(opts.path);
    const { stdout } = await runGit(cwd, args);
    return { rawDiff: stdout, files: summarizeUnifiedDiff(stdout) };
  }

  async stage(cwd: string, filePath?: string) {
    const args = filePath ? ["--literal-pathspecs", "add", "--", filePath] : ["add", "-A"];
    await runGit(cwd, args);
  }

  async unstage(cwd: string, filePath?: string) {
    const args = filePath ? ["--literal-pathspecs", "reset", "-q", "HEAD", "--", filePath] : ["reset", "-q", "HEAD"];
    try {
      await runGit(cwd, args);
    } catch (problem) {
      const { stdout } = await runGit(cwd, ["status", "--porcelain=v2", "--branch", "--untracked-files=no", "-z"]);
      if (!stdout.startsWith("# branch.oid (initial)\u0000")) throw problem;
      await runGit(cwd, ["--literal-pathspecs", "rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", filePath || "."]);
    }
  }

  async applyPatch(cwd: string, patch: string, opts: { cached?: boolean; reverse?: boolean } = {}) {
    const args = ["apply"];
    if (opts.cached !== false) args.push("--cached");
    if (opts.reverse) args.push("--reverse");
    args.push("-");
    await runGit(cwd, args, { input: patch });
  }

  /**
   * Discard local changes for one path. Never falls back to deleting files when git fails:
   * tracked paths go through `git checkout`, and only paths git itself reports as entirely
   * untracked are removed, via `git clean`. Git errors surface as 409 with stderr attached.
   */
  async discard(cwd: string, opts: { path?: string; patch?: string } = {}) {
    if (typeof opts.patch === "string" && opts.patch.trim()) {
      await this.applyPatch(cwd, opts.patch, { cached: false, reverse: true });
      return;
    }
    if (typeof opts.path !== "string") return;
    const path = validateDiscardPath(opts.path);
    const conflict = (err: any) => Object.assign(new Error(String(err?.message || "git command failed")), {
      status: 409,
      stderr: String(err?.stderr ?? ""),
    });
    // Treat the path literally: "*" or ":(glob)" must never widen what gets discarded.
    const literal = { GIT_LITERAL_PATHSPECS: "1" };
    let porcelain: string;
    try {
      porcelain = (await runGit(cwd, ["status", "--porcelain", "-z", "--untracked-files=all", "--", path], { env: literal })).stdout;
    } catch (err) {
      throw conflict(err);
    }
    const records = porcelain.split("\u0000").filter(Boolean);
    const entries: Array<{ code: string; file: string }> = [];
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      const code = rec.slice(0, 2);
      entries.push({ code, file: rec.slice(3) });
      if (code[0] === "R" || code[0] === "C") i++; // rename/copy: next record is the original path
    }
    if (!entries.length) return;
    const untracked = entries.filter((e) => e.code === "??");
    const tracked = entries.length - untracked.length;
    try {
      if (tracked > 0) {
        await runGit(cwd, ["checkout", "--", path], { env: literal });
      } else {
        // Every entry under the path is untracked: let git remove exactly those files.
        await runGit(cwd, ["clean", "-f", "-d", "-q", "--", path], { env: literal });
      }
    } catch (err) {
      throw conflict(err);
    }
  }

  async commit(cwd: string, message: string, opts: { amend?: boolean } = {}): Promise<{ sha: string }> {
    const args = ["commit", "-m", message.trim() || "chore: checkpoint"];
    if (opts.amend) args.push("--amend");
    await runGit(cwd, args);
    const { stdout } = await runGit(cwd, ["rev-parse", "HEAD"]);
    return { sha: stdout.trim() };
  }

  async push(cwd: string, opts: { remote?: string; branch?: string; setUpstream?: boolean } = {}): Promise<{ output: string }> {
    const args = ["push"];
    if (opts.setUpstream) args.push("-u");
    args.push("--", opts.remote || "origin");
    if (opts.branch) args.push(opts.branch);
    const { stdout, stderr } = await runGit(cwd, args);
    return { output: (stdout + "\n" + stderr).trim() };
  }

  /**
   * Zero-copy git write-tree turn checkpoint using an isolated temporary GIT_INDEX_FILE,
   * leaving the user's real Git staging area and commit history completely untouched.
   */
  private async currentTree(cwd: string): Promise<string> {
    const tempDir = mkdtempSync(join(tmpdir(), "crane-wt-idx-"));
    try {
      const tempIdx = join(tempDir, "index");
      const env = { GIT_INDEX_FILE: tempIdx };
      const { stdout: indexPath } = await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      try {
        // Preserve Git's racy-clean check: a fresh index mtime can hide same-tick, same-size edits.
        const index = indexPath.trimEnd(), stamp = Number(statSync(index, { bigint: true }).mtimeNs / 1_000_000_000n);
        copyFileSync(index, tempIdx);
        utimesSync(tempIdx, stamp, stamp);
      } catch (problem) {
        if ((problem as NodeJS.ErrnoException).code !== "ENOENT") throw problem;
      }
      await runGit(cwd, ["add", "-A"], { env });
      const { stdout } = await runGit(cwd, ["write-tree"], { env });
      return stdout.trim();
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }
  }

  private checkpointRef(checkpointId: string): string {
    return `refs/crane/checkpoints/${safeSlug(checkpointId)}`;
  }

  async captureTurnCheckpoint(threadKey: string, cwd: string, opts: { turn?: number; label?: string; purpose?: WorktreeCheckpoint["purpose"] } = {}): Promise<WorktreeCheckpoint | null> {
    if (this.changingBindings.has(threadKey)) throw conflict("a worktree operation is already in progress for this session");
    this.capturing.set(threadKey, (this.capturing.get(threadKey) ?? 0) + 1);
    try {
      return await this.captureCheckpoint(threadKey, cwd, opts);
    } finally {
      const left = (this.capturing.get(threadKey) ?? 1) - 1;
      if (left) this.capturing.set(threadKey, left);
      else this.capturing.delete(threadKey);
    }
  }

  private async checkpointDirectory(cwd: string): Promise<string> {
    const directory = realDirectory(cwd);
    const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (realDirectory(stdout.trimEnd()) !== directory) {
      throw conflict("a Git checkpoint requires the repository's working directory");
    }
    return directory;
  }

  private async captureCheckpoint(threadKey: string, cwd: string, opts: { turn?: number; label?: string; purpose?: WorktreeCheckpoint["purpose"] }): Promise<WorktreeCheckpoint | null> {
    if (!(await this.isGitRepo(cwd))) return null;
    const directory = await this.checkpointDirectory(cwd);
    const binding = this.bindings.get(threadKey);
    if (binding && realDirectory(binding.worktreePath) !== directory) throw conflict("the session is bound to a different working directory");
    const treeSha = await this.currentTree(cwd);
    const id = `wtcp-${randomUUID()}`;
    // A checkpoint is only durable once its tree has a ref.
    await runGit(cwd, ["update-ref", this.checkpointRef(id), treeSha]);
    const arr = this.checkpoints.get(threadKey) ?? [];
    const cp: WorktreeCheckpoint = {
      id,
      threadKey,
      turn: opts.turn ?? arr.length + 1,
      kind: "git-tree",
      treeSha,
      label: opts.label || `Turn ${arr.length + 1}`,
      createdAt: Date.now(),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      directory,
    };
    this.checkpoints.set(threadKey, [...arr, cp]);
    try {
      this.save();
    } catch (problem) {
      if (arr.length) this.checkpoints.set(threadKey, arr);
      else this.checkpoints.delete(threadKey);
      await runGit(cwd, ["update-ref", "-d", this.checkpointRef(id)]).catch(() => {});
      throw problem;
    }
    return structuredClone(cp);
  }

  /** Seam for tests: the undo snapshot taken before a restore. */
  protected captureCheckpointForRestore(threadKey: string, cwd: string, label: string): Promise<WorktreeCheckpoint | null> {
    return this.captureCheckpoint(threadKey, cwd, { label, purpose: "safety" });
  }

  private checkpoint(threadKey: string, checkpointId: string): WorktreeCheckpoint {
    const cp = this.checkpoints.get(threadKey)?.find((c) => c.id === checkpointId);
    if (!cp) throw Object.assign(new Error(`No such checkpoint: ${checkpointId}`), { status: 404 });
    return cp;
  }

  private checkCheckpointDirectory(cp: WorktreeCheckpoint, directory: string) {
    const binding = this.bindings.get(cp.threadKey);
    const expected = cp.directory ?? (binding && realDirectory(binding.worktreePath));
    if (expected !== directory) throw conflict("the checkpoint belongs to a different working directory");
  }

  async checkpointDiff(threadKey: string, checkpointId: string, cwd: string) {
    const cp = this.checkpoint(threadKey, checkpointId);
    const directory = await this.checkpointDirectory(cwd);
    this.checkCheckpointDirectory(cp, directory);
    const currentTreeSha = await this.currentTree(cwd);
    const { stdout } = await runGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", currentTreeSha, cp.treeSha, "--"]);
    return { patch: stdout.slice(0, 200_000), truncated: stdout.length > 200_000, currentTreeSha };
  }

  async restoreCheckpoint(
    threadKey: string,
    checkpointId: string,
    cwd: string,
    expectedTree?: string,
  ): Promise<{ restored: WorktreeCheckpoint; undoCheckpoint: WorktreeCheckpoint; restoredTreeSha: string; files: string[] }> {
    const cp = this.checkpoint(threadKey, checkpointId);
    const directory = await this.checkpointDirectory(cwd);
    this.checkCheckpointDirectory(cp, directory);
    if (this.restoring.has(directory)) throw conflict("a restore is already in progress for this working directory");
    this.restoring.add(directory);
    try {
      return await this.changeBinding(threadKey, () => this.restoreCheckpointFiles(cp, cwd, expectedTree));
    } finally {
      this.restoring.delete(directory);
    }
  }

  private async restoreCheckpointFiles(cp: WorktreeCheckpoint, cwd: string, expectedTree?: string) {
    if (expectedTree && await this.currentTree(cwd) !== expectedTree) {
      throw Object.assign(new Error("the worktree changed since preview; refresh the diff before restoring"), { status: 409 });
    }
    try {
      await runGit(cwd, ["cat-file", "-t", cp.treeSha]);
    } catch {
      throw Object.assign(new Error(`checkpoint tree ${cp.treeSha.slice(0, 8)} is no longer available in Git object store`), { status: 410 });
    }

    // Preserve current working state before mutating/deleting files so users can undo a restore.
    // If that snapshot cannot be taken (disk full, index.lock, timeout) the restore must not
    // proceed: it deletes files that would then be unrecoverable.
    let undoCheckpoint: WorktreeCheckpoint | null;
    try {
      undoCheckpoint = await this.captureCheckpointForRestore(cp.threadKey, cwd, `恢复前现场 · ${cp.label}`);
    } catch (err: any) {
      throw Object.assign(new Error(`could not snapshot the current worktree before restoring, so nothing was changed: ${String(err?.message || err)}`), { status: 409 });
    }
    if (!undoCheckpoint) {
      throw Object.assign(new Error("could not snapshot the current worktree before restoring, so nothing was changed"), { status: 409 });
    }
    if (expectedTree && undoCheckpoint.treeSha !== expectedTree) {
      throw conflict("the worktree changed since preview; refresh the diff before restoring");
    }

    const [current, target] = await Promise.all([
      runGit(cwd, ["ls-tree", "-r", "-z", undoCheckpoint.treeSha]),
      runGit(cwd, ["ls-tree", "-r", "-z", cp.treeSha]),
    ]);
    const files = assertCheckpointRestorePaths(cwd, parseCheckpointTree(current.stdout), parseCheckpointTree(target.stdout));
    const tempDir = mkdtempSync(join(tmpdir(), "crane-wt-restore-"));
    try {
      const env = { GIT_INDEX_FILE: join(tempDir, "index") };
      await runGit(cwd, ["read-tree", undoCheckpoint.treeSha], { env });
      try {
        await runGit(cwd, ["update-index", "--refresh"], { env });
        // The two-tree merge checks working files against the safety tree and preserves the real index.
        await runGit(cwd, ["read-tree", "-u", "-m", undoCheckpoint.treeSha, cp.treeSha], { env });
      } catch (problem) {
        throw conflict(`checkpoint restore could not update the worktree: ${problem instanceof Error ? problem.message : String(problem)}`);
      }
      return {
        restored: structuredClone(cp),
        undoCheckpoint,
        restoredTreeSha: cp.treeSha,
        files,
      };
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }
  }

  async removeWorktree(threadKey: string, opts: { force?: boolean } = {}): Promise<{ removed: boolean; dirty?: boolean; entries?: GitStatusEntry[] }> {
    return this.changeBinding(threadKey, () => this.removeBoundWorktree(threadKey, opts));
  }

  private async removeBoundWorktree(threadKey: string, opts: { force?: boolean } = {}): Promise<{ removed: boolean; dirty?: boolean; entries?: GitStatusEntry[] }> {
    const binding = this.bindings.get(threadKey);
    if (!binding) return { removed: false };
    if (binding.mode === "worktree" && existsSync(binding.worktreePath)) {
      if (!opts.force) {
        const { stdout } = await runGit(binding.worktreePath, ["status", "--porcelain=v2", "--ignored=matching", "-z"]);
        const state = parsePorcelainV2Z(stdout);
        if (!state.clean) return { removed: false, dirty: true, entries: state.entries };
      }
      const args = ["worktree", "remove"];
      if (opts.force) args.push("--force");
      args.push("--", binding.worktreePath);
      await runGit(binding.repoPath, args);
    }
    const threadCps = this.checkpoints.get(threadKey) ?? [];
    this.checkpoints.delete(threadKey);
    this.bindings.delete(threadKey);
    try {
      this.save();
    } catch (problem) {
      this.bindings.set(threadKey, binding);
      this.checkpoints.set(threadKey, threadCps);
      throw problem;
    }
    for (const cp of threadCps) {
      await runGit(binding.repoPath, ["update-ref", "-d", this.checkpointRef(cp.id)]).catch(() => {});
    }
    return { removed: true };
  }
}
