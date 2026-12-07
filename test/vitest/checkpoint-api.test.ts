// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../../src/engine.ts";
import { startServer } from "../../src/server.ts";
import { fakeModel, tempHome } from "../helpers.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});

function makeDirectory() {
  const root = mkdtempSync(join(tmpdir(), "crane-checkpoint-api-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

async function withCrane() {
  const model = await fakeModel([
    { tools: [{ name: "write_file", args: { path: "note.txt", content: "model edit\n" } }] },
    { text: "edited" },
  ]);
  cleanup.push(() => model.close());
  vi.stubEnv("CRANE_CHECKPOINT_TEST_CREDENTIAL", randomUUID());
  const { home, rolesDir } = tempHome([{
    id: "coder", name: "Coder", persona: "test", runtime: "agent",
    accounts: [{ id: "fixture", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "CRANE_CHECKPOINT_TEST_CREDENTIAL" }],
    permissions: { write: "allow" },
  }]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false, channels: false });
  cleanup.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const { token } = devices.create("fixture");
  const request = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { crane, request };
}

function initRepo(repo: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "test@example.test");
  git("config", "user.name", "Crane test");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-qm", "fixture");
}

it.each(["git-local", "shadow"] as const)("previews and reverses the previous turn in %s", async (mode) => {
  const { crane, request } = await withCrane();
  const workspace = mode === "git-local" ? makeDirectory() : crane.agent("coder").role.workspace!;
  const file = join(workspace, "note.txt");
  writeFileSync(file, "before turn\n");
  crane.createSession("coder", "s");
  const thread = "/worktrees/coder%2Fs";
  if (mode === "git-local") {
    initRepo(workspace);
    await crane.worktrees.bindLocal({ threadKey: "coder/s", projectId: "p", repoPath: workspace });
  } else {
    const state = await request(`${thread}/status`);
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ git: false });
    // An unchanged start of turn may reuse a checkpoint from a different session.
    await crane.agent("coder").snapshots.checkpoint({ kind: "manual", label: "same tree", sessionId: "other" });
  }
  const before = await (await request(`${thread}/checkpoints`)).json();
  expect(before.previousTurn).toBeUndefined();
  await crane.send("coder", "s", "edit", { injectPersona: false });
  expect(readFileSync(file, "utf8")).toBe("model edit\n");

  const list = await (await request(`${thread}/checkpoints`)).json();
  expect(list.previousTurn).toMatchObject({ kind: mode === "git-local" ? "git-tree" : "snapshot" });
  const id = list.previousTurn.id;
  const previewPath = `${thread}/checkpoints/${encodeURIComponent(id)}/diff`;
  const restorePath = `${thread}/checkpoints/restore`;
  const preview = await (await request(previewPath)).json();
  expect(preview.patch).toContain("+before turn");
  writeFileSync(file, "made after preview\n");
  expect((await request(restorePath, { checkpointId: id, expectedTree: preview.currentTreeSha })).status).toBe(409);
  expect(readFileSync(file, "utf8")).toBe("made after preview\n");

  const verified = await (await request(previewPath)).json();
  const restored = await request(restorePath, { checkpointId: id, expectedTree: verified.currentTreeSha });
  expect(restored.status).toBe(200);
  const result = await restored.json();
  expect(readFileSync(file, "utf8")).toBe("before turn\n");
  expect(crane.session("coder", "s").latest("rewind")?.files).toEqual(["note.txt"]);
  expect((await request(restorePath, { checkpointId: result.undoCheckpoint.id, expectedTree: result.restoredTreeSha })).status).toBe(200);
  expect(readFileSync(file, "utf8")).toBe("made after preview\n");
}, 30_000);

it("does not preview or restore the role's shadow checkpoints for a project in a different directory", async () => {
  const { crane, request } = await withCrane();
  const roleWorkspace = crane.agent("coder").role.workspace!;
  writeFileSync(join(roleWorkspace, "note.txt"), "first\n");
  const cp = await crane.agent("coder").snapshots.checkpoint({ kind: "manual", label: "other directory", sessionId: "s" });
  writeFileSync(join(roleWorkspace, "note.txt"), "keep edit\n");
  const repoPath = makeDirectory();
  mkdirSync(join(repoPath, "subdirectory"));
  await crane.worktrees.bindLocal({ threadKey: "coder/s", projectId: "p", repoPath });
  const path = "/worktrees/coder%2Fs/checkpoints";
  expect((await request(path, { label: "manual" })).status).toBe(400);
  expect((await request(`${path}/snap%3A${cp.id}/diff`)).status).toBe(404);
  expect((await request(`${path}/restore`, { checkpointId: `snap:${cp.id}` })).status).toBe(404);
  expect(readFileSync(join(roleWorkspace, "note.txt"), "utf8")).toBe("keep edit\n");
}, 30_000);

it("rejects a malformed issue and leaves no session after a worktree creation failure", async () => {
  const { crane, request } = await withCrane();
  const repoPath = makeDirectory();
  writeFileSync(join(repoPath, "note.txt"), "fixture\n");
  initRepo(repoPath);
  expect((await request("/issues/to-thread", { issue: {} })).status).toBe(400);
  const response = await request("/issues/to-thread", {
    issue: { source: "github", identifier: "#1", title: "Fixture", url: "https://example.test", body: "", labels: [], suggestedBranch: "bad..branch" },
    repoPath,
  });
  expect(response.status).toBe(400);
  expect(crane.sessions("coder")).toEqual([]);
}, 30_000);

it("keeps turns out of a shared working directory during restore and preserves the undo result after a log error", async () => {
  const { crane } = await withCrane();
  const repoPath = makeDirectory();
  const file = join(repoPath, "note.txt");
  writeFileSync(file, "original");
  initRepo(repoPath);
  const first = crane.createSession("coder", "first");
  const second = crane.createSession("coder", "second");
  for (const { id } of [first, second]) {
    await crane.worktrees.bindLocal({ threadKey: `coder/${id}`, projectId: "p", repoPath });
  }
  const key = `coder/${first.id}`;
  const point = await crane.worktrees.captureTurnCheckpoint(key, repoPath);
  writeFileSync(file, "after");
  const session = crane.session("coder", first.id);
  const append = vi.spyOn(session, "append").mockImplementationOnce(() => { throw new Error("disk error"); });
  const restore = crane.restoreWorktreeCheckpoint(key, point!.id, repoPath);
  expect(() => crane.startTurn("coder", second.id, { text: "run while restoring" })).toThrow(/restore/);
  const result = await restore;
  expect(result.warning).toContain("仍可撤销");
  expect(readFileSync(file, "utf8")).toBe("original");
  expect(crane.session("coder", second.id).latest("user")).toBeUndefined();
  append.mockRestore();
  await crane.restoreWorktreeCheckpoint(key, result.undoCheckpoint.id, repoPath, result.restoredTreeSha);
  expect(readFileSync(file, "utf8")).toBe("after");
}, 30_000);
