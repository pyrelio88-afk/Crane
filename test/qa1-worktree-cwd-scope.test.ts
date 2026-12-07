// QA1 NT-SEC-08（out/repro/security/FINDINGS.md）：/api/worktrees/* 不得对客户端传来的任意绝对路径 cwd 做
// status/diff/stage/discard/commit/push/检查点；只接受已登记的工作区（角色工作区、已绑定 worktree、已登记项目的仓库）。
// 本机临时 git 仓库，合成数据。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

function makeRepo(root: string, name: string) {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
  g("init", "-q"); g("config", "user.email", "a@b"); g("config", "user.name", "a"); g("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "committed\n");
  g("add", "-A"); g("commit", "-qm", "init");
  writeFileSync(join(repo, "a.txt"), "edited secret line\n");
  return repo;
}

test("NT-SEC-08: worktrees API refuses a cwd outside registered workspaces; a registered project repo still works", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "crane-qa1-cwd-"));
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", recover: false, automations: false, channels: false } as any);
  t.after(async () => {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    await crane.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const outside = makeRepo(root, "outside");
  const registered = makeRepo(root, "registered");
  crane.projects.create({ primaryRepo: registered } as any);
  const { token } = devices.create("t");
  const h = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:${port}/api/worktrees/x`;

  for (const path of ["status", "diff"]) {
    const r = await fetch(`${base}/${path}?cwd=${encodeURIComponent(outside)}`, { headers: h });
    assert.equal(r.status, 403, `${path} on an unregistered repo`);
    const body = await r.text();
    assert.ok(!body.includes("secret line"), "no diff content leaks");
  }
  for (const [path, extra] of [["stage", {}], ["unstage", {}], ["discard", { path: "a.txt" }], ["commit", { message: "x" }], ["push", {}], ["checkpoints", {}]] as const) {
    const r = await fetch(`${base}/${path}`, { method: "POST", headers: h, body: JSON.stringify({ cwd: outside, ...extra }) });
    assert.equal(r.status, 403, `${path} on an unregistered repo`);
  }
  // path traversal from a registered root does not escape
  const trav = await fetch(`${base}/status?cwd=${encodeURIComponent(join(registered, "..", "outside"))}`, { headers: h });
  assert.equal(trav.status, 403);
  assert.equal(readFileSync(join(outside, "a.txt"), "utf8"), "edited secret line\n", "the outside repo was not touched");
  const log = execFileSync("git", ["log", "--oneline"], { cwd: outside, encoding: "utf8" });
  assert.equal(log.trim().split("\n").length, 1, "no commit landed in the outside repo");

  const ok = await fetch(`${base}/status?cwd=${encodeURIComponent(registered)}`, { headers: h });
  assert.equal(ok.status, 200, "a registered project's repo is still allowed");
});
