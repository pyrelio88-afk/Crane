/**
 * Hidden git snapshots (checkpoints) of a role's workspace, for undo / diff / rewind.
 *
 * A separate "shadow" repository lives in ~/.crane/roles/<id>/snapshots/ (GIT_DIR + its own index)
 * with GIT_WORK_TREE pointing at the workspace. The user's own .git is never touched: git never
 * adds `.git` paths, and we never run git against the workspace's repository. The workspace's
 * .gitignore files are honoured, so ignored files (.env, build output) are neither snapshotted
 * nor touched by a rewind. Nested repositories are recorded as gitlinks only (their files are not
 * snapshotted). Effects outside the workspace (network, databases, other paths) cannot be undone.
 *
 * Checkpoints are commits on refs/heads/main of the shadow repo, indexed in checkpoints.jsonl.
 * An unchanged tree reuses the previous checkpoint, so checkpointing often is cheap.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertCheckpointRestorePaths, parseCheckpointTree } from "./worktrees.ts";

export interface Checkpoint {
  id: string;            // commit sha
  tree: string;
  parent?: string;
  ts: number;
  label: string;
  sessionId?: string;
  turn?: number;
  tool?: string;
  callId?: string;
  kind: "turn" | "tool" | "safety" | "manual";
}

const MAX_PATCH = 400_000;

export function gitBin(): string { return process.env.CRANE_GIT || "git"; }

let gitOk: boolean | undefined;
export function gitAvailable(): boolean {
  if (gitOk === undefined) {
    const r = spawnSync(gitBin(), ["--version"], { encoding: "utf8", timeout: 5_000 });
    gitOk = !r.error && r.status === 0;
  }
  return gitOk;
}
export function resetGitCache() { gitOk = undefined; }

export class Snapshots {
  dir: string;
  workspace: string;
  enabled: boolean;
  disabledReason?: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: { dir: string; workspace: string; enabled?: boolean }) {
    this.dir = o.dir;
    this.workspace = o.workspace;
    this.enabled = o.enabled !== false;
    if (this.enabled && !gitAvailable()) { this.enabled = false; this.disabledReason = "git is not installed"; }
    if (o.enabled === false) this.disabledReason = "turned off for this role (snapshots.enabled = false)";
  }

  get gitDir() { return join(this.dir, "repo.git"); }
  get logPath() { return join(this.dir, "checkpoints.jsonl"); }

  private env(): Record<string, string> {
    return {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C", LC_ALL: "C",
      HOME: this.dir,                       // no user config, hooks or credential helpers
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.workspace,
      GIT_INDEX_FILE: join(this.dir, "index"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(this.dir, "gitconfig"),
      GIT_AUTHOR_NAME: "Crane", GIT_AUTHOR_EMAIL: "crane@localhost",
      GIT_COMMITTER_NAME: "Crane", GIT_COMMITTER_EMAIL: "crane@localhost",
      GIT_TERMINAL_PROMPT: "0",
    };
  }

  private git(args: string[], o: { timeoutMs?: number; input?: string } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(gitBin(), ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.quotepath=false", ...args],
        { cwd: this.workspace, env: this.env(), stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      let out = "", err = "";
      let failure: Error | undefined;
      const stop = (message: string) => {
        failure ??= new Error(message);
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => stop(`git ${args[0]} timed out`), o.timeoutMs ?? 60_000);
      child.stdout?.setEncoding("utf8").on("data", (data: string) => {
        if (out.length + data.length > 20_000_000) stop(`git ${args[0]} output exceeded the snapshot limit`);
        else if (!failure) out += data;
      });
      child.stderr?.setEncoding("utf8").on("data", (data: string) => { if (err.length < 64_000) err += data; });
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (code === 0) resolve(out);
        else reject(new Error(`git ${args[0]} failed: ${err.trim().split("\n").slice(-3).join(" | ") || `exit ${code}`}`));
      });
      if (child.stdin) { child.stdin.on("error", () => {}); child.stdin.end(o.input); }
    });
  }

  /** One git operation at a time per workspace. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  private async ensureRepo() {
    if (existsSync(join(this.gitDir, "HEAD"))) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, "gitconfig"), "");
    await this.git(["init", "--quiet"]);
    mkdirSync(join(this.gitDir, "info"), { recursive: true });
    writeFileSync(join(this.gitDir, "info", "exclude"), "# Crane snapshots: never record these\nnode_modules/\n.DS_Store\n.crane/out/\n");
  }

  list(o: { sessionId?: string; limit?: number } = {}): Checkpoint[] {
    if (!existsSync(this.logPath)) return [];
    const rows: Checkpoint[] = [];
    for (const l of readFileSync(this.logPath, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try { rows.push(JSON.parse(l)); } catch {}
    }
    const f = o.sessionId ? rows.filter((r) => r.sessionId === o.sessionId) : rows;
    return f.reverse().slice(0, o.limit ?? 200);
  }

  /** Find a checkpoint by id or unique prefix (≥ 7 chars). */
  find(idOrPrefix: string): Checkpoint | undefined {
    if (!/^[0-9a-f]{7,40}$/.test(idOrPrefix)) return undefined;
    const all = this.list({ limit: 100_000 });
    const hits = new Map(all.filter((c) => c.id.startsWith(idOrPrefix)).map((c) => [c.id, c]));
    return hits.size === 1 ? [...hits.values()][0] : undefined;
  }

  /** Record the workspace as it is now. Reuses the latest checkpoint when nothing changed. */
  checkpoint(meta: Omit<Checkpoint, "id" | "tree" | "parent" | "ts">): Promise<Checkpoint & { reused: boolean }> {
    if (!this.enabled) return Promise.reject(new Error(`snapshots disabled: ${this.disabledReason}`));
    return this.serial(async () => {
      await this.ensureRepo();
      return this.recordTree(await this.captureTree(), meta);
    });
  }

  private async captureTree() {
    await this.git(["add", "-A", "."]);
    return (await this.git(["write-tree"])).trim();
  }

  private async recordTree(tree: string, meta: Omit<Checkpoint, "id" | "tree" | "parent" | "ts">): Promise<Checkpoint & { reused: boolean }> {
    const head = (await this.git(["rev-parse", "--verify", "-q", "refs/heads/main"]).catch(() => "")).trim() || undefined;
    const last = this.list({ limit: 1 })[0];
    if (last && last.tree === tree && head === last.id) return { ...last, reused: true };
    const id = (await this.git(["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", meta.label.slice(0, 200) || "checkpoint"])).trim();
    await this.git(["update-ref", "refs/heads/main", id]);
    const cp: Checkpoint = { id, tree, parent: head, ts: Date.now(), ...meta };
    appendFileSync(this.logPath, JSON.stringify(cp) + "\n", { flush: true });
    return { ...cp, reused: false };
  }

  private checkpointById(id: string) {
    const target = this.find(id);
    if (!target) throw Object.assign(new Error(`no checkpoint ${id}`), { status: 404 });
    return target;
  }

  previewRestore(id: string): Promise<{ patch: string; truncated: boolean; currentTreeSha: string }> {
    return this.serial(async () => {
      const target = this.checkpointById(id);
      const currentTreeSha = await this.captureTree();
      const patch = await this.git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", currentTreeSha, target.tree, "--"]);
      return { patch: patch.slice(0, MAX_PATCH), truncated: patch.length > MAX_PATCH, currentTreeSha };
    });
  }

  /** What changed from a checkpoint to now (default) or to another checkpoint. */
  diff(id: string, to?: string): Promise<{ files: { path: string; added: number; removed: number; status: string }[]; patch: string; truncated: boolean }> {
    if (!this.enabled) return Promise.reject(new Error(`snapshots disabled: ${this.disabledReason}`));
    return this.serial(async () => {
      await this.ensureRepo();
      const range = to ? [id, to] : ["--cached", id];
      if (!to) await this.git(["add", "-A", "."]);
      const numstat = await this.git(["diff", "--no-color", "--no-renames", "--numstat", ...range]);
      const names = await this.git(["diff", "--no-color", "--no-renames", "--name-status", ...range]);
      const status = new Map(names.split("\n").filter(Boolean).map((l) => { const [s, ...p] = l.split("\t"); return [p.join("\t"), s] as const; }));
      const files = numstat.split("\n").filter(Boolean).map((l) => {
        const [a, r, ...p] = l.split("\t");
        const path = p.join("\t");
        return { path, added: a === "-" ? 0 : Number(a), removed: r === "-" ? 0 : Number(r), status: status.get(path) ?? "M" };
      });
      let patch = await this.git(["diff", "--no-color", "--no-renames", "--no-ext-diff", ...range]);
      const truncated = patch.length > MAX_PATCH;
      if (truncated) patch = patch.slice(0, MAX_PATCH) + "\n…[diff truncated]";
      return { files, patch, truncated };
    });
  }

  /**
   * Put the workspace back to a checkpoint. A safety checkpoint of the current state is taken first,
   * so a rewind can itself be undone. Only files tracked by the snapshots change; ignored files stay.
   */
  async restore(id: string, meta: { sessionId?: string; expectedTree?: string } = {}): Promise<{ restored: Checkpoint; safety: Checkpoint & { reused: boolean }; files: string[] }> {
    if (!this.enabled) throw Object.assign(new Error(`snapshots disabled: ${this.disabledReason}`), { status: 400 });
    return this.serial(async () => {
      const target = this.checkpointById(id);
      const currentTree = await this.captureTree();
      if (meta.expectedTree && currentTree !== meta.expectedTree) {
        throw Object.assign(new Error("the workspace changed since preview; refresh the diff before restoring"), { status: 409 });
      }
      const [current, next] = await Promise.all([this.git(["ls-tree", "-r", "-z", currentTree]), this.git(["ls-tree", "-r", "-z", target.tree])]);
      const files = assertCheckpointRestorePaths(this.workspace, parseCheckpointTree(current), parseCheckpointTree(next));
      const safety = await this.recordTree(currentTree, { label: `before rewind to ${target.id.slice(0, 8)}`, kind: "safety", sessionId: meta.sessionId });
      try {
        await this.git(["read-tree", "-u", "-m", currentTree, target.tree]);
      } catch (problem) {
        throw Object.assign(new Error(`checkpoint restore could not update the workspace: ${problem instanceof Error ? problem.message : String(problem)}`), { status: 409 });
      }
      return { restored: target, safety, files };
    });
  }
}
