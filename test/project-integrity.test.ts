// Authenticated loopback only. Every repository, role and Bot is synthetic. Gates use explicit handshakes, not sleeps.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { trashPreview } from "../src/project-trash.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "fixture", runtime: "chat", tools: [], snapshots: { enabled: false },
  accounts: [{ id: "synthetic", provider: "openai", model: "local", apiKey: "local-test-key" }] });
const issue = { source: "github", identifier: "#1", title: "Fixture", url: "https://example.test", body: "", labels: [], suggestedBranch: "topic/one" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const contents = "/projects/p/contents", code = "/roles/coder/sessions";
const quote = (revision: string) => '"' + revision + '"';

async function serve(dirs: ReturnType<typeof tempHome>) {
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const url = "http://127.0.0.1:" + port + "/api";
  const [a, b] = ["a", "b"].map((label) => {
    const token = devices.create(label).token;
    return (path: string, method = "GET", body?: unknown, match?: string) => fetch(url + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(match !== undefined ? { "If-Match": match } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  });
  return { crane, a, b, url, close: async () => {
    await crane.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } };
}

async function fixture(t: TestContext, id = "p") {
  const dirs = tempHome([role("coder"), role("editor")]);
  const repo = join(dirs.home, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "note"), "original\n");
  writeFileSync(join(repo, ".gitignore"), "*.local\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Synthetic", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
  let server = await serve(dirs);
  t.after(async () => { await server.close(); rmSync(dirs.home, { recursive: true, force: true }); });
  assert.equal((await server.a("/projects", "POST", { id, primaryRepo: repo })).status, 201);
  const restart = async () => { await server.close(); server = await serve(dirs); return server; };
  return { ...dirs, ...server, repo, restart };
}

for (const kind of ["local", "worktree", "raw", "issue"]) {
  test("project mutation: " + kind + " reserves the project before Git; DELETE cannot overtake it or block another project", async (t) => {
    const { crane, repo, a, b } = await fixture(t);
    const preview = await (await b(contents)).json();
    assert.match(preview.revision, /^[a-f0-9]{64}$/);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const probe = crane.worktrees.isGitRepo.bind(crane.worktrees);
    t.mock.method(crane.worktrees, "isGitRepo", async (dir: string) => {
      const result = await probe(dir);
      entered.resolve(); await release.promise;
      return result;
    }, { times: 1 });
    const create = kind === "issue" ? a("/issues/to-thread", "POST", { projectId: "p", repoPath: repo, issue })
      : kind === "raw" ? a("/worktrees/create", "POST", { threadKey: "coder/" + crane.createSession("coder").id, projectId: "p", repoPath: repo, mode: "local" })
      : a(code, "POST", { projectId: "p", worktree: kind === "worktree" });
    try {
      await Promise.race([entered.promise, create.then((r) => assert.fail("unexpected early response " + r.status))]);
      for (const match of [undefined, quote(preview.revision)]) {
        const conflict = await b("/projects/p", "DELETE", undefined, match);
        assert.equal(conflict.status, 409);
        assert.equal((await conflict.json()).code, "project_mutation_in_progress");
      }
      assert.equal((await b("/projects/p", "PATCH", { name: "changed" })).status, 409);
      assert.equal(existsSync(crane.projects.trashPath("p")), false);
      assert.deepEqual(await (await b(contents)).json(), preview);
      assert.equal((await b("/projects", "POST", { id: "other", primaryRepo: repo })).status, 201);
      assert.equal((await b(code, "POST", { projectId: "other" })).status, 200);
      assert.equal((await b("/projects/other", "DELETE")).status, 200);
    } finally { release.resolve(); }
    assert.equal((await create).status, ["raw", "issue"].includes(kind) ? 201 : 200);
    const current = await (await b(contents)).json();
    assert.equal(current.count, 1);
    assert.notEqual(current.revision, preview.revision);
    const stale = await b("/projects/p", "DELETE", undefined, quote(preview.revision));
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "project_contents_changed");
    assert.deepEqual(await (await b(contents)).json(), current);
    const binding = crane.worktrees.getBinding("coder/" + current.sessions[0].id)!;
    assert.equal(binding.projectId, "p");
    assert.equal((await b("/projects/p", "DELETE", undefined, quote(current.revision))).status, 200);
    assert.ok(existsSync(binding.worktreePath));
    const back = await (await b("/projects/p/restore", "POST")).json();
    assert.deepEqual(back.restored, { rooms: 0, sessions: 1, botSessions: 0 });
    assert.deepEqual((await (await b(contents)).json()).sessions, current.sessions);
  });
}

test("parallel creates queue per project and a failed predecessor releases successors", async (t) => {
  const { crane, a } = await fixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const first = crane.projects.withBindingChange("p", async () => {
    entered.resolve(); await release.promise; throw new Error("fixture failure");
  });
  await entered.promise;
  let started = false;
  const next = crane.projects.withBindingChange("p", async () => { started = true; });
  try {
    assert.equal((await a("/projects/p", "DELETE")).status, 409);
    assert.equal(started, false);
  } finally { release.resolve(); }
  await assert.rejects(first, /fixture failure/);
  await next;
  assert.equal(started, true);
  assert.equal((await a("/projects/p", "DELETE")).status, 200);
});

test("a rename invalidates the old preview and returns the new name with the fresh revision", async (t) => {
  const { a, b } = await fixture(t);
  assert.equal((await a("/projects/p", "PATCH", { name: "轨道校对" })).status, 200);
  const before = await (await a(contents)).json();
  assert.equal(before.projectName, "轨道校对");
  assert.equal((await b("/projects/p", "PATCH", { name: "年度预算" })).status, 200);
  assert.equal((await a("/projects/p", "DELETE", undefined, quote(before.revision))).status, 409);
  const fresh = await (await a(contents)).json();
  assert.equal(fresh.projectName, "年度预算");
  assert.equal(fresh.projectId, before.projectId);
  assert.notEqual(fresh.revision, before.revision);
  assert.equal((await a("/projects/p", "DELETE", undefined, quote(fresh.revision))).status, 200);
});

test("same-count room replacement or member replacement invalidates preview; malformed headers never skip the check", async (t) => {
  const { crane, a, b, url } = await fixture(t);
  const first = crane.rooms.create(["coder", "editor"], "Same", { projectId: "p" });
  const second = crane.rooms.create(["coder", "editor"], "Same");
  const old = await (await a(contents)).json();
  assert.equal((await fetch(url + "/projects/p", { method: "DELETE", headers: { "If-Match": quote(old.revision) } })).status, 401);
  assert.equal((await b("/rooms/" + first.id, "PATCH", { projectId: null })).status, 200);
  assert.equal((await b("/rooms/" + second.id, "PATCH", { projectId: "p" })).status, 200);
  const current = await (await a(contents)).json();
  assert.equal(current.count, old.count);
  assert.notEqual(current.revision, old.revision);
  for (const match of [quote(old.revision), current.revision, "*", 'W/' + quote(current.revision), "", quote(current.revision) + ', "other"']) {
    const res = await a("/projects/p", "DELETE", undefined, match);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "project_contents_changed");
    assert.equal(existsSync(crane.projects.trashPath("p")), false);
    assert.deepEqual(await (await a(contents)).json(), current);
  }
  crane.rooms.update(second.id, { members: ["coder"] });
  const solo = await (await a(contents)).json();
  crane.rooms.update(second.id, { members: ["editor"] });
  assert.equal((await a("/projects/p", "DELETE", undefined, quote(solo.revision))).status, 409);
  assert.equal((await a("/projects/p", "DELETE")).status, 200, "legacy request without an If-Match still works");
});

test("direct binding distinguishes a missing repo from a deleted project without changing session creation", async (t) => {
  const { a, repo, restart } = await fixture(t);
  const route = "/worktrees/create", input = { threadKey: "coder/bind", mode: "local" };
  for (const projectId of [undefined, "never-seen"]) {
    const res = await a(route, "POST", { ...input, projectId });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "repoPath or valid projectId required" });
  }
  for (const endpoint of [code, "/issues/to-thread"]) {
    const res = await a(endpoint, "POST", { projectId: "never-seen", issue });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "project not found" });
  }
  assert.equal((await a("/projects/p", "DELETE")).status, 200);
  const { crane, b } = await restart();
  for (const repoPath of [undefined, repo]) {
    const res = await b(route, "POST", { ...input, projectId: "p", repoPath });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "project not found" });
  }
  assert.deepEqual(crane.sessions("coder"), []);
  assert.deepEqual(crane.worktrees.listBindings(), []);
  const bound = await b(route, "POST", { ...input, projectId: "never-seen", repoPath: repo });
  assert.equal(bound.status, 201);
  assert.equal((await bound.json()).projectId, "never-seen");
  assert.deepEqual(crane.projects.list(), []);
});

