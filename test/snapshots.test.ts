import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { Snapshots, resetGitCache } from "../src/snapshots.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.SNAP_KEY = "sk-snap";
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: cwd } });

test("shadow repo: checkpoint, diff, restore — the workspace's own .git and ignored files are untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "crane-snap-"));
  const ws = join(root, "ws");
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(ws, "keep.md"), "keep\n");
  writeFileSync(join(ws, ".gitignore"), ".env\n");
  writeFileSync(join(ws, ".env"), "SECRET=1\n");
  git(ws, "init", "-q"); git(ws, "add", "-A"); git(ws, "commit", "-qm", "user commit");
  const userHead = git(ws, "rev-parse", "HEAD").trim();

  const snap = new Snapshots({ dir: join(root, "shadow"), workspace: ws });
  assert.equal(snap.enabled, true);
  const c1 = await snap.checkpoint({ label: "start", kind: "manual" });
  assert.equal(c1.reused, false);
  const again = await snap.checkpoint({ label: "no change", kind: "manual" });
  assert.equal(again.reused, true);
  assert.equal(again.id, c1.id, "unchanged tree reuses the checkpoint");
  const tracked = execFileSync("git", ["ls-tree", "-r", "--name-only", c1.id], { env: { PATH: process.env.PATH, GIT_DIR: snap.gitDir } , encoding: "utf8" }).split("\n").filter(Boolean);
  assert.deepEqual(tracked.sort(), [".gitignore", "keep.md", "src/a.ts"], "no .git/ and no ignored .env in the snapshot");

  // the agent changes things
  writeFileSync(join(ws, "src", "a.ts"), "export const a = 2;\n");
  writeFileSync(join(ws, "new.txt"), "new\n");
  rmSync(join(ws, "keep.md"));
  writeFileSync(join(ws, ".env"), "SECRET=2\n");
  const d = await snap.diff(c1.id);
  assert.deepEqual(d.files.map((f) => `${f.status} ${f.path}`).sort(), ["A new.txt", "D keep.md", "M src/a.ts"]);
  assert.match(d.patch, /-export const a = 1;\n\+export const a = 2;/);

  const r = await snap.restore(c1.id.slice(0, 8));
  assert.equal(r.restored.id, c1.id);
  assert.equal(readFileSync(join(ws, "src", "a.ts"), "utf8"), "export const a = 1;\n");
  assert.ok(existsSync(join(ws, "keep.md")), "deleted file is back");
  assert.ok(!existsSync(join(ws, "new.txt")), "file created after the checkpoint is removed");
  assert.equal(readFileSync(join(ws, ".env"), "utf8"), "SECRET=2\n", "ignored files are never touched");
  assert.equal(git(ws, "rev-parse", "HEAD").trim(), userHead, "user's repo HEAD unchanged");
  assert.equal(git(ws, "status", "--porcelain").trim(), "", "user's repo sees a clean tree again");

  // the rewind itself can be undone via the safety checkpoint
  await snap.restore(r.safety.id);
  assert.equal(readFileSync(join(ws, "src", "a.ts"), "utf8"), "export const a = 2;\n");
  assert.ok(existsSync(join(ws, "new.txt")));
  assert.deepEqual(snap.list().map((c) => c.kind), ["safety", "safety", "manual"]);
  assert.equal(snap.find("zz"), undefined);
});

test("turns checkpoint before running and before each mutating tool; rewind over HTTP; the model is told", async () => {
  const model = await fakeModel([
    { tools: [{ name: "read_file", args: { path: "doc.md" } }, { name: "write_file", args: { path: "doc.md", content: "agent version" } }] },
    { text: "edited" },
    { text: "noted the rewind" },
  ]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "SNAP_KEY" }],
    permissions: { write: "allow" },
  }]);
  const crane = new Crane({ home, rolesDir });
  const ws = crane.agent("r").role.workspace!;
  writeFileSync(join(ws, "doc.md"), "user version");
  await crane.send("r", "s", "edit doc");
  assert.equal(readFileSync(join(ws, "doc.md"), "utf8"), "agent version");
  const cps = crane.session("r", "s").all().filter((e: any) => e.type === "checkpoint") as any[];
  assert.deepEqual(cps.map((c) => `${c.kind}:${c.tool ?? ""}:${c.reused}`), ["turn::false", "tool:write_file:true"], "read_file takes none; write_file reuses the unchanged turn checkpoint");
  assert.match(cps[1].label, /before write_file doc\.md/);

  const { server, port, devices } = await startServer(crane, { port: 0, recover: false });
  const { token } = devices.create("phone");
  const H = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/api/roles/r/checkpoints`;
  const list = await (await fetch(`${base}?session=s`, { headers: H })).json();
  assert.equal(list.enabled, true);
  assert.equal(list.checkpoints.length, 1);
  const diff = await (await fetch(`${base}/${cps[1].checkpointId}/diff`, { headers: H })).json();
  assert.deepEqual(diff.files.map((f: any) => f.path), ["doc.md"]);
  assert.match(diff.patch, /-user version[\s\S]*\+agent version/);
  const rr = await (await fetch(`${base}/${cps[1].checkpointId.slice(0, 10)}/restore`, { method: "POST", headers: H, body: JSON.stringify({ session: "s" }) })).json();
  assert.deepEqual(rr.files, ["doc.md"]);
  assert.equal(readFileSync(join(ws, "doc.md"), "utf8"), "user version");
  assert.equal((await fetch(`${base}/deadbeef0/restore`, { method: "POST", headers: H, body: "{}" })).status, 404);

  await crane.send("r", "s", "what now?");
  assert.match(model.requests.at(-1).body.messages[0].content, /workspace rewound[\s\S]*doc\.md/);
  server.close(); await model.close();
});

test("rewind is refused while the role is running a turn", async () => {
  const model = await fakeModel([{ tools: [{ name: "bash", args: { command: "echo x" } }] }, { text: "ok" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "SNAP_KEY" }],
    permissions: { exec: "ask" },
  }]);
  const crane = new Crane({ home, rolesDir });
  const p = crane.send("r", "s", "go");
  const t = Date.now();
  while (!crane.pendingApprovals().length) { if (Date.now() - t > 3000) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); }
  const id = crane.agent("r").snapshots.list()[0].id;
  await assert.rejects(crane.restoreCheckpoint("r", id), /running a turn/);
  crane.cancel("r", "s");
  await p;
  await model.close();
});

test("without git (or snapshots off) turns still run; the reason is reported", async () => {
  const model = await fakeModel([{ tools: [{ name: "write_file", args: { path: "f.txt", content: "x" } }] }, { text: "fine" }]);
  const prev = process.env.CRANE_GIT;
  process.env.CRANE_GIT = "/no/such/git";
  resetGitCache();
  try {
    const { home, rolesDir } = tempHome([{
      id: "r", name: "R", persona: "p", runtime: "agent",
      accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "SNAP_KEY" }],
      permissions: { write: "allow" },
    }]);
    const crane = new Crane({ home, rolesDir });
    assert.equal(await crane.send("r", "s", "go"), "fine");
    assert.deepEqual(crane.agent("r").info().snapshots, { enabled: false, reason: "git is not installed" });
    assert.ok(!crane.session("r", "s").all().some((e) => e.type === "checkpoint"));
    await assert.rejects(crane.restoreCheckpoint("r", "abcdef1"), /snapshots are off/);
  } finally {
    if (prev === undefined) delete process.env.CRANE_GIT; else process.env.CRANE_GIT = prev;
    resetGitCache();
    await model.close();
  }
});
