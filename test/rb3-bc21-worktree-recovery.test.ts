/**
 * RB3 / BC-21：新建 worktree 的回滚与崩溃恢复。
 * A：保存 binding 失败回滚时，本次 `-b` 新建的分支也要删掉；
 * B：上次在 `worktree add` 后、binding 落盘前被杀，固定目录已被占：再建时接管这个本仓库登记的 worktree，
 *    不再每次重试先建一个新分支再失败。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "../src/worktrees.ts";

function hasGit(): boolean {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

function repoFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crane-rb3-wt-")));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "t@crane.local"]);
  git(repo, ["config", "user.name", "T"]);
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  return { root, repo, home: join(root, "home") };
}
const craneBranches = (repo: string) => git(repo, ["branch", "--list", "crane/*", "--format=%(refname:short)"]).split("\n").filter(Boolean);

test("BC-21 A: when saving the binding fails, rollback removes the worktree and the branch it created", async (t) => {
  if (!hasGit()) return;
  const { repo, home } = repoFixture(t);
  const wm = new WorktreeManager(home);
  t.mock.method(wm as any, "save", () => { throw Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" }); });
  await assert.rejects(wm.createWorktree({ threadKey: "t1", projectId: "p", repoPath: repo }), /ENOSPC/);
  assert.deepEqual(craneBranches(repo), [], "no crane/* branch left behind");
  assert.equal(git(repo, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

test("BC-21 B: a worktree left by a crash (no binding) is taken over instead of failing forever and leaking branches", async (t) => {
  if (!hasGit()) return;
  const { repo, home } = repoFixture(t);
  // First run: `worktree add` succeeded, then the process died before the binding reached disk.
  const before = await new WorktreeManager(home).createWorktree({ threadKey: "t2", projectId: "p", repoPath: repo });
  rmSync(join(home, "worktrees.json"));
  // Restart: a fresh manager creates the same session's worktree again, twice over.
  const first = await new WorktreeManager(home).createWorktree({ threadKey: "t2", projectId: "p", repoPath: repo });
  assert.equal(first.branch, before.branch, "the orphan worktree and its branch are adopted");
  assert.equal(realpathSync(first.worktreePath), realpathSync(before.worktreePath));
  rmSync(join(home, "worktrees.json"));
  const again = await new WorktreeManager(home).createWorktree({ threadKey: "t2", projectId: "p", repoPath: repo });
  assert.equal(again.branch, before.branch);
  assert.deepEqual(craneBranches(repo), [before.branch], "no extra branch per retry");
});

test("BC-21 B: an occupied directory that is not a worktree of this repository is refused before any branch is created", async (t) => {
  if (!hasGit()) return;
  const { repo, home } = repoFixture(t);
  const made = await new WorktreeManager(home).createWorktree({ threadKey: "t3", projectId: "p", repoPath: repo });
  git(repo, ["worktree", "remove", "--force", "--", made.worktreePath]);
  git(repo, ["branch", "-D", made.branch]);
  rmSync(join(home, "worktrees.json"));
  mkdirSync(made.worktreePath, { recursive: true });
  writeFileSync(join(made.worktreePath, "user-file.txt"), "keep me\n");
  await assert.rejects(new WorktreeManager(home).createWorktree({ threadKey: "t3", projectId: "p", repoPath: repo }), (e: any) => e?.status === 409);
  assert.deepEqual(craneBranches(repo), [], "no branch created for a directory Crane will not use");
});