test("explicit deletion survives restart; repo-only native requests and new ad-hoc labels still work", async (t) => {
  const { a, repo, restart } = await fixture(t, "default");
  assert.equal((await a("/projects/default", "DELETE")).status, 200);
  const { crane, b } = await restart();
  const bot = crane.bots.create({ name: "Synthetic", transport: "native" });
  const derived = crane.bots.createSession(bot.id, { title: "Keep" });
  const path = "/bots/" + bot.id + "/sessions/" + derived.id;
  assert.equal((await b(path, "PATCH", { projectId: "default", pinned: true, title: "Wrong" })).status, 404);
  assert.deepEqual(crane.bots.getSession(bot.id, derived.id), derived);
  assert.equal((await b(path, "PATCH", { projectId: null, pinned: true })).status, 200);
  for (const endpoint of [code, "/worktrees/create", "/issues/to-thread"]) {
    const res = await b(endpoint, "POST", { issue, projectId: "default", repoPath: repo, mode: "local" });
    assert.equal(res.status, 404);
  }
  assert.deepEqual(crane.sessions("coder"), []);
  assert.deepEqual(crane.worktrees.listBindings(), []);
  for (const projectId of [undefined, "ad-hoc"]) {
    const bound = await b("/worktrees/create", "POST", { projectId, mode: "local", repoPath: repo });
    assert.equal(bound.status, 201);
    assert.equal((await bound.json()).projectId, projectId ?? "default");
  }
  assert.equal((await b("/issues/to-thread", "POST", { issue, repoPath: repo })).status, 201);
});

test("new session log failure rolls back its local or Git binding; never delete an existing branch", async (t) => {
  const { crane, repo, a } = await fixture(t);
  git(repo, "branch", issue.suggestedBranch);
  const before = git(repo, "show-ref", "--heads");
  const create = crane.createSession.bind(crane);
  t.mock.method(crane, "createSession", (...args: Parameters<typeof create>) => { create(...args); throw new Error("log failure"); }, { times: 3 });
  for (const req of [() => a(code, "POST", { projectId: "p" }), () => a(code, "POST", { projectId: "p", worktree: true }),
    () => a("/issues/to-thread", "POST", { projectId: "p", issue })]) {
    assert.equal((await req()).status, 500);
    assert.deepEqual(crane.worktrees.listBindings(), []);
    assert.deepEqual(crane.sessions("coder"), []);
    assert.equal(git(repo, "show-ref", "--heads"), before);
    assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  }
  assert.equal((await a(code, "POST", { projectId: "p" })).status, 200);
});

test("failed binding save compensates a newly published session", async (t) => {
  const { crane, home, a, repo } = await fixture(t);
  mkdirSync(join(home, "worktrees.json")); // deterministic failed atomic rename, in this throwaway home only
  const before = git(repo, "show-ref", "--heads");
  assert.equal((await a(code, "POST", { projectId: "p", worktree: true })).status, 500);
  assert.deepEqual(crane.worktrees.listBindings(), []);
  assert.deepEqual(crane.sessions("coder"), []);
  assert.equal(git(repo, "show-ref", "--heads"), before);
  assert.deepEqual(readdirSync(join(home, "state", "pending-worktrees")), []);
});

test("an ignored file written before a failed publish survives, with the pending worktree recorded", async (t) => {
  const { crane, home, a } = await fixture(t);
  const folder = join(home, "state", "pending-worktrees");
  const pending = () => JSON.parse(readFileSync(join(folder, readdirSync(folder)[0]), "utf8")).binding;
  t.mock.method(crane, "createSession", () => {
    writeFileSync(join(pending().worktreePath, "latest.local"), "newest user bytes");
    throw new Error("log failure");
  });
  const result = await a(code, "POST", { projectId: "p", worktree: true });
  assert.equal(result.status, 500);
  assert.equal((await result.json()).code, "worktree_recovery_required");
  assert.equal(readFileSync(join(pending().worktreePath, "latest.local"), "utf8"), "newest user bytes");
  assert.equal(pending().projectId, "p");
  assert.deepEqual(crane.worktrees.listBindings(), []);
  assert.deepEqual(crane.sessions("coder"), []);
});

test("a valid revision does not bypass pending approval or active derived Bot guards", async (t) => {
  const { a, b, crane } = await fixture(t);
  const bot = crane.bots.create({ name: "Fixture", transport: "native" });
  const s = crane.bots.createSession(bot.id, { title: "Sub" });
  crane.bots.updateSession(bot.id, s.id, { projectId: "p" });
  const { id } = await (await a(code, "POST", { projectId: "p" })).json();
  const preview = await (await a(contents)).json();
  const check = async () => {
    const reply = await b("/projects/p", "DELETE", undefined, quote(preview.revision));
    assert.equal(reply.status, 409);
    assert.match((await reply.json()).error, /运行|审批/);
    assert.deepEqual(await (await a(contents)).json(), preview);
    assert.equal(existsSync(crane.projects.trashPath("p")), false);
  };
  crane.approvals.set("pending", { requestId: "pending", sessionId: id, roleId: "coder", created: 1, reason: "test", resolve() {},
    risk: "write", resources: [], suggested: [], call: { id: "fixture", name: "synthetic", args: {} } });
  try { await check(); } finally { crane.approvals.delete("pending"); }
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.mock.method(crane, "runStandaloneBotTurn", async () => { entered.resolve(); await release.promise; return "local"; });
  const chat = a("/bots/" + bot.id + "/chat", "POST", { text: "synthetic", sessionId: s.id });
  try { await entered.promise; await check(); } finally { release.resolve(); }
  assert.match(await (await chat).text(), /done/);
  assert.equal((await b("/projects/p", "DELETE", undefined, quote(preview.revision))).status, 200);
});

test("project restore cannot take a newer room deletion, even a byte-equivalent re-delete under the original ID", async (t) => {
  const { a, b, crane, home, repo, restart } = await fixture(t);
  crane.projects.create({ id: "q", primaryRepo: repo });
  const changed = crane.rooms.create(["coder", "editor"], "Original", { projectId: "p" });
  const same = crane.rooms.create(["coder", "editor"], "Unchanged", { projectId: "p" });
  const rooms = [changed, same];
  assert.equal((await a("/projects/p", "DELETE")).status, 200);
  for (const room of rooms) {
    const path = "/rooms/" + room.id;
    assert.equal((await b(path + "/restore", "POST")).status, 200);
    if (room === changed) assert.equal((await b(path, "PATCH", { projectId: "q", pinned: true, title: "Newer" })).status, 200);
    assert.equal((await b(path, "DELETE")).status, 200);
  }
  const bytes = () => rooms.map((r) => readFileSync(join(home, "rooms-trash", r.id + ".json")));
  const newer = bytes(), next = await restart();
  const back = await (await next.a("/projects/p/restore", "POST")).json();
  assert.equal(back.restored.rooms, 0);
  assert.deepEqual(back.missing.sort(), ["Original", "Unchanged"]);
  assert.deepEqual(bytes(), newer);
  assert.equal((await next.a("/projects/p/restore", "POST")).status, 404);
  const restored = await (await next.b("/rooms/" + changed.id + "/restore", "POST")).json();
  assert.equal(restored.title, "Newer");
  assert.equal(restored.projectId, "q");
  assert.equal(restored.pinned, true);
});

test("restoring a project never silently unfiles an explicitly detached Code session", async (t) => {
  const { crane, a, b, home } = await fixture(t);
  const { id } = await (await a(code, "POST", { projectId: "p" })).json();
  assert.equal((await a("/projects/p", "DELETE")).status, 200);
  assert.equal((await b("/worktrees/coder%2F" + id, "DELETE")).status, 200);
  const back = await (await a("/projects/p/restore", "POST")).json();
  assert.equal(back.restored.sessions, 0);
  assert.equal(back.missing.length, 1);
  assert.deepEqual(crane.sessions("coder"), []);
  assert.ok(crane.agent("coder").memory.wasTrashed(id));
  assert.equal(readdirSync(join(home, "state", "project-restore-missing")).length, 1);
});

