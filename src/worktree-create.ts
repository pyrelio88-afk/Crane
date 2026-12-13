import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";

type Git = (cwd: string, args: string[]) => Promise<{ stdout: string }>;

/**
 * Only for a NEW worktree, never an adopted one. Record the random session/branch/path before
 * changing Git: a failed checkout, crash or unsafe rollback must still leave a recovery address.
 * The record is evidence for manual reconciliation, not authority to delete files on startup.
 */
export async function addTrackedWorktree<T extends { repoPath: string; worktreePath: string; branch: string; baseBranch: string }>(
  home: string, git: Git, binding: T, publish: () => T,
): Promise<T> {
  const { repoPath, worktreePath, branch, baseBranch } = binding;
  const ref = `refs/heads/${branch}`;
  const hasBranch = async () => (await git(repoPath, ["for-each-ref", "--format=%(refname)", "--", ref])).stdout.split(/\r?\n/).includes(ref);
  const base = await hasBranch() ? undefined :
    (await git(repoPath, ["rev-parse", "--verify", "--end-of-options", `${baseBranch}^{commit}`])).stdout.trim();
  const dir = join(home, "state", "pending-worktrees");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.json`);
  writeJsonAtomic(file, { version: 1, binding, newBranchBase: base });
  let added = false, settled = false;
  try {
    await git(repoPath, base ? ["worktree", "add", "-b", branch, "--", worktreePath, base]
      : ["worktree", "add", "--", worktreePath, branch]);
    added = true;
    const result = publish();
    settled = true;
    return result;
  } catch (problem) {
    if (!added) {
      // A failing Git hook may already have created the branch and/or worktree. Never guess ownership.
      settled = !existsSync(worktreePath) && (!base || !await hasBranch().catch(() => true));
      throw problem;
    }
    try {
      // Non-force removal alone may erase ignored files. Check those too and preserve edits and changed refs.
      const state = await git(worktreePath, ["status", "--porcelain=v2", "--ignored=matching", "--untracked-files=all", "-z"]);
      if (state.stdout || (await git(worktreePath, ["symbolic-ref", "HEAD"])).stdout.trim() !== ref ||
          (base && (await git(worktreePath, ["rev-parse", "HEAD"])).stdout.trim() !== base)) {
        throw new Error("the new worktree has changed");
      }
      await git(repoPath, ["worktree", "remove", "--", worktreePath]);
      // Compare and delete only the exact ref created here. Never force-delete a branch that moved.
      if (base) await git(repoPath, ["update-ref", "-d", ref, base]);
      settled = true;
    } catch (cleanup) {
      throw Object.assign(new AggregateError([problem, cleanup], "新工作区需要手动检查，恢复记录已保留。"), {
        code: "worktree_recovery_required",
      });
    }
    throw problem;
  } finally {
    if (settled) try { unlinkSync(file); } catch { /* stale evidence is safer than undoing a committed binding */ }
  }
}
