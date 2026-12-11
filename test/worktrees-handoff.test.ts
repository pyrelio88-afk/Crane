import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectStore, normalizeWslOrLocalPath } from "../src/projects.ts";
import { WorktreeManager, parsePorcelainV2Z } from "../src/worktrees.ts";
import { HandoffCompactor, serializeReviewComments } from "../src/handoff.ts";
import { parseForgeRemoteUrl, issueToThreadSpec } from "../src/forge.ts";

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("ProjectStore creates multi-repo projects and normalizes WSL paths", (t) => {
  const root = mkdtempSync(join(tmpdir(), "crane-proj-"));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test", build: "tsc" } }));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new ProjectStore(join(root, "home"));
  const p = store.create({ primaryRepo: repo, name: "Crane Core" });
  assert.equal(p.monogram, "CC");
  assert.equal(p.scripts.length, 2);

  assert.equal(normalizeWslOrLocalPath("wsl://Ubuntu/home/dev/app", "win32"), "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app");
  assert.equal(normalizeWslOrLocalPath("/mnt/d/work/repo", "win32"), "D:\\work\\repo");
});

test("WorktreeManager lifecycle, dirty protection & git write-tree turn checkpointing", async (t) => {
  if (!hasGit()) return;
  const root = mkdtempSync(join(tmpdir(), "crane-wt-"));
  const repo = join(root, "repo");
  const craneHome = join(root, "crane");
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  execFileSync("git", ["init"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@crane.local"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Crane Test"], { cwd: repo, windowsHide: true });
  writeFileSync(join(repo, "hello.txt"), "v1\n");
  execFileSync("git", ["add", "."], { cwd: repo, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });

  const mgr = new WorktreeManager(craneHome);
  const binding = await mgr.createWorktree({ threadKey: "coder/t1", projectId: "p1", repoPath: repo, branch: "feat/wt-test" });
  assert.equal(binding.mode, "worktree");
  assert.ok(existsSync(binding.worktreePath));

  // Modify inside isolated worktree without staging in real index
  writeFileSync(join(binding.worktreePath, "hello.txt"), "v2-dirty\n");
  const cp1 = await mgr.captureTurnCheckpoint("coder/t1", binding.worktreePath, { label: "after v2" });
  assert.ok(cp1?.treeSha);

  // Confirm user's real Git index stayed clean (hello.txt is unstaged, not staged by captureTurnCheckpoint)
  const st1 = await mgr.status(binding.worktreePath);
  assert.equal(st1.entries.length, 1);
  assert.equal(st1.entries[0].staged, false);
  assert.equal(st1.entries[0].unstaged, true);

  // Mutate further and create an extra file, then restore cp1
  writeFileSync(join(binding.worktreePath, "hello.txt"), "v3-bad\n");
  writeFileSync(join(binding.worktreePath, "extra.txt"), "temp");
  await mgr.restoreCheckpoint("coder/t1", cp1!.id, binding.worktreePath);
  assert.equal(readFileSync(join(binding.worktreePath, "hello.txt"), "utf8"), "v2-dirty\n");
  assert.equal(existsSync(join(binding.worktreePath, "extra.txt")), false);

  // Dirty protection refuses unforced removal, succeeds with force=true
  const refused = await mgr.removeWorktree("coder/t1", { force: false });
  assert.equal(refused.dirty, true);
  assert.equal(refused.removed, false);

  const forced = await mgr.removeWorktree("coder/t1", { force: true });
  assert.equal(forced.removed, true);
});

test("parsePorcelainV2Z parses renames, staged, unstaged, and untracked entries", () => {
  const raw = [
    "# branch.head feat/demo",
    "# branch.ab +2 -1",
    "1 .M N... 100644 100644 100644 aaa bbb src/a.ts",
    "2 R. N... 100644 100644 100644 aaa bbb R100 src/new.ts",
    "src/old.ts",
    "? untracked.md",
    "",
  ].join("\u0000");
  const st = parsePorcelainV2Z(raw);
  assert.equal(st.branch, "feat/demo");
  assert.equal(st.ahead, 2);
  assert.equal(st.behind, 1);
  assert.equal(st.entries.length, 3);
  assert.equal(st.entries[1].origPath, "src/old.ts");
  assert.equal(st.entries[2].untracked, true);
});