for (const hasBot of [false, true]) {
  test("review follows batch provenance, not membership: " + (hasBot ? "only Bot" : "empty"), async t => {
    const { crane, a, restart } = await fixture(t);
    const project = crane.projects.get("p")!;
    const bot = crane.bots.create({ name: "Synthetic", transport: "native" });
    const records = hasBot ? [crane.bots.updateSession(bot.id, crane.bots.createSession(bot.id).id, { projectId: "p" })] : [];
    // A projection only: do not create or modify an old archive on disk.
    const old = { version: 1 as const, at: Date.now(), project, rooms: [], code: [], bot: records };
    assert.equal(trashPreview(crane, old).state, "conflict");
    const deleted = await (await a("/projects/p", "DELETE")).json();
    assert.deepEqual(deleted.deleted, { rooms: 0, sessions: 0, botSessions: records.length });
    const next = await restart();
    const [row] = (await (await next.a("/project-trash")).json()).projects;
    assert.equal(row.state, "deleted");
    assert.equal(row.revision, deleted.trashRevision);
    const prior = trashPreview(next.crane, old);
    assert.equal(prior.state, "legacy");
    assert.notEqual(prior.revision, row.revision);
    assert.equal((await next.a("/projects/p/restore", "POST", undefined, quote(prior.revision))).status, 409);
    assert.equal(next.crane.projects.get("p"), undefined);
    // This actual receipt has a generation: the original unqualified request is still supported.
    const result = await next.b("/projects/p/restore", "POST");
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).restored, deleted.deleted);
    assert.equal((await next.a("/projects/p/restore", "POST")).status, 404);
  });
}

test("v1 manifest: preserve unprovable room and Code generations, restore matching Bot record, retain a manual index", async (t) => {
  const { crane, a, home, restart } = await fixture(t);
  const project = crane.projects.get("p")!;
  const room = crane.rooms.create(["coder", "editor"], "Room", { projectId: "p" });
  const { id } = await (await a(code, "POST", { projectId: "p" })).json();
  const bot = crane.bots.create({ name: "Synthetic", transport: "native" });
  const original = crane.bots.createSession(bot.id, { title: "Bot" });
  const rec = crane.bots.updateSession(bot.id, original.id, { projectId: "p" });
  // Original pre-v2 on-disk schema and unversioned trash filenames, not a v2 manifest with version changed.
  mkdirSync(join(home, "state", "projects-trash"), { recursive: true });
  mkdirSync(join(home, "bots-trash", "sessions"), { recursive: true });
  const manifest = { version: 1, at: Date.now(), project, rooms: [{ id: room.id, title: room.title }],
    code: [{ role: "coder", id, title: "Code" }], bot: [rec] };
  writeFileSync(crane.projects.trashPath("p"), JSON.stringify(manifest));
  crane.rooms.remove(room.id);
  crane.deleteSession("coder", id);
  writeFileSync(join(home, "bots-trash", "sessions", bot.id + "--" + rec.id + ".json"),
    JSON.stringify({ version: 1, record: rec, messages: [{ type: "user", text: "Original text" }] }));
  crane.bots.deleteSession(bot.id, rec.id);
  crane.projects.remove("p");
  crane.rooms.unfileProject("p");
  const before = readFileSync(join(home, "rooms-trash", room.id + ".json"));
  const next = await restart();
  const oldClient = await next.a("/projects/p/restore", "POST");
  assert.equal(oldClient.status, 409);
  assert.equal((await oldClient.json()).code, "project_restore_review_required");
  assert.equal(next.crane.projects.get("p"), undefined);
  assert.deepEqual(JSON.parse(readFileSync(next.crane.projects.trashPath("p"), "utf8")), JSON.parse(JSON.stringify(manifest)));
  assert.deepEqual(readFileSync(join(home, "rooms-trash", room.id + ".json")), before);
  const [receipt] = (await (await next.b("/project-trash")).json()).projects;
  assert.equal(receipt.state, "legacy");
  assert.deepEqual(receipt.items.map((i: { state: string }) => i.state), ["unverified", "unverified", "pending"]);
  const restored = await (await next.a("/projects/p/restore", "POST", {}, quote(receipt.revision))).json();
  assert.deepEqual(restored.restored, { rooms: 0, sessions: 0, botSessions: 1 });
  assert.deepEqual(restored.missing.sort(), ["Code", "Room"]);
  const [partial] = (await (await next.b("/project-trash")).json()).projects;
  assert.equal(partial.state, "partial");
  assert.equal(partial.items.length, 2);
  assert.equal(receipt.items.some((i: { localReview?: string }) => i.localReview), false);
  assert.notEqual(partial.items[0].localReview, partial.items[1].localReview);
  for (const item of partial.items) {
    assert.match(item.localReview, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(item).sort(), ["kind", "localReview", "state", "title"]);
  }
  assert.ok(next.crane.agent("coder").memory.wasTrashed(id));
  assert.deepEqual(readFileSync(join(home, "rooms-trash", room.id + ".json")), before);
  assert.equal((await next.a("/rooms/" + room.id + "/restore", "POST")).status, 200);
  const archive = join(home, "state", "project-restore-missing");
  assert.deepEqual(JSON.parse(readFileSync(join(archive, readdirSync(archive)[0]), "utf8")), JSON.parse(JSON.stringify(manifest)));
  const [session] = next.crane.bots.listSessions(bot.id);
  assert.equal(session.projectId, "p");
  assert.equal(next.crane.bots.getMessages(bot.id, session.scope)[0].text, "Original text");
});

const trash = "/project-trash", restore = "/projects/p/restore", independent = restore + "-detached";

test("a custom project display tag survives restoration without replacing its routing key", async t => {
  const id = "account-alias-for-local-fixture";
  const { a } = await fixture(t, id);
  const path = "/projects/" + id;
  let tag;
  for (let n = 0; n < 2; n++) {
    const deleted = await (await a(path, "DELETE")).json();
    const [row] = (await (await a(trash)).json()).projects;
    assert.equal(row.projectId, id);
    assert.match(row.projectTag, /^[a-f0-9]{10}$/);
    if (n) assert.equal(row.projectTag, tag);
    tag = row.projectTag;
    assert.equal(row.revision, deleted.trashRevision);
    assert.equal((await a(path + "/restore", "POST", undefined, quote(row.revision))).status, 200);
  }
});

test("Bot title twins keep the same display-only origin through a partial restore and restart", async t => {
  const { a, b, crane, restart } = await fixture(t);
  const bots = ["编辑甲", "编辑乙"].map(name => crane.bots.create({ name, transport: "native" }));
  for (const bot of bots) {
    const session = crane.bots.createSession(bot.id, { title: "周报" });
    crane.bots.updateSession(bot.id, session.id, { projectId: "p" });
  }
  const removed = await (await a("/projects/p", "DELETE")).json();
  const read = async () => (await (await b(trash)).json()).projects[0];
  const original = await read();
  const marker = (i: number) => "尾号 " + bots[i].id.slice(-6);
  assert.equal(original.revision, removed.trashRevision);
  assert.deepEqual(original.items.map((i: { context: string }) => i.context).sort(),
    ["编辑甲（" + marker(0) + "）", "编辑乙（" + marker(1) + "）"].sort());
  const manifest = JSON.parse(readFileSync(crane.projects.trashPath("p"), "utf8"));
  const items = original.items.map(({ context: _, ...item }: { context: string }) => item);
  const oldRevision = createHash("sha256").update(JSON.stringify([manifest, "deleted", null, items, null, null])).digest("hex");
  assert.equal(original.revision, oldRevision);
  crane.bots.update(bots[0].id, { name: "校对" });
  assert.equal((await read()).revision, original.revision);
  crane.bots.remove(bots[1].id);
  const row = await read();
  assert.notEqual(row.revision, original.revision);
  assert.equal((await a(restore, "POST", undefined, quote(original.revision))).status, 409);
  const lost = { kind: "bot", title: "周报", state: "unavailable", context: marker(1) };
  assert.deepEqual(row.items.find((i: { state: string }) => i.state === "unavailable"), lost);
  assert.deepEqual(row.items.find((i: { state: string }) => i.state === "pending"),
    { kind: "bot", title: "周报", state: "pending", context: "校对（" + marker(0) + "）" });
  const back = await (await a(restore, "POST", undefined, quote(row.revision))).json();
  assert.deepEqual(back.missing, ["周报"]);
  assert.equal(back.missingBotContext, marker(1));
  assert.equal(back.restored.botSessions, 1);
  const partial = await read();
  assert.deepEqual(partial.items, [lost]);
  const next = await restart();
  assert.deepEqual((await (await next.a(trash)).json()).projects[0], partial);
  assert.equal(next.crane.bots.listSessions(bots[0].id)[0].projectId, "p");
});

