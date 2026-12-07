// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { WorktreeManager } from "../../src/worktrees.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true, maxRetries: 5 });
});

function gitTest(name: string, run: () => Promise<void>) {
  return it(name, run, 30_000);
}

function repoFixture() {
  const root = mkdtempSync(join(tmpdir(), "crane-worktree-regression-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trimEnd();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.test");
  git("config", "user.name", "Crane test");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), "*.ignored\n");
  writeFileSync(join(repo, "tracked"), "baseline\n");
  writeFileSync(join(repo, "another"), "unchanged\n");
  git("add", "-A");
  git("commit", "-qm", "baseline");
  const home = join(root, "home");
  return { root, repo, git, home, worktrees: new WorktreeManager(home) };
}

gitTest("refuses to replace a directory with ignored contents while restoring a checkpoint", async () => {
  const { repo, worktrees } = repoFixture();
  const checkpoint = await worktrees.captureTurnCheckpoint("coder/session", repo);
  rmSync(join(repo, "tracked"));
  mkdirSync(join(repo, "tracked"));
  writeFileSync(join(repo, "tracked", "one.ignored"), "unsnapshotted");
  writeFileSync(join(repo, "another"), "keep this edit\n");

  await expect(worktrees.restoreCheckpoint("coder/session", checkpoint!.id, repo)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(join(repo, "tracked", "one.ignored"), "utf8")).toBe("unsnapshotted");
  expect(readFileSync(join(repo, "another"), "utf8")).toBe("keep this edit\n");
});

gitTest("restores a captured file/directory transition in both directions", async () => {
  const { repo, git, worktrees } = repoFixture();
  const checkpoint = await worktrees.captureTurnCheckpoint("coder/session", repo);
  rmSync(join(repo, "tracked"));
  mkdirSync(join(repo, "tracked"));
  writeFileSync(join(repo, "tracked", "new"), "current\n");

  const restored = await worktrees.restoreCheckpoint("coder/session", checkpoint!.id, repo);
  expect(readFileSync(join(repo, "tracked"), "utf8")).toBe("baseline\n");
  await worktrees.restoreCheckpoint("coder/session", restored.undoCheckpoint!.id, repo, restored.restored.treeSha);
  expect(readFileSync(join(repo, "tracked", "new"), "utf8")).toBe("current\n");
  expect(git("diff", "--cached", "--name-only")).toBe("");
});

gitTest("captures files staged before a new ignore rule, preserving the staged version", async () => {
  const { repo, git, worktrees } = repoFixture();
  writeFileSync(join(repo, "report.ignored"), "staged version\n");
  git("add", "-f", "report.ignored");
  writeFileSync(join(repo, "report.ignored"), "workspace version\n");
  const checkpoint = await worktrees.captureTurnCheckpoint("coder/session", repo);
  expect(git("show", `${checkpoint!.treeSha}:report.ignored`)).toBe("workspace version");
  expect(git("show", ":report.ignored")).toBe("staged version");
});

gitTest("retains concurrent first checkpoints and their pinned trees across restart", async () => {
  const { repo, git, home, worktrees } = repoFixture();
  const [first, second] = await Promise.all([
    worktrees.captureTurnCheckpoint("coder/session", repo),
    worktrees.captureTurnCheckpoint("coder/session", repo),
  ]);

  const checkpoints = new WorktreeManager(home).listCheckpoints("coder/session");
  expect(new Set(checkpoints.map(({ id }) => id))).toEqual(new Set([first?.id, second?.id]));
  expect(checkpoints.map(({ turn }) => turn)).toEqual([1, 2]);
  for (const checkpoint of checkpoints) {
    expect(git("rev-parse", `refs/crane/checkpoints/${checkpoint.id}`)).toBe(checkpoint.treeSha);
  }
});

gitTest("keeps bindings and files if Git cannot remove the worktree", async () => {
  const { root, repo, git, home, worktrees } = repoFixture();
  const binding = await worktrees.createWorktree({ threadKey: "coder/session", projectId: "p", repoPath: repo });
  const keptPath = join(binding.worktreePath, "only-copy");
  writeFileSync(keptPath, "valuable");
  const cp = await worktrees.captureTurnCheckpoint(binding.threadKey, binding.worktreePath);
  const moved = join(root, "moved-main-repo");
  renameSync(repo, moved);
  try {
    await expect(worktrees.removeWorktree(binding.threadKey, { force: true })).rejects.toThrow();
    expect(readFileSync(keptPath, "utf8")).toBe("valuable");
    const reopened = new WorktreeManager(home);
    expect(reopened.getBinding(binding.threadKey)).toEqual(binding);
    expect(reopened.listCheckpoints(binding.threadKey)).toEqual([cp]);
  } finally {
    renameSync(moved, repo);
  }
  expect(git("rev-parse", `refs/crane/checkpoints/${cp!.id}`)).toBe(cp!.treeSha);
});

