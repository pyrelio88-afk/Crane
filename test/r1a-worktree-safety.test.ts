// R1-A · B01 (discard never falls back to rm -rf) and B16 (restore aborts when the undo snapshot fails).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager, validateDiscardPath } from "../src/worktrees.ts";

function hasGit(): boolean {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}

function makeRepo(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "crane-r1a-wt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
  g("init", "-q"); g("config", "user.email", "a@b"); g("config", "user.name", "a"); g("config", "commit.gpgsign", "false");
  g("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "src", "a.txt"), "committed\n");
  writeFileSync(join(repo, "README"), "r\n");
  g("add", "-A"); g("commit", "-qm", "init");
  return { root, repo, home: join(root, "home"), g };
}

test("B01 discard path validation rejects root, empty, absolute and parent paths", () => {
  for (const p of [".", "", "  ", "./", "C:\\x", "c:/x", "/etc/passwd", "\\\\server\\share", "../x", "src/../../x", ".git/config", ":(glob)*"]) {
    assert.throws(() => validateDiscardPath(p), (e: any) => e.status === 400, `expected 400 for ${JSON.stringify(p)}`);
  }
  assert.equal(validateDiscardPath("./src//a.txt"), "src/a.txt");
});

test("B01 discard: index.lock makes git fail -> 409, src left intact (no rm fallback)", async (t) => {
  if (!hasGit()) return t.skip("git missing");
  const { repo, home } = makeRepo(t);
  writeFileSync(join(repo, "src", "a.txt"), "edited\n");
  writeFileSync(join(repo, ".git", "index.lock"), "");
  const wm = new WorktreeManager(home);
  await assert.rejects(wm.discard(repo, { path: "src" }), (e: any) => e.status === 409);
  assert.ok(existsSync(join(repo, "src", "a.txt")));
  assert.equal(readFileSync(join(repo, "src", "a.txt"), "utf8"), "edited\n");
  assert.ok(existsSync(join(repo, ".git")));
  for (const p of [".", ""]) {
    await assert.rejects(wm.discard(repo, { path: p }), (e: any) => e.status === 400);
  }
  assert.ok(existsSync(join(repo, ".git")) && existsSync(join(repo, "README")));
});

test("B01 discard: '.' / '' / 'C:\\x' / '../x' are 400 through the HTTP route too", async (t) => {
  if (!hasGit()) return t.skip("git missing");
  const { repo } = makeRepo(t);
  const { startServer } = await import("../src/server.ts");
  const { Crane } = await import("../src/engine.ts");
  const { tempHome } = await import("./helpers.ts");
  const crane = new Crane(tempHome([]));
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false, channels: false });
  t.after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const { token } = devices.create("t");
  for (const p of [".", "", "C:\\x", "../x"]) {
    const r = await fetch(`http://127.0.0.1:${port}/api/worktrees/x/discard`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ cwd: repo, path: p }),
    });
    assert.equal(r.status, 400, `path ${JSON.stringify(p)}`);
  }
  assert.deepEqual(readdirSync(repo).sort(), [".git", "README", "src"]);
});

test("B01 discard: untracked file removes only that file; tracked edit is reverted", async (t) => {
  if (!hasGit()) return t.skip("git missing");
  const { repo, home } = makeRepo(t);
  writeFileSync(join(repo, "src", "new.txt"), "untracked\n");
  writeFileSync(join(repo, "src", "keep.txt"), "untracked too\n");
  writeFileSync(join(repo, "src", "a.txt"), "edited\n");
  const wm = new WorktreeManager(home);
  await wm.discard(repo, { path: "src/new.txt" });
  assert.ok(!existsSync(join(repo, "src", "new.txt")));
  assert.ok(existsSync(join(repo, "src", "keep.txt")));
  assert.equal(readFileSync(join(repo, "src", "a.txt"), "utf8"), "edited\n");
  await wm.discard(repo, { path: "src/a.txt" });
  assert.equal(readFileSync(join(repo, "src", "a.txt"), "utf8"), "committed\n");
  assert.ok(existsSync(join(repo, "src", "keep.txt")));
  // A glob-looking path is literal: it matches nothing and deletes nothing.
  await wm.discard(repo, { path: "src/*" });
  assert.ok(existsSync(join(repo, "src", "keep.txt")));
  // A wholly untracked directory is cleaned by git, nothing else.
  mkdirSync(join(repo, "scratch"));
  writeFileSync(join(repo, "scratch", "x.txt"), "x");
  await wm.discard(repo, { path: "scratch" });
  assert.ok(!existsSync(join(repo, "scratch")));
  assert.ok(existsSync(join(repo, "README")) && existsSync(join(repo, "src", "a.txt")));
});

test("B16 restore aborts with 409 and leaves the worktree untouched when the undo snapshot fails", async (t) => {
  if (!hasGit()) return t.skip("git missing");
  const { repo, home } = makeRepo(t);
  class FailingSnapshot extends WorktreeManager {
    protected override captureCheckpointForRestore(): Promise<null> {
      return Promise.reject(new Error("disk full"));
    }
  }
  const wm = new FailingSnapshot(home);
  const cp = await wm.captureTurnCheckpoint("coder/t1", repo, { label: "base" });
  assert.ok(cp);
  writeFileSync(join(repo, "src", "fresh.txt"), "new work\n");
  writeFileSync(join(repo, "src", "a.txt"), "changed\n");
  await assert.rejects(wm.restoreCheckpoint("coder/t1", cp!.id, repo), (e: any) => e.status === 409 && /nothing was changed/.test(e.message));
  assert.equal(readFileSync(join(repo, "src", "fresh.txt"), "utf8"), "new work\n");
  assert.equal(readFileSync(join(repo, "src", "a.txt"), "utf8"), "changed\n");

  class NullSnapshot extends WorktreeManager {
    protected override captureCheckpointForRestore(): Promise<null> { return Promise.resolve(null); }
  }
  const wm2 = new NullSnapshot(home);
  await assert.rejects(wm2.restoreCheckpoint("coder/t1", cp!.id, repo), (e: any) => e.status === 409);
  assert.ok(existsSync(join(repo, "src", "fresh.txt")));
});