test("Bot cues group rendered names only and never project custom IDs, private labels or session metadata", async t => {
  const { a, crane } = await fixture(t);
  const names = ["local-test-key", "串行/笔记", "fixture@example.test", "普通"];
  for (const [i, name] of names.entries()) {
    const bot = crane.bots.create({ id: "private-source-" + i, name, transport: "native", accountHandle: "private-account" });
    const session = crane.bots.createSession(bot.id, { title: ["Ａ  组", "A 组", "A　组", "封面"][i], derivedFromThreadTitle: "private-source" });
    crane.bots.updateSession(bot.id, session.id, { projectId: "p" });
  }
  await a("/projects/p", "DELETE");
  const [row] = (await (await a(trash)).json()).projects;
  const contexts = new Set<string>();
  for (const item of row.items) {
    if (item.title === "封面") assert.equal(item.context, undefined);
    else {
      assert.match(item.context, /^编号 [a-f0-9]{10}$/);
      contexts.add(item.context);
    }
  }
  assert.equal(contexts.size, 3);
  assert.doesNotMatch(JSON.stringify(row), /local-test-key|private-|串行|example|sub-|scope|botId/);
});

async function archivedRoom(t: TestContext) {
  const f = await fixture(t);
  const room = await (await f.a("/rooms", "POST", { title: "Notes", members: ["coder", "editor"], projectId: "p" })).json();
  const route = "/rooms/" + room.id, live = join(f.home, "rooms", room.id + ".jsonl");
  const log = join(f.home, "rooms-trash", room.id + ".jsonl"), meta = join(f.home, "rooms-trash", room.id + ".json");
  const entries = [{ id: 1, ts: 1, from: "user", text: "private fixture" }, { id: 2, ts: 2, from: "editor", text: "reply" }];
  const bytes = entries.map(e => JSON.stringify(e) + "\n").join("");
  writeFileSync(live, bytes);
  assert.deepEqual((await (await f.a(route + "/events?stream=0")).json()).entries, entries);
  const preview = await (await f.a(contents)).json();
  const del = await (await f.a("/projects/p", "DELETE", undefined, quote(preview.revision))).json();
  assert.equal(readFileSync(log, "utf8"), bytes);
  return { ...f, route, live, log, meta, entries, bytes, revision: del.trashRevision, receipt: f.crane.projects.trashPath("p") };
}

const singleRoom = restore + "-room";

async function omittedRoom(t: TestContext) {
  const f = await archivedRoom(t);
  const held = join(f.home, "held");
  const receipt = readFileSync(f.receipt);
  const list = async () => (await (await f.a(trash)).json()).projects[0];
  renameSync(f.log, held);
  const row = await list();
  const partial = await (await f.b(restore, "POST", {}, quote(row.revision))).json();
  assert.deepEqual(partial.missing, ["Notes"]);
  const archive = join(f.home, "state", "project-restore-missing");
  const savedReceipt = join(archive, readdirSync(archive)[0]);
  const unavailable = await list();
  assert.equal(unavailable.state, "partial");
  assert.equal(unavailable.items[0].canRestoreRoom, undefined);
  assert.equal((await f.b(singleRoom, "POST", { index: 0 }, quote(unavailable.revision))).status, 409);
  renameSync(held, f.log);
  return { ...f, list, held, savedReceipt, receipt, unavailable };
}

test("Omitted Room: exact original bytes enable one separate, reviewed, unfiled recovery; two clients and restart", async (t) => {
  const { b, list, unavailable, savedReceipt, receipt, live, log, route, bytes, entries, restart } = await omittedRoom(t);
  const id = route.slice("/rooms/".length);
  const row = await list();
  assert.notEqual(row.revision, unavailable.revision);
  assert.deepEqual(row.items, [{ kind: "room", title: "Notes", state: "separate", canRestoreRoom: true }]);
  assert.doesNotMatch(JSON.stringify(row), /private fixture|transcriptSha256|generation|members|sessions|rooms-trash/);
  const valid = quote(row.revision);
  for (const match of [undefined, row.revision, quote(unavailable.revision)]) {
    assert.equal((await b(singleRoom, "POST", { index: 0 }, match)).status, 409);
  }
  for (const index of [undefined, -1, "0", 1]) {
    assert.equal((await b(singleRoom, "POST", { index }, valid)).status, 409);
  }
  for (const path of [restore, independent]) assert.equal((await b(path, "POST", { index: 0 }, valid)).status, 409);
  assert.equal(existsSync(live), false);
  assert.equal(readFileSync(log, "utf8"), bytes);
  assert.deepEqual(await list(), row);
  const next = await restart();
  assert.deepEqual((await (await next.a(trash)).json()).projects, [row]);
  const replies = await Promise.all([next.a, next.b].map(send => send(singleRoom, "POST", { index: 0 }, valid)));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(await replies.find(r => r.ok)!.json(), { ok: true, roomId: id });
  const final = await restart();
  assert.equal((await final.b(singleRoom, "POST", { index: 0 }, valid)).status, 409);
  assert.deepEqual((await (await final.a(trash)).json()).projects, []);
  assert.equal(final.crane.rooms.get(id).projectId, undefined);
  assert.deepEqual((await (await final.a(contents)).json()).rooms, []);
  assert.deepEqual((await (await final.a(route + "/events?stream=0")).json()).entries, entries);
  assert.equal(readFileSync(live, "utf8"), bytes);
  assert.deepEqual(readFileSync(savedReceipt), receipt);
});

test("Omitted Room: recheck at submission and at the move; active and re-deleted rooms cannot be claimed", async (t) => {
  const { a, b, list, crane, log, held, live, route, bytes, savedReceipt, receipt } = await omittedRoom(t);
  const row = await list();
  const submit = () => b(singleRoom, "POST", { index: 0 }, quote(row.revision));
  writeFileSync(log, bytes.slice(0, bytes.indexOf("\n") + 1));
  assert.equal((await submit()).status, 409);
  assert.equal((await list()).items[0].canRestoreRoom, undefined);
  writeFileSync(log, bytes);
  writeFileSync(live, "existing transcript");
  assert.equal((await submit()).status, 409);
  assert.equal(readFileSync(live, "utf8"), "existing transcript");
  renameSync(live, held);
  const move = crane.rooms.restore.bind(crane.rooms);
  t.mock.method(crane.rooms, "restore", (...args: Parameters<typeof move>) => {
    writeFileSync(log, bytes.replace("reply", "other"));
    return move(...args);
  }, { times: 1 });
  assert.equal((await submit()).status, 409);
  assert.equal(existsSync(live), false);
  assert.equal(readFileSync(log, "utf8"), bytes.replace("reply", "other"));
  writeFileSync(log, bytes);
  assert.deepEqual(await list(), row);
  assert.equal((await a(route + "/restore", "POST")).status, 200);
  assert.equal((await submit()).status, 409);
  assert.deepEqual((await list()).items, [{ kind: "room", title: "Notes", state: "active" }]);
  assert.equal((await a(route, "DELETE")).status, 200);
  const newer = await list();
  assert.equal(newer.items[0].state, "unverified");
  for (const revision of [row.revision, newer.revision]) {
    assert.equal((await b(singleRoom, "POST", { index: 0 }, quote(revision))).status, 409);
  }
  assert.deepEqual(readFileSync(savedReceipt), receipt);
  assert.equal(readFileSync(log, "utf8"), bytes);
  assert.equal(existsSync(live), false);
});