gitTest("treats ignored files as local data before an unforced worktree removal", async () => {
  const { repo, worktrees } = repoFixture();
  const binding = await worktrees.createWorktree({ threadKey: "coder/session", projectId: "p", repoPath: repo });
  const keptPath = join(binding.worktreePath, "one.ignored");
  writeFileSync(keptPath, "valuable");

  await expect(worktrees.removeWorktree(binding.threadKey)).resolves.toMatchObject({ removed: false, dirty: true });
  expect(readFileSync(keptPath, "utf8")).toBe("valuable");
});

gitTest("keeps colliding session slugs apart and resists a duplicate binding", async () => {
  const { root, repo, worktrees } = repoFixture();
  const request = { threadKey: "coder/session", projectId: "..", repoPath: repo };
  const [first, concurrent] = await Promise.allSettled([
    worktrees.createWorktree(request),
    worktrees.bindLocal(request),
  ]);
  expect(first.status).toBe("fulfilled");
  expect(concurrent).toMatchObject({ status: "rejected", reason: { status: 409 } });
  const firstBinding = await worktrees.createWorktree(request);
  const secondBinding = await worktrees.createWorktree({ ...request, threadKey: "coder-session" });
  expect(firstBinding.worktreePath).not.toBe(secondBinding.worktreePath);
  expect(firstBinding.worktreePath.startsWith(join(root, ".crane-worktrees") + sep)).toBe(true);
  await expect(worktrees.bindLocal(request)).rejects.toMatchObject({ status: 409 });
  expect(worktrees.getBinding(firstBinding.threadKey)).toEqual(firstBinding);
});

gitTest("uses a literal path for diff, stage, and unstage, and validates the base revision", async () => {
  const { repo, git, worktrees } = repoFixture();
  writeFileSync(join(repo, "tracked"), "edit\n");
  writeFileSync(join(repo, "another"), "second edit\n");
  await expect(worktrees.stage(repo, "*")).rejects.toMatchObject({ status: 400 });
  expect(git("diff", "--cached", "--name-only")).toBe("");
  expect((await worktrees.diff(repo, { path: "*" })).rawDiff).toBe("");
  await expect(worktrees.diff(repo, { base: "--stat" })).rejects.toMatchObject({ status: 400 });
  expect((await worktrees.diff(repo, { base: "HEAD" })).rawDiff).toContain("diff --git");
  await worktrees.stage(repo);
  await worktrees.unstage(repo, "*");
  expect(git("diff", "--cached", "--name-only").split(/\r?\n/)).toEqual(["another", "tracked"]);
});

gitTest("reports a large rejected patch as a Git failure without an uncaught stream error", async () => {
  const { repo, worktrees } = repoFixture();
  await expect(worktrees.applyPatch(repo, "invalid patch\n".repeat(30_000))).rejects.toMatchObject({ status: 400 });
  expect(existsSync(join(repo, "tracked"))).toBe(true);
});

gitTest("refuses to preview or restore a checkpoint in a sibling worktree", async () => {
  const { repo, worktrees } = repoFixture();
  const first = await worktrees.createWorktree({ threadKey: "coder/one", projectId: "p", repoPath: repo });
  const second = await worktrees.createWorktree({ threadKey: "coder/two", projectId: "p", repoPath: repo });
  const checkpoint = await worktrees.captureTurnCheckpoint(first.threadKey, first.worktreePath);
  const secondFile = join(second.worktreePath, "tracked");
  writeFileSync(secondFile, "different worktree edit\n");

  await expect(worktrees.checkpointDiff(first.threadKey, checkpoint!.id, second.worktreePath)).rejects.toMatchObject({ status: 409 });
  await expect(worktrees.restoreCheckpoint(first.threadKey, checkpoint!.id, second.worktreePath)).rejects.toMatchObject({ status: 409 });
  await expect(worktrees.captureTurnCheckpoint(first.threadKey, second.worktreePath)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(secondFile, "utf8")).toBe("different worktree edit\n");
  expect(worktrees.listCheckpoints(first.threadKey)).toHaveLength(1);
});

gitTest("unstages files on a new branch with no first commit and keeps their contents", async () => {
  const { repo, git, worktrees } = repoFixture();
  git("switch", "--orphan", "initial");
  const file = join(repo, "first");
  writeFileSync(file, "first version");
  await worktrees.stage(repo, "first");
  expect(git("ls-files")).toBe("first");
  await worktrees.unstage(repo, "first");
  expect(git("ls-files")).toBe("");
  expect(readFileSync(file, "utf8")).toBe("first version");
  await worktrees.stage(repo);
  await worktrees.unstage(repo);
  expect(git("ls-files")).toBe("");
});
