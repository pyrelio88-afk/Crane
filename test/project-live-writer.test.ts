// Private temp data; two clients of the same local Core. No external provider or repository.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, readSSE, tempHome, type Turn } from "./helpers.ts";

const project = "/projects/default", sessions = "/roles/writer/sessions";
const start = async (dirs: ReturnType<typeof tempHome>) => {
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  const { port, server, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  const [first, second] = ["first", "second"].map(label => {
    const { token } = devices.create(label);
    return (path: string, method = "GET", data?: unknown, revision?: string) => fetch("http://127.0.0.1:" + port + "/api" + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(revision ? { "if-match": '"' + revision + '"' } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  });
  return { crane, first, second, async close() {
    await crane.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
};

async function fixture(t: TestContext, script: Turn[] = [{ text: "response" }]) {
  const model = await fakeModel(script);
  const dirs = tempHome(["writer", "editor"].map(id => ({
    id, name: id, persona: "fixture", runtime: "chat", tools: ["list_dir"], permissions: { read: "allow" }, snapshots: { enabled: false },
    accounts: [{ id: "synthetic", provider: "openai", baseUrl: model.url, model: "fixture", apiKey: "fixture" }],
  })));
  const repo = join(dirs.home, "local");
  mkdirSync(repo);
  let core = await start(dirs);
  t.after(async () => { await core.close(); await model.close(); rmSync(dirs.home, { recursive: true, force: true }); });
  const restart = async () => { await core.close(); core = await start(dirs); };
  const a = (...args: Parameters<typeof core.first>) => core.first(...args);
  const b = (...args: Parameters<typeof core.second>) => core.second(...args);
  assert.equal((await a("/projects", "POST", { id: "default", primaryRepo: repo })).status, 201);
  const { id } = await (await a(sessions, "POST", { projectId: "default" })).json() as { id: string };
  const sid = sessions + "/" + id;
  const live = core.crane.agent("writer").memory.sessionPath(id);
  const receipt = core.crane.projects.trashPath("default");
  const archive = async () => {
    const bytes = readFileSync(live);
    const preview = await (await a(project + "/contents")).json();
    assert.equal(preview.count, 1);
    const remove = await a(project, "DELETE", undefined, preview.revision);
    assert.equal(remove.status, 200);
    const { trashRevision } = await remove.json();
    const manifest = readFileSync(receipt);
    const archived = join(dirs.home, "roles", "writer", "sessions-trash", id + "." + JSON.parse(manifest.toString()).generation + ".jsonl");
    const verify = async () => {
      assert.equal(existsSync(live), false);
      assert.equal(core.crane.hasSession("writer", id), false);
      assert.equal(core.crane.isRunning("writer", id), false);
      assert.deepEqual(readFileSync(archived), bytes);
      assert.deepEqual(readFileSync(receipt), manifest);
      const [row] = (await (await a("/project-trash")).json()).projects;
      assert.equal(row.revision, trashRevision);
      assert.equal(row.items[0].state, "pending");
    };
    const undo = async () => {
      const restored = await a(project + "/restore", "POST", {}, trashRevision);
      assert.equal(restored.status, 200);
      assert.equal((await restored.json()).restored.sessions, 1);
      assert.deepEqual(readFileSync(live), bytes);
    };
    await verify();
    return { verify, undo, archived, bytes };
  };
  return { a, b, id, sid, live, repo, receipt, restart, archive, model, crane: () => core.crane };
}

for (const op of ["queue", "mode", "messages", "switch-runtime", "compact"]) {
  test("late " + op + " cannot claim a deleted Code id before or after restart; a real Undo reopens it", async t => {
    const { b, sid, id, model, archive, restart, crane } = await fixture(t);
    const { verify, undo } = await archive();
    const route = op === "switch-runtime" ? "/threads/writer%2F" + id + "/" + op : sid + "/" + op;
    const data = { text: "follow-up", steer: false, mode: "plan", model: "fixture" };
    for (const reload of [false, true]) {
      if (reload) await restart();
      const late = await b(route, "POST", data);
      assert.equal(late.status, 410);
      assert.deepEqual(await late.json(), { error: "会话已删除" });
      assert.equal((await b("/worktrees/writer%2F" + id + "/checkpoints")).status, 200);
      assert.equal((await b(sid + "/events")).status, 410);
      assert.equal(model.requests.length, 0);
      await verify();
    }
    await undo();
    const allowed = await b(route, "POST", data);
    assert.equal(allowed.status, 200);
    if (op === "messages") assert.equal((await readSSE(allowed)).at(-1)?.status, "done");
    await crane().settle("writer", id);
    assert.equal(model.requests.length, ["queue", "messages"].includes(op) ? 1 : 0);
  });
}

test("acknowledged queue and mode changes are included; deleting an active turn is refused", async t => {
  const release = Promise.withResolvers<void>();
  const { a, b, sid, id, model, archive, crane, receipt } = await fixture(t, [{ waitFor: release.promise, text: "one" }, { text: "two" }]);
  const turn = crane().startTurn("writer", id, { text: "first" });
  try {
    assert.equal((await b(sid + "/mode", "POST", { mode: "plan" })).status, 200);
    const queue = await (await b(sid + "/queue", "POST", { text: "second", steer: false })).json();
    assert.equal(queue.queued, true);
    assert.equal((await a(project, "DELETE")).status, 409);
    assert.equal(existsSync(receipt), false);
  } finally { release.resolve(); }
  await turn.promise;
  await crane().settle("writer", id);
  assert.equal(model.requests.length, 2);
  const { undo } = await archive();
  await undo();
  assert.equal(crane().mode("writer", id), "plan");
  assert.deepEqual(crane().session("writer", id).all().filter(e => e.type === "user").map(e => e.text), ["first", "second"]);
});

test("the identical id of another role and repo-only default first use stay independent", async t => {
  const { b, id, repo, archive, crane, model } = await fixture(t);
  const path = "/roles/editor/sessions/" + id;
  const bind = async (key: string, projectId?: string) => {
    const response = await b("/worktrees/create", "POST", { threadKey: key, mode: "local", repoPath: repo, projectId });
    assert.equal(response.status, 201);
    return response.json();
  };
  assert.equal((await bind("editor/" + id)).projectScope, "repo-v1");
  assert.equal((await bind("writer/unstarted", "default")).projectScope, "project-v1");
  const before = crane().session("writer", "unstarted");
  const { verify, undo } = await archive();
  assert.throws(() => before.append({ type: "mode", mode: "ask" }), { status: 410 });
  assert.equal((await b(sessions + "/unstarted/queue", "POST", { text: "late" })).status, 410);
  const stream = await b(path + "/events");
  const events = readSSE(stream, undefined, e => e.type === "done");
  assert.equal((await b(path + "/mode", "POST", { mode: "plan" })).status, 200);
  assert.equal((await (await b(path + "/queue", "POST", { text: "hello" })).json()).started, true);
  const received = await events;
  assert.equal(received.at(-1).status, "done");
  assert.ok(received.some(e => e.type === "mode" && e.mode === "plan"));
  assert.equal(model.requests.length, 1);
  await verify();
  await undo();
});

test("a clean shutdown pauses accepted work; archived queue retry, withdrawal and cancel leave it recoverable", async t => {
  const release = Promise.withResolvers<void>();
  const { b, id, sid, archive, restart, crane } = await fixture(t, [{ waitFor: release.promise, text: "one" }, { text: "two" }]);
  const turn = crane().startTurn("writer", id, { text: "first" });
  turn.promise.catch(() => {});
  const queued = crane().enqueueMessage("writer", id, "saved", { steer: false });
  try { await restart(); } finally { release.resolve(); }
  const queue = sid + "/queue/" + queued.queueId;
  const { verify, undo } = await archive();
  await restart();
  for (const [path, method] of [[queue + "/retry", "POST"], [queue, "DELETE"], [sid + "/cancel", "POST"]]) {
    assert.equal((await b(path, method)).status, 410);
    assert.equal(crane().getQueue("writer", id)[0].status, "paused");
    await verify();
  }
  await undo();
  assert.equal((await (await b(queue + "/retry", "POST")).json()).started, true);
  await crane().settle("writer", id);
  assert.equal(crane().session("writer", id).latest("user")?.text, "saved");
  assert.deepEqual(crane().getQueue("writer", id), []);
});

for (const phase of ["deleted", "restored", "unrelated eviction"]) {
  test("an in-flight runtime switch respects its original owner: " + phase, async t => {
    const { b, id, live, archive, crane } = await fixture(t);
    const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    const diff = crane().worktrees.diff.bind(crane().worktrees);
    t.mock.method(crane().worktrees, "diff", async (cwd: string) => {
      entered.resolve(); await gate.promise; return diff(cwd);
    });
    const request = b("/threads/writer/" + id + "/switch-runtime", "POST", { model: "fixture" });
    let checked: Awaited<ReturnType<typeof archive>> | undefined;
    try {
      await Promise.race([entered.promise, request.then(r => assert.fail("unexpected early " + r.status))]);
      if (phase === "unrelated eviction") {
        for (let i = 0; i < 40; i++) crane().createSession("editor");
      } else {
        checked = await archive();
        if (phase === "restored") await checked.undo();
      }
    } finally { gate.resolve(); }
    assert.equal((await request).status, phase === "deleted" ? 410 : phase === "restored" ? 409 : 200);
    if (phase === "deleted") { await checked!.verify(); await checked!.undo(); }
    if (checked) assert.deepEqual(readFileSync(live), checked.bytes);
    else assert.equal(crane().session("writer", id).latest("handoff_compacted")?.toModel, "fixture");
  });
}

test("a manual summary cannot append after deletion or through the old handle after Undo", async t => {
  const { b, id, sid, live, archive, crane } = await fixture(t);
  const held = crane().session("writer", id);
  await crane().send("writer", id, "first");
  await crane().send("writer", id, "second");
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const pool = crane().agent("writer").pool, complete = pool.complete.bind(pool);
  t.mock.method(pool, "complete", async (...args: Parameters<typeof complete>) => {
    const result = await complete(...args);
    entered.resolve(); await gate.promise;
    return result;
  });
  const request = b(sid + "/compact", "POST", {});
  await Promise.race([entered.promise, request.then(r => assert.fail("unexpected early " + r.status))]);
  const { verify, undo, bytes } = await archive().finally(() => gate.resolve());
  assert.equal((await request).status, 410);
  assert.throws(() => crane().createSession("writer", id), { status: 410 });
  await verify();
  await undo();
  assert.throws(() => held.append({ type: "mode", mode: "plan" }), { status: 409 });
  assert.deepEqual(readFileSync(live), bytes);
});

test("session-linked rewind protects the workspace and transcript together, not unrelated sessions", async t => {
  const { a, b, repo, id, archive, receipt, crane } = await fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "note"), "first");
  git("add", ".");
  git("-c", "user.name=Synthetic", "-c", "user.email=test@example.test", "commit", "-qm", "base");
  const path = "/worktrees/writer%2F" + id + "/checkpoints";
  const { checkpoint } = await (await b(path, "POST", { label: "first" })).json();
  writeFileSync(join(repo, "note"), "later");
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const restore = crane().worktrees.restoreCheckpoint.bind(crane().worktrees);
  t.mock.method(crane().worktrees, "restoreCheckpoint", async (...args: Parameters<typeof restore>) => {
    entered.resolve(); await gate.promise; return restore(...args);
  });
  const data = { checkpointId: checkpoint.id };
  const request = b(path + "/restore", "POST", data);
  try {
    await Promise.race([entered.promise, request.then(r => assert.fail("unexpected early " + r.status))]);
    assert.equal((await a(project, "DELETE")).status, 409);
    assert.equal(existsSync(receipt), false);
    const other = crane().createSession("editor");
    assert.equal(crane().deleteSession("editor", other.id).ok, true);
  } finally { gate.resolve(); }
  assert.equal((await request).status, 200);
  assert.equal(readFileSync(join(repo, "note"), "utf8"), "first");
  assert.ok(crane().session("writer", id).latest("rewind"));
  const { verify, undo } = await archive();
  writeFileSync(join(repo, "note"), "keep");
  assert.equal((await b(path + "/restore", "POST", data)).status, 410);
  assert.equal((await b(path, "POST", {})).status, 410);
  assert.equal(readFileSync(join(repo, "note"), "utf8"), "keep");
  await verify();
  await undo();
});

test("rewind captures same-tick edits for undo and still refuses an active writer", async t => {
  const release = Promise.withResolvers<void>();
  const { b, repo, id, crane } = await fixture(t, [{ waitFor: release.promise, text: "done" }]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  const path = "/worktrees/writer%2F" + id + "/checkpoints";
  const note = join(repo, "note"), index = join(repo, ".git", "index");
  // Model a coarse filesystem: equal-length writes share the index's timestamp.
  const tick = 1_720_000_000;
  git("init", "-q", "-b", "main");
  git("config", "core.trustctime", "false");
  git("config", "core.checkStat", "minimal");
  writeFileSync(note, "first");
  utimesSync(note, tick, tick);
  git("add", "note");
  utimesSync(index, tick, tick);
  const staged = readFileSync(index);
  const { checkpoint } = await (await b(path, "POST", { label: "first" })).json();
  writeFileSync(note, "later");
  utimesSync(note, tick, tick);
  const restore = (checkpointId: string) => b(path + "/restore", "POST", { checkpointId });
  const response = await restore(checkpoint.id);
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  assert.equal(readFileSync(note, "utf8"), "first");
  assert.equal((await restore(result.undoCheckpoint.id)).status, 200);
  assert.equal(readFileSync(note, "utf8"), "later");
  assert.deepEqual(readFileSync(index), staged);
  const turn = crane().startTurn("writer", id, { text: "active" });
  try {
    const busy = await restore(checkpoint.id);
    assert.equal(busy.status, 409);
    assert.match((await busy.json()).error, /workspace is busy/);
    assert.equal(readFileSync(note, "utf8"), "later");
  } finally { release.resolve(); await turn.promise; }
});

test("a temporarily missing archive does not release the id on partial project recovery", async t => {
  const { a, b, id, sid, live, archive, restart, crane } = await fixture(t);
  const { archived } = await archive();
  const away = archived + ".away";
  renameSync(archived, away);
  const [row] = (await (await a("/project-trash")).json()).projects;
  const restore = await a(project + "/restore", "POST", {}, row.revision);
  assert.equal(restore.status, 200);
  assert.equal((await restore.json()).restored.sessions, 0);
  await restart();
  assert.equal((await b(sid + "/mode", "POST", { mode: "plan" })).status, 410);
  assert.equal(crane().hasSession("writer", id), false);
  assert.equal(existsSync(live), false);
  renameSync(away, archived);
});

test("a Core shutdown revokes a suspended writer even if its successor already reopened the home", async t => {
  const { id, live, restart, crane } = await fixture(t);
  const retired = crane();
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const diff = crane().worktrees.diff.bind(crane().worktrees);
  t.mock.method(crane().worktrees, "diff", async (cwd: string) => {
    entered.resolve(); await gate.promise; return diff(cwd);
  });
  const request = crane().switchThreadRuntime({ roleId: "writer", sessionId: id, model: "fixture" });
  await entered.promise;
  await restart();
  crane().setMode("writer", id, "plan");
  const current = readFileSync(live);
  assert.throws(() => retired.setMode("writer", id, "ask"), { status: 409 });
  gate.resolve();
  await assert.rejects(request, { status: 409 });
  assert.deepEqual(readFileSync(live), current);
});

test("a checked input spanning delete then Undo cannot target the restored session", async t => {
  const { b, sid, live, archive, model, crane } = await fixture(t);
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const input = crane().sessionInput.bind(crane());
  t.mock.method(crane(), "sessionInput", (role: string, id: string, read: () => Promise<unknown>) =>
    input(role, id, async () => {
      const body = await read();
      entered.resolve(); await gate.promise;
      return body;
    }));
  const late = b(sid + "/messages", "POST", { text: "held while decoding", mode: "plan" });
  await Promise.race([entered.promise, late.then(r => assert.fail("unexpected early " + r.status))]);
  const { undo, bytes } = await archive();
  await undo();
  gate.resolve();
  assert.equal((await late).status, 409);
  assert.deepEqual(readFileSync(live), bytes);
  assert.equal(model.requests.length, 0);
});

test("a deferred runtime switch cannot dispatch the old queue into a restored incarnation", async t => {
  const first = Promise.withResolvers<void>();
  const { b, id, live, archive, model, crane } = await fixture(t, [
    { waitFor: first.promise, text: "one" }, { tools: [{ name: "list_dir", args: { path: "." } }] }, { text: "two" },
  ]);
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const diff = crane().worktrees.diff.bind(crane().worktrees);
  t.mock.method(crane().worktrees, "diff", async (cwd: string) => {
    entered.resolve(); await gate.promise; return diff(cwd);
  });
  const turn = crane().startTurn("writer", id, { text: "first" });
  const queued = crane().enqueueMessage("writer", id, "held", { steer: true });
  const deferred = await b("/threads/writer/" + id + "/switch-runtime", "POST", { model: "fixture", deferIfRunning: true });
  assert.equal((await deferred.json()).deferred, true);
  first.resolve();
  await Promise.race([entered.promise, turn.promise.then(() => assert.fail("handoff not reached"))]);
  const { undo, bytes } = await archive();
  await undo();
  gate.resolve();
  await turn.promise;
  await crane().settle("writer", id);
  assert.equal(model.requests.length, 1);
  assert.deepEqual(readFileSync(live), bytes);
  const [remains] = crane().getQueue("writer", id);
  assert.equal(remains.status, "paused");
  assert.equal(remains.id, queued.queueId);
  assert.equal(remains.steer, true);
  await crane().switchThreadRuntime({ roleId: "writer", sessionId: id, runtime: "agent" });
  await crane().send("writer", id, "fresh work");
  assert.equal(model.requests.length, 3);
  assert.equal(crane().session("writer", id).latest("user")?.text, "fresh work");
  assert.equal(crane().getQueue("writer", id)[0]?.id, remains.id);
  assert.equal(crane().retryQueued("writer", id, remains.id).started, true);
  await crane().settle("writer", id);
  assert.equal(model.requests.length, 4);
});

test("the implicit first event cannot publish a second event through a just-retired handle", async t => {
  const { crane } = await fixture(t);
  const first = crane().session("writer", "new");
  first.subscribe(e => {
    if (e.type === "session_start") crane().deleteSession("writer", "new");
  });
  assert.throws(() => first.append({ type: "mode", mode: "ask" }), { status: 410 });
  assert.equal(crane().hasSession("writer", "new"), false);
  assert.equal(first.lastId, 1);
  assert.equal(crane().agent("writer").memory.wasTrashed("new"), true);
});

for (const state of ["subscribed", "cold"]) {
  test("a " + state + " direct binding with no file cannot publish across delete → Undo", async t => {
    const { b, repo, archive, crane } = await fixture(t);
    const id = "empty", route = sessions + "/" + id;
    const request = { threadKey: "writer/" + id, projectId: "default", mode: "local", repoPath: repo };
    assert.equal((await b("/worktrees/create", "POST", request)).status, 201);
    const stream = state === "subscribed" ? await b(route + "/events") : undefined;
    assert.equal(crane().hasSession("writer", id), !!stream);
    const old = stream ? crane().session("writer", id) : undefined;
    const pending = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const input = crane().sessionInput.bind(crane());
    t.mock.method(crane(), "sessionInput", (role: string, sessionId: string, read: () => Promise<unknown>) =>
      input(role, sessionId, async () => {
        const body = await read();
        pending.resolve(); await gate.promise;
        return body;
      }), { times: 1 });
    const late = b(route + "/mode", "POST", { mode: "plan" });
    try {
      await Promise.race([pending.promise, late.then(r => assert.fail("unexpected early " + r.status))]);
      const { undo } = await archive();
      await undo();
    } finally { gate.resolve(); await stream?.body?.cancel(); }
    assert.equal((await late).status, 409);
    if (old) assert.throws(() => old.append({ type: "mode", mode: "plan" }), { status: 409 });
    assert.equal(existsSync(crane().agent("writer").memory.sessionPath(id)), false);
    assert.equal((await b(route + "/mode", "POST", { mode: "ask" })).status, 200);
    assert.deepEqual(crane().session("writer", id).all().map(e => e.type), ["session_start", "mode"]);
  });
}

test("reusing a project id does not transfer an empty binding; fresh registered sessions work", async t => {
  const { a, b, repo, archive, restart } = await fixture(t);
  const request = { threadKey: "writer/empty", projectId: "default", mode: "local", repoPath: repo };
  assert.equal((await b("/worktrees/create", "POST", request)).status, 201);
  const { archived, bytes } = await archive();
  assert.equal((await a("/projects", "POST", { id: "default", primaryRepo: repo })).status, 201);
  await restart();
  assert.equal((await b(sessions + "/empty/mode", "POST", { mode: "ask" })).status, 409);
  const fresh = await a(sessions, "POST", { projectId: "default" });
  assert.equal(fresh.status, 200);
  const { id } = await fresh.json();
  assert.equal((await b(sessions + "/" + id + "/mode", "POST", { mode: "ask" })).status, 200);
  assert.deepEqual(readFileSync(archived), bytes);
});