test("Omitted Room: two empty namesakes stay distinct; shifted indices need a fresh decision", async (t) => {
  const { a, b, home, crane } = await fixture(t);
  const first = crane.rooms.create(["coder"], "甲  组", { projectId: "p" });
  const second = crane.rooms.create(["editor"], "甲 组", { projectId: "p" });
  const deleted = await (await a("/projects/p", "DELETE")).json();
  const paths = [first, second].map(r => join(home, "rooms-trash", r.id + ".json"));
  const list = async () => (await (await a(trash)).json()).projects[0];
  for (const file of paths) renameSync(file, file + ".held");
  const missing = await list();
  assert.notEqual(missing.revision, deleted.trashRevision);
  assert.equal((await b(restore, "POST", {}, quote(missing.revision))).status, 200);
  for (const file of paths) renameSync(file + ".held", file);
  const row = await list();
  assert.equal(row.items.length, 2);
  const index = row.items.findIndex((r: { context: string }) => r.context === "…" + second.id.slice(-6));
  assert.ok(index >= 0 && row.items[index].canRestoreRoom);
  const result = await (await b(singleRoom, "POST", { index }, quote(row.revision))).json();
  assert.equal(result.roomId, second.id);
  const fresh = await list();
  assert.equal(fresh.items.length, 1);
  assert.equal(fresh.items[0].title, first.title);
  assert.equal((await b(singleRoom, "POST", { index: 0 }, quote(row.revision))).status, 409);
  assert.deepEqual(await list(), fresh);
  assert.equal((await (await a(singleRoom, "POST", { index: 0 }, quote(fresh.revision))).json()).roomId, first.id);
  assert.deepEqual((await (await a(contents)).json()).rooms, []);
});

test("Omitted Room: no independent action for an early v2 archive without a witness or without an omission index", async (t) => {
  const { a, b, home, log, meta, receipt, live } = await archivedRoom(t);
  const old = JSON.parse(readFileSync(receipt, "utf8")), saved = JSON.parse(readFileSync(meta, "utf8"));
  delete old.rooms[0].transcriptSha256;
  delete saved.unfiledFrom.transcriptSha256;
  writeFileSync(receipt, JSON.stringify(old));
  writeFileSync(meta, JSON.stringify(saved));
  const held = join(home, "held"), dir = join(home, "state", "project-restore-index");
  const list = async () => (await (await a(trash)).json()).projects[0];
  renameSync(log, held);
  const missing = await list();
  assert.equal((await b(restore, "POST", {}, quote(missing.revision))).status, 200);
  renameSync(held, log);
  for (const indexed of [true, false]) {
    if (!indexed) renameSync(join(dir, readdirSync(dir)[0]), held);
    const row = await list();
    assert.deepEqual(row.items, [{ kind: "room", title: "Notes", state: "unverified" }]);
    assert.equal((await a(singleRoom, "POST", { index: 0 }, quote(row.revision))).status, 409);
    assert.equal(existsSync(live), false);
  }
});

test("Room history: missing, truncated, changed or unreadable data invalidates Undo without consuming the receipt", async (t) => {
  const { a, b, route, live, log, meta, home, entries, bytes, receipt, revision, restart } = await archivedRoom(t);
  const kept = join(home, "kept"), original = [meta, receipt].map(file => readFileSync(file));
  const listing = async () => (await (await a(trash)).json()).projects[0];
  assert.equal((await listing()).revision, revision);
  renameSync(log, kept);
  for (const fault of ["missing", "directory", "", bytes.slice(0, bytes.indexOf("\n") + 1), bytes.slice(0, -4), bytes.replace("reply", "other")]) {
    if (fault === "directory") mkdirSync(log);
    else if (fault !== "missing") writeFileSync(log, fault);
    const row = await listing();
    assert.notEqual(row.revision, revision);
    assert.deepEqual(row.items, [{ kind: "room", title: "Notes", state: "unavailable" }]);
    assert.deepEqual(await listing(), row);
    const result = await b(restore, "POST", {}, quote(revision));
    assert.equal(result.status, 409);
    assert.equal((await result.json()).code, "project_trash_changed");
    assert.equal((await a(route + "/restore", "POST")).status, 409);
    assert.equal((await a(contents)).status, 404);
    assert.equal(existsSync(live), false);
    assert.deepEqual([meta, receipt].map(file => readFileSync(file)), original);
    if (fault !== "missing") rmSync(log, { recursive: true });
  }
  const stale = (await listing()).revision;
  renameSync(kept, log);
  const next = await restart();
  assert.equal((await next.b(restore, "POST", {}, quote(stale))).status, 409);
  assert.equal((await (await next.a(trash)).json()).projects[0].revision, revision);
  assert.equal((await next.a(restore, "POST", {}, quote(revision))).status, 200);
  assert.equal(readFileSync(live, "utf8"), bytes);
  const final = await restart();
  assert.deepEqual((await (await final.b(route + "/events?stream=0")).json()).entries, entries);
});

test("Room history: reviewed omission or loss at the move leaves an independently recoverable archive, not an empty room", async (t) => {
  for (const when of ["review", "move"]) {
    const { a, b, crane, home, route, live, log, meta, bytes, receipt, restart } = await archivedRoom(t);
    const kept = join(home, "kept"), before = readFileSync(receipt);
    if (when === "review") renameSync(log, kept);
    else {
      const move = crane.rooms.restore.bind(crane.rooms);
      t.mock.method(crane.rooms, "restore", (...args: Parameters<typeof move>) => { renameSync(log, kept); return move(...args); });
    }
    const [row] = (await (await a(trash)).json()).projects;
    assert.equal(row.items[0].state, when === "review" ? "unavailable" : "pending");
    const result = await (await b(restore, "POST", {}, quote(row.revision))).json();
    assert.deepEqual(result.restored, { rooms: 0, sessions: 0, botSessions: 0 });
    assert.deepEqual(result.missing, ["Notes"]);
    const archive = join(home, "state", "project-restore-missing");
    assert.deepEqual(readFileSync(join(archive, readdirSync(archive)[0])), before);
    const next = await restart();
    const [partial] = (await (await next.a(trash)).json()).projects;
    assert.equal(partial.state, "partial");
    assert.deepEqual(partial.items, [{ kind: "room", title: "Notes", state: "unavailable" }]);
    assert.equal((await next.b(restore, "POST", {}, quote(row.revision))).status, 409);
    assert.ok(existsSync(meta) && !existsSync(live));
    renameSync(kept, log);
    const single = await next.b(route + "/restore", "POST");
    assert.equal(single.status, 200);
    assert.equal((await single.json()).projectId, undefined);
    assert.equal(readFileSync(live, "utf8"), bytes);
  }
});

test("Room history: a verified empty room needs no transcript and never adopts a stray live log", async (t) => {
  const { crane, a, b, home, restart } = await fixture(t);
  const empty = crane.rooms.create(["coder"], "Never used", { projectId: "p" });
  const zero = crane.rooms.create(["coder"], "Empty file", { projectId: "p" });
  const log = join(home, "rooms", empty.id + ".jsonl"), zeroLog = join(home, "rooms", zero.id + ".jsonl");
  writeFileSync(zeroLog, "");
  const del = await (await a("/projects/p", "DELETE")).json();
  writeFileSync(log, "unrelated");
  assert.equal((await b(restore, "POST", {}, quote(del.trashRevision))).status, 409);
  assert.equal(readFileSync(log, "utf8"), "unrelated");
  rmSync(log);
  const next = await restart();
  const result = await (await next.a(restore, "POST", {}, quote(del.trashRevision))).json();
  assert.equal(result.restored.rooms, 2);
  assert.equal(result.missing, undefined);
  assert.ok(!existsSync(log) && readFileSync(zeroLog).length === 0);
});

test("Room review: an early v2 readable copy requires review before restoring even when nothing is skipped", async (t) => {
  const { log, meta, live, receipt, bytes, restart } = await archivedRoom(t);
  const old = JSON.parse(readFileSync(receipt, "utf8")), saved = JSON.parse(readFileSync(meta, "utf8"));
  delete old.rooms[0].transcriptSha256;
  delete saved.unfiledFrom.transcriptSha256;
  writeFileSync(receipt, JSON.stringify(old));
  writeFileSync(meta, JSON.stringify(saved));
  const snapshot = () => [receipt, meta, log].map(path => readFileSync(path));
  const before = snapshot();
  const { a, b } = await restart();
  const list = async () => (await (await a(trash)).json()).projects[0];
  const row = await list();
  assert.equal(row.state, "legacy");
  assert.deepEqual(row.currentOnlyRooms, [0]);
  assert.equal(row.items[0].state, "pending");
  assert.deepEqual(snapshot(), before);
  assert.equal((await b(contents)).status, 404);
  assert.equal(existsSync(live), false);
  assert.deepEqual(await list(), row);
  const reviewed = await b(restore, "POST", undefined, quote(row.revision));
  assert.equal(reviewed.status, 200);
  assert.deepEqual((await reviewed.json()).restored, { rooms: 1, sessions: 0, botSessions: 0 });
  assert.equal(readFileSync(live, "utf8"), bytes);
  assert.equal(await list(), undefined);
});