test("HandoffCompactor and Forge helpers build structured briefs and issue specs", () => {
  const comments = [
    { id: "c1", file: "src/app.ts", line: 42, comment: "Avoid global mutable state", createdAt: 1 },
  ];
  const serialized = serializeReviewComments(comments);
  assert.match(serialized, /\[Review @ src\/app\.ts:42\] Avoid global mutable state/);

  const compactor = new HandoffCompactor();
  const brief = compactor.buildBrief({
    roleId: "coder",
    roleName: "码匠",
    sessionId: "s1",
    events: [
      { id: 1, ts: 1, turn: 1, type: "user", text: "Implement Worktree isolation" },
      { id: 2, ts: 2, turn: 1, type: "todo", items: [{ id: "1", text: "Add tests", status: "in_progress" }] },
      { id: 3, ts: 3, turn: 1, type: "assistant", text: "Added src/worktrees.ts" },
    ],
    fromRuntime: "claude-code:ag-main",
    toRuntime: "codex:codex-alt",
    toModel: "gpt-5-codex",
    diffStat: "M src/worktrees.ts (+120/-4)",
    reviewComments: comments,
  });
  assert.match(brief.brief, /Implement Worktree isolation/);
  assert.match(brief.brief, /claude-code:ag-main.*codex:codex-alt/);
  assert.match(brief.brief, /Avoid global mutable state/);

  const gh = parseForgeRemoteUrl("git@github.com:pingdotgg/t3code.git");
  assert.equal(gh.platform, "github");
  assert.equal(gh.owner, "pingdotgg");
  assert.equal(gh.repo, "t3code");

  const spec = issueToThreadSpec({
    id: "1",
    source: "linear",
    identifier: "ENG-104",
    title: "Fix diff parser",
    body: "Handle empty lines",
    url: "https://linear.app/issue/ENG-104",
    labels: ["bug"],
    state: "Todo",
    suggestedBranch: "linear/eng-104",
  });
  assert.equal(spec.branch, "linear/eng-104");
  assert.match(spec.prompt, /ENG-104/);
});

test("parallel sessions edit the same path independently and compare staged and unstaged changes against HEAD", async (t) => {
  if (!hasGit()) return t.skip("git unavailable");
  const root = mkdtempSync(join(tmpdir(), "crane-parallel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init");
  const path = "common file.txt";
  writeFileSync(join(repo, path), "base\n");
  git("add", ".");
  git("-c", "user.email=test@crane.local", "-c", "user.name=Test", "commit", "-m", "base");
  writeFileSync(join(repo, path), "private draft\n");
  const manager = new WorktreeManager(join(root, "home"));
  const bindings = await Promise.all(["alpha", "beta"].map((role) =>
    manager.createWorktree({ threadKey: role + "/s", projectId: "project", repoPath: repo })));
  assert.notEqual(bindings[0].branch, bindings[1].branch);
  for (const [i, { worktreePath }] of bindings.entries()) {
    assert.equal(readFileSync(join(worktreePath, path), "utf8").trim(), "base");
    writeFileSync(join(worktreePath, path), "role" + i + "\n");
    if (i === 0) await manager.stage(worktreePath, path);
  }
  for (const [i, { worktreePath }] of bindings.entries()) {
    assert.deepEqual((await manager.status(worktreePath)).entries.map((entry) => entry.path), [path]);
    const { rawDiff } = await manager.diff(worktreePath, { path, base: "HEAD" });
    assert.ok(rawDiff.includes("+role" + i));
    assert.ok(!rawDiff.includes("+role" + (1 - i)));
  }
  assert.equal(readFileSync(join(repo, path), "utf8"), "private draft\n");
});