test("Room review: verified empty and nonempty copies keep ordinary restart and restore", async (t) => {
  const { crane, a, home, restart } = await fixture(t);
  const empty = crane.rooms.create(["coder"], "Unused", { projectId: "p" });
  const full = crane.rooms.create(["editor"], "Meeting", { projectId: "p" });
  const log = join(home, "rooms", full.id + ".jsonl");
  const bytes = JSON.stringify({ id: 1, ts: 1, from: "user", text: "Notes" }) + "\n";
  writeFileSync(log, bytes);
  const deletion = await (await a("/projects/p", "DELETE")).json();
  const { rooms } = JSON.parse(readFileSync(crane.projects.trashPath("p"), "utf8"));
  const digest = (id: string) => rooms.find((r: { id: string }) => r.id === id).transcriptSha256;
  assert.equal(digest(empty.id), null);
  assert.equal(digest(full.id), createHash("sha256").update(bytes).digest("hex"));
  const { b } = await restart();
  const [row] = (await (await b(trash)).json()).projects;
  assert.equal(row.state, "deleted");
  assert.equal(row.currentOnlyRooms, undefined);
  assert.equal(row.revision, deletion.trashRevision);
  const result = await b(restore, "POST");
  assert.equal(result.status, 200);
  assert.equal((await result.json()).restored.rooms, 2);
  assert.equal(readFileSync(log, "utf8"), bytes);
});

test("Room history: an earlier v2 receipt binds readable records to review but cannot prove absence means empty", async (t) => {
  const { log, meta, live, receipt, bytes, restart } = await archivedRoom(t);
  const old = JSON.parse(readFileSync(receipt, "utf8")), saved = JSON.parse(readFileSync(meta, "utf8"));
  delete old.rooms[0].transcriptSha256;
  delete saved.unfiledFrom.transcriptSha256;
  writeFileSync(receipt, JSON.stringify(old));
  writeFileSync(meta, JSON.stringify(saved));
  const { a, b } = await restart();
  const listing = async () => (await (await a(trash)).json()).projects[0];
  const intact = await listing();
  assert.deepEqual(intact.items, [{ kind: "room", title: "Notes", state: "pending" }]);
  assert.doesNotMatch(JSON.stringify(intact), /private fixture|transcriptSha256|legacyLogs/);
  writeFileSync(log, bytes.replace("reply", "other"));
  assert.notEqual((await listing()).revision, intact.revision);
  assert.equal((await b(restore, "POST", {}, quote(intact.revision))).status, 409);
  for (const unreadable of ["", bytes.slice(0, -3), null]) {
    if (unreadable === null) rmSync(log); else writeFileSync(log, unreadable);
    assert.equal((await listing()).items[0].state, "unavailable");
    assert.equal((await b(restore, "POST", {}, quote(intact.revision))).status, 409);
  }
  writeFileSync(log, bytes);
  assert.deepEqual(await listing(), intact);
  assert.equal((await b(restore, "POST", {}, quote(intact.revision))).status, 200);
  assert.equal(readFileSync(live, "utf8"), bytes);
});

test("Room history: a damaged source cannot be recorded as a known good archive", async (t) => {
  const { crane, a, b, home } = await fixture(t);
  const room = crane.rooms.create(["coder"], "Keep", { projectId: "p" });
  const log = join(home, "rooms", room.id + ".jsonl");
  const valid = JSON.stringify({ id: 1, ts: 1, from: "user", text: "中".repeat(24000) }) + "\n";
  writeFileSync(log, valid);
  assert.equal((await (await a("/rooms/" + room.id + "/events?stream=0")).json()).entries.length, 1);
  const { revision } = await (await a(contents)).json();
  for (const fault of [valid + '{"id":2,', "", null]) {
    if (fault === null) rmSync(log); else writeFileSync(log, fault);
    assert.equal((await b("/projects/p", "DELETE", undefined, quote(revision))).status, 409);
    assert.equal(existsSync(crane.projects.trashPath("p")), false);
    assert.equal(crane.rooms.get(room.id).projectId, "p");
  }
  writeFileSync(log, valid);
  const deleted = await (await a("/projects/p", "DELETE", undefined, quote(revision))).json();
  assert.equal((await b(restore, "POST", {}, quote(deleted.trashRevision))).status, 200);
  assert.equal(readFileSync(log, "utf8"), valid);
});
test("trash persists through restart, excludes unrelated data, rejects stale undo and repeats", async (t) => {
  const { a, crane, home, restart } = await fixture(t);
  const c = await (await a(code, "POST", { projectId: "p" })).json();
  crane.projects.update("p", { scripts: [{ id: "example", label: "Not public", command: "echo local-script" }] });
  crane.session("coder", c.id).append({ type: "user", text: "synthetic transcript, not a project title" });
  crane.renameSession("coder", c.id, "Visible");
  const deleted = await (await a("/projects/p", "DELETE")).json();
  const { a: first, b: second } = await restart();
  const list = await first(trash);
  assert.equal(list.headers.get("cache-control"), "no-store");
  const data = await list.json();
  assert.equal(data.unreadable, 0);
  assert.equal(data.projects.length, 1);
  const [row] = data.projects;
  assert.equal(row.state, "deleted");
  assert.deepEqual(row.items, [{ kind: "code", title: "Visible", state: "pending" }]);
  assert.deepEqual(Object.keys(row).sort(), ["deletedAt", "items", "name", "projectId", "revision", "state"]);
  assert.equal(JSON.stringify(row).includes(home), false);
  assert.doesNotMatch(JSON.stringify(row), /synthetic transcript|local-script/);
  assert.match(row.revision, /^[0-9a-f]{64}$/);
  assert.equal(row.revision, deleted.trashRevision);
  const match = quote(row.revision);
  assert.equal((await second(restore, "POST", {}, match)).status, 200);
  assert.deepEqual((await (await first(trash)).json()).projects, []);
  assert.equal((await first(restore, "POST", {}, match)).status, 409);
  assert.equal((await first(restore, "POST")).status, 404);
  const newer = await (await second("/projects/p", "DELETE")).json();
  assert.notEqual(newer.trashRevision, row.revision);
  const stale = await first(restore, "POST", {}, match);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "project_trash_changed");
  assert.equal((await first(contents)).status, 404);
  assert.equal((await (await second(trash)).json()).projects[0].revision, newer.trashRevision);
  assert.equal((await second(restore, "POST", {}, quote(newer.trashRevision))).status, 200);
  assert.equal((await (await first(contents)).json()).sessions[0].id, c.id);
});

test("partial restoration: exact detached Code is recoverable only by separate explicit choice after reload", async (t) => {
  const { a, b, crane, home, restart } = await fixture(t);
  const { id } = await (await a(code, "POST", { projectId: "p" })).json();
  crane.rooms.create(["coder"], "Keep", { projectId: "p" });
  crane.renameSession("coder", id, "Unbound");
  const memory = crane.agent("coder").memory;
  const original = readFileSync(memory.sessionPath(id));
  mkdirSync(memory.outDir(id));
  writeFileSync(join(memory.outDir(id), "example"), "original output");
  const del = await (await a("/projects/p", "DELETE")).json();
  assert.equal((await b("/worktrees/coder%2F" + id, "DELETE")).status, 200);
  assert.equal((await a(restore, "POST", {}, quote(del.trashRevision))).status, 409);
  assert.equal(crane.projects.get("p"), undefined);
  const [updated] = (await (await a(trash)).json()).projects;
  assert.equal(updated.items[1].state, "detached");
  assert.equal(updated.items[1].canRestoreDetached, undefined);
  const bulk = await (await b(restore, "POST", {}, quote(updated.revision))).json();
  assert.deepEqual(bulk.restored, { rooms: 1, sessions: 0, botSessions: 0 });
  assert.deepEqual(bulk.missing, ["Unbound"]);
  const archive = join(home, "state", "project-restore-missing");
  const archived = join(archive, readdirSync(archive)[0]);
  const originalReceipt = readFileSync(archived);
  const next = await restart();
  const [row] = (await (await next.a(trash)).json()).projects;
  assert.equal(row.state, "partial");
  assert.deepEqual(row.items, [{ kind: "code", title: "Unbound", state: "detached", canRestoreDetached: true }]);
  assert.deepEqual(next.crane.sessions("coder"), []);
  const match = quote(row.revision);
  for (const old of [undefined, quote(updated.revision), row.revision]) {
    assert.equal((await next.a(independent, "POST", { index: 0 }, old)).status, 409);
  }
  assert.equal((await next.a(independent, "POST", { index: 1 }, match)).status, 409);
  // A newly occupied destination must win, without consuming the archived record.
  mkdirSync(memory.outDir(id));
  writeFileSync(join(memory.outDir(id), "keep"), "new output");
  assert.equal((await next.a(independent, "POST", { index: 0 }, match)).status, 409);
  assert.equal(readFileSync(join(memory.outDir(id), "keep"), "utf8"), "new output");
  assert.equal(memory.wasTrashed(id), true);
  rmSync(memory.outDir(id), { recursive: true });
  const [fresh] = (await (await next.b(trash)).json()).projects;
  const responses = await Promise.all([next.a, next.b].map(req => req(independent, "POST", { index: 0 }, quote(fresh.revision))));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(await responses.find(r => r.ok)!.json(), { ok: true, roleId: "coder", sessionId: id });
  assert.deepEqual(readFileSync(archived), originalReceipt);
  const final = await restart();
  assert.equal((await final.a(independent, "POST", { index: 0 }, match)).status, 409);
  assert.deepEqual((await (await final.b(trash)).json()).projects, []);
  assert.deepEqual(readFileSync(memory.sessionPath(id)), original);
  assert.equal(readFileSync(join(memory.outDir(id), "example"), "utf8"), "original output");
  assert.equal(final.crane.sessions("coder").length, 1);
  assert.equal(final.crane.sessions("coder")[0].title, "Unbound");
  assert.equal(final.crane.worktrees.getBinding("coder/" + id), undefined);
  assert.equal((await (await final.a(contents)).json()).sessions.length, 0);
});

test("same-title Code recovery: a short unambiguous suffix survives restart and unrelated index shifts", async (t) => {
  const { a, b, crane, restart } = await fixture(t);
  crane.rooms.create(["coder"], "保留群组", { projectId: "p" });
  const other = crane.createSession("editor");
  const untouched = crane.agent("editor").memory.sessionPath(other.id);
  const before = readFileSync(untouched);
  const ids = ["1724040000000-111abcde", "1724040000000-112abcde", "1724040000000-113abcde"];
  t.mock.method(Date, "now", () => 1724040000000);
  let n = 0;
  t.mock.method(crane, "newSessionId", () => ids[n++]);
  const logs = new Map<string, Buffer>();
  for (const id of ids) {
    assert.equal((await (await a(code, "POST", { projectId: "p" })).json()).id, id);
    crane.session("coder", id).append({ type: "user", text: "private fixture " + id });
    crane.renameSession("coder", id, id === ids[0] ? "独立标题" : "同名草稿");
    logs.set(id, readFileSync(crane.agent("coder").memory.sessionPath(id)));
  }
  t.mock.restoreAll();
  const project = await (await a(contents)).json();
  const order: string[] = project.sessions.map((s: { id: string }) => s.id);
  assert.equal(order[0], ids[0]);
  const deleted = await (await a("/projects/p", "DELETE", undefined, quote(project.revision))).json();
  const [row] = (await (await b(trash)).json()).projects;
  assert.equal(row.revision, deleted.trashRevision);
  const manifest = JSON.parse(readFileSync(crane.projects.trashPath("p"), "utf8"));
  const originalItems = row.items.map((item: { context?: string }) => { const copy = { ...item }; delete copy.context; return copy; });
  const priorToken = createHash("sha256").update(JSON.stringify([manifest, "deleted", null, originalItems, null, null])).digest("hex");
  assert.equal(row.revision, priorToken);
  assert.equal(row.items[0].kind, "room");
  assert.equal(row.items[1].context, undefined);
  assert.deepEqual(row.items.slice(2).map((i: { context: string }) => i.context), order.slice(1).map(id => "…" + id.slice(-6)));
  assert.doesNotMatch(JSON.stringify(row), /private fixture|1724040000000-/);
  for (const id of ids) assert.equal((await b("/worktrees/coder%2F" + id, "DELETE")).status, 200);
  const [unbound] = (await (await a(trash)).json()).projects;
  assert.equal((await b(restore, "POST", {}, quote(unbound.revision))).status, 200);
  const [partial] = (await (await a(trash)).json()).projects;
  assert.equal(partial.items.length, 3);
  assert.ok(partial.items.every((item: { canRestoreDetached: boolean }) => item.canRestoreDetached));
  const second = await restart();
  assert.deepEqual((await (await second.a(trash)).json()).projects, [partial]);
  assert.equal((await (await second.b(independent, "POST", { index: 0 }, quote(partial.revision))).json()).sessionId, ids[0]);
  const third = await restart();
  const [fresh] = (await (await third.a(trash)).json()).projects;
  assert.notEqual(fresh.revision, partial.revision);
  assert.deepEqual(fresh.items, partial.items.slice(1));
  assert.equal((await third.b(independent, "POST", { index: 1 }, quote(partial.revision))).status, 409);
  assert.equal((await (await third.b(independent, "POST", { index: 1 }, quote(fresh.revision))).json()).sessionId, order[2]);
  assert.deepEqual(readFileSync(third.crane.agent("coder").memory.sessionPath(order[2])), logs.get(order[2]));
  assert.ok(!existsSync(third.crane.agent("coder").memory.sessionPath(order[1])));
  const [last] = (await (await third.a(trash)).json()).projects;
  assert.deepEqual(last.items, [{ kind: "code", title: "同名草稿", state: "detached", canRestoreDetached: true }]);
  assert.deepEqual(readFileSync(untouched), before);
});

test("duplicate trash labels prefer role or time, leave unresolved context absent and preserve Core eligibility", async (t) => {
  const { a, b, crane, restart } = await fixture(t);
  const entries = [
    ["coder", "共同", "1700000111111-aaa22222"], ["editor", "共同", "1700000111111-aaa22222"],
    ["coder", "校对", "1700000111111-43210000"], ["coder", "校对", "1700000171111-43210000"],
    ["coder", "提案 A", "1700000111112-12340000"], ["coder", "提案　Ａ", "1700000111113-12340000"],
  ];
  let index = 0;
  t.mock.method(crane, "newSessionId", () => entries[index][2]);
  t.mock.method(Date, "now", () => 1700000111111 + (index === 3 ? 60_000 : 0));
  for (const [roleId, title, id] of entries) {
    assert.equal((await (await a("/roles/" + roleId + "/sessions", "POST", { projectId: "p" })).json()).id, id);
    crane.renameSession(roleId, id, title);
    index++;
  }
  t.mock.restoreAll();
  assert.equal((await a("/projects/p", "DELETE")).status, 200);
  for (const [roleId, , id] of entries) assert.equal((await b("/worktrees/" + roleId + "%2F" + id, "DELETE")).status, 200);
  const [deleted] = (await (await a(trash)).json()).projects;
  assert.equal((await b(restore, "POST", {}, quote(deleted.revision))).status, 200);
  const [partial] = (await (await a(trash)).json()).projects;
  const next = await restart();
  assert.deepEqual((await (await next.b(trash)).json()).projects, [partial]);
  const roleLabels = new Set<string>(), times = new Set<string>();
  let held = 0;
  for (const item of partial.items) {
    if (item.title === "共同") roleLabels.add(item.context);
    else if (item.title === "校对") times.add(item.context);
    else {
      assert.equal(item.canRestoreDetached, true);
      assert.equal(item.context, undefined);
      held++;
      continue;
    }
    assert.equal(item.canRestoreDetached, true);
  }
  assert.deepEqual(roleLabels, new Set(["coder", "editor"]));
  assert.deepEqual(times, new Set(["绑定于 2023-11-14 22:15 UTC", "绑定于 2023-11-14 22:16 UTC"]));
  assert.equal(held, 2);
  assert.deepEqual((await (await next.a(trash)).json()).projects, [partial]);
  const detachedIndex = partial.items.findIndex((item: { title: string }) => item.title === "提案 A");
  const receipt = await next.a(independent, "POST", { index: detachedIndex }, quote(partial.revision));
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.json()).sessionId, entries[4][2]);
  assert.equal((await next.b(independent, "POST", { index: detachedIndex }, quote(partial.revision))).status, 409);
});

test("changed state and an unreadable sibling do not let a project restore take a live room or overwrite a project", async (t) => {
  const { a, b, crane, repo, home } = await fixture(t);
  const room = crane.rooms.create(["coder", "editor"], "Elsewhere", { projectId: "p" });
  const old = await (await a("/projects/p", "DELETE")).json();
  writeFileSync(join(home, "state", "projects-trash", "damaged.json"), "{");
  const [before] = (await (await a(trash)).json()).projects;
  assert.equal(before.revision, old.trashRevision);
  assert.equal((await b("/rooms/" + room.id + "/restore", "POST")).status, 200);
  assert.equal((await a(restore, "POST", {}, quote(before.revision))).status, 409);
  const current = await (await a(trash)).json();
  assert.equal(current.unreadable, 1);
  assert.equal(current.projects[0].items[0].state, "active");
  assert.notEqual(current.projects[0].revision, before.revision);
  const newProject = crane.projects.create({ id: "p", name: "New", primaryRepo: repo });
  assert.equal((await a(restore, "POST", {}, quote(current.projects[0].revision))).status, 409);
  assert.deepEqual(crane.projects.get("p"), newProject);
  assert.equal((await (await a(trash)).json()).projects[0].state, "conflict");
  assert.deepEqual(crane.rooms.get(room.id).projectId, undefined);
  assert.ok(existsSync(crane.projects.trashPath("p")));
});

test("project scope: repository-only callers sharing the default namespace are never filed or moved", async (t) => {
  const { crane, repo, a, b, restart } = await fixture(t, "default");
  const path = "/projects/default";
  const real = await (await a(code, "POST", { projectId: "default", greet: false })).json();
  const loose = crane.createSession("coder");
  const bind = { threadKey: "coder/" + loose.id, repoPath: repo, mode: "local" };
  const plain = await (await b("/worktrees/create", "POST", bind)).json();
  const fromIssue = await (await b("/issues/to-thread", "POST", { roleId: "coder", issue, repoPath: repo })).json();
  const keys = [plain.threadKey, fromIssue.threadKey];
  const files = keys.map(k => crane.agent("coder").memory.sessionPath(k.split("/")[1]));
  const bytes = files.map(f => readFileSync(f));
  const list = async (client: typeof a) => (await (await client(path + "/contents")).json()).sessions.map((s: { id: string }) => s.id);
  assert.deepEqual(await list(a), [real.id]);
  for (const rec of [plain, fromIssue.binding]) {
    assert.equal(rec.projectId, "default");
    assert.equal(rec.projectScope, "repo-v1");
  }
  assert.deepEqual(await (await b("/worktrees/create", "POST", bind)).json(), plain);
  assert.equal((await b("/worktrees/create", "POST", { ...bind, projectId: "default" })).status, 409);
  assert.deepEqual((await (await a("/worktrees?projectId=default")).json()).bindings.map((x: { threadKey: string }) => x.threadKey), ["coder/" + real.id]);
  assert.equal((await (await a("/worktrees")).json()).bindings.length, 3);
  const before = await restart();
  assert.deepEqual(await list(before.a), [real.id]);
  before.crane.projects.update("default", { execution: { kind: "pool", providerId: "synthetic", model: "example" } });
  assert.equal(before.crane.getThreadRuntime("coder", real.id).executionSource, "project");
  for (const key of keys) assert.equal(before.crane.getThreadRuntime("coder", key.split("/")[1]).executionSource, "default");
  const removed = await (await before.b(path, "DELETE")).json();
  assert.deepEqual(removed.deleted, { rooms: 0, sessions: 1, botSessions: 0 });
  assert.deepEqual(files.map(f => readFileSync(f)), bytes);
  const after = await restart();
  const restored = await (await after.a(path + "/restore", "POST", {}, quote(removed.trashRevision))).json();
  assert.deepEqual(restored.restored, removed.deleted);
  const again = await restart();
  assert.deepEqual(await list(again.a), [real.id]);
  assert.deepEqual(files.map(f => readFileSync(f)), bytes);
  for (const key of keys) assert.ok(again.crane.sessions("coder").some(s => s.id === key.split("/")[1]));
});

test("project scope: an ad-hoc label does not become membership if that project is later registered", async (t) => {
  const { crane, a, repo, restart } = await fixture(t);
  const id = crane.createSession("coder").id;
  const body = { projectId: "later", threadKey: "coder/" + id, mode: "local", repoPath: repo };
  assert.equal((await a("/worktrees/create", "POST", body)).status, 201);
  const query = "/worktrees?projectId=later";
  assert.equal((await (await a(query)).json()).bindings.length, 1, "legacy ad-hoc lookups still resolve");
  assert.equal((await a("/projects", "POST", { id: "later", primaryRepo: repo })).status, 201);
  const { b } = await restart();
  assert.equal((await (await b(query)).json()).bindings.length, 0);
  assert.equal((await (await b("/projects/later/contents")).json()).count, 0);
  assert.equal((await b("/worktrees/create", "POST", body)).status, 409, "retry cannot silently change scope");
});

test("project scope: ambiguous legacy default stays unfiled; only exact archived binding proof survives an upgrade", async (t) => {
  const { a, repo, home, crane, restart } = await fixture(t, "default");
  const path = "/projects/default";
  const record = await (await a(code, "POST", { projectId: "default", greet: false })).json();
  const removed = await (await a(path, "DELETE")).json();
  const loose = crane.createSession("coder");
  const log = crane.agent("coder").memory.sessionPath(loose.id);
  const bytes = readFileSync(log);
  await a("/worktrees/create", "POST", { threadKey: "coder/" + loose.id, repoPath: repo, mode: "local" });
  const file = join(home, "worktrees.json");
  const old = JSON.parse(readFileSync(file, "utf8"));
  for (const entry of Object.values(old.bindings) as Array<{ projectScope?: string }>) delete entry.projectScope;
  writeFileSync(file, JSON.stringify(old));
  const upgraded = await restart();
  const result = await (await upgraded.b(path + "/restore", "POST", {}, quote(removed.trashRevision))).json();
  assert.deepEqual(result.restored, { rooms: 0, sessions: 1, botSessions: 0 });
  const again = await restart();
  const review = await (await again.a(path + "/contents")).json();
  assert.deepEqual(review.sessions.map((s: { id: string }) => s.id), [record.id]);
  assert.equal(again.crane.worktrees.getBinding("coder/" + record.id)?.projectScope, "project-v1");
  assert.equal((await again.b(path, "DELETE", undefined, quote(review.revision))).status, 200);
  assert.deepEqual(readFileSync(log), bytes);
  assert.ok(again.crane.sessions("coder").some(s => s.id === loose.id));
});

for (const fault of ["unavailable", "promotion write", "mismatched proof"]) {
  test("project scope: legacy default promotion is not committed on " + fault, async (t) => {
    const { a, home, crane, restart } = await fixture(t, "default");
    const record = await (await a(code, "POST", { projectId: "default", greet: false })).json();
    crane.agent("coder").memory.setSessionTitle(record.id, "Original title");
    const removed = await (await a("/projects/default", "DELETE")).json();
    const file = join(home, "worktrees.json"), key = "coder/" + record.id;
    const old = JSON.parse(readFileSync(file, "utf8"));
    delete old.bindings[key].projectScope;
    if (fault === "mismatched proof") old.bindings[key].createdAt++;
    writeFileSync(file, JSON.stringify(old));
    const upgraded = await restart();
    const memory = upgraded.crane.agent("coder").memory;
    const binding = upgraded.crane.worktrees.getBinding(key);
    const dir = join(memory.dir, "sessions-trash"), log = join(dir, readdirSync(dir).find(n => n.endsWith(".jsonl"))!);
    const before = readFileSync(log);
    if (fault === "unavailable") t.mock.method(memory, "restoreSession", () => false);
    if (fault === "promotion write") upgraded.crane.worktrees.file = home; // cannot atomically replace the test home directory
    const res = await upgraded.a("/projects/default/restore", "POST", {}, quote(removed.trashRevision));
    if (fault === "mismatched proof") assert.equal(res.status, 409);
    else {
      assert.equal(res.status, 200);
      const result = await res.json();
      assert.equal(result.restored.sessions, 0);
      assert.deepEqual(result.missing, ["Original title"]);
    }
    assert.deepEqual(upgraded.crane.worktrees.getBinding(key), binding);
    const again = await restart();
    const saved = again.crane.agent("coder").memory;
    assert.deepEqual(again.crane.worktrees.getBinding(key), binding);
    assert.equal(existsSync(saved.sessionPath(record.id)), false);
    assert.equal(saved.sessionTitles()[record.id], undefined);
    assert.deepEqual(readFileSync(log), before);
    assert.deepEqual(again.crane.worktrees.listBindings("default"), []);
  });
}
