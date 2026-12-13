// Synthetic owner, public Core routes, real session files. Damage controls only touch the test home.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const project = "/projects/p", restore = project + "/restore", detached = restore + "-detached";
const title = "配套记录";
async function fixture(t: TestContext, empty = false) {
  const dirs = tempHome([{ id: "writer", name: "writer", persona: "fixture", runtime: "chat", tools: [],
    snapshots: { enabled: false }, accounts: [{ id: "local", provider: "openai", model: "test", apiKey: "test-only" }] }]);
  const { home } = dirs, repo = join(home, "repo");
  mkdirSync(repo);
  const start = async () => {
    const crane = new Crane(dirs);
    const { port, devices, server } = await startServer(crane, { port: 0, channels: false, automations: false });
    const owner = devices.create("fixture");
    const request = async (path: string, method = "GET", revision?: string, data?: unknown, device = owner) => {
      const res = await fetch("http://127.0.0.1:" + port + "/api" + path, {
        method, headers: { authorization: "Bearer " + device.token, "content-type": "application/json", ...(revision && { "if-match": '"' + revision + '"' }) },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      return { status: res.status, body: await res.json() };
    };
    return { crane, request, devices, close: async () => {
      await crane.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    } };
  };
  let core = await start();
  const api = (...args: Parameters<typeof core.request>) => core.request(...args);
  const restart = async () => { await core.close(); core = await start(); };
  t.after(async () => { await core.close(); rmSync(home, { recursive: true, force: true }); });
  assert.equal((await api("/projects", "POST", undefined, { id: "p", primaryRepo: repo })).status, 201);
  const { id } = (await api("/roles/writer/sessions", "POST", undefined, { projectId: "p" })).body;
  const key = "writer/" + id, memory = core.crane.agent("writer").memory;
  const live = memory.sessionPath(id), out = memory.outDir(id), prefix = readFileSync(live);
  assert.equal(JSON.parse(prefix.toString()).type, "session_start");
  if (!empty) {
    const session = core.crane.session("writer", id);
    session.append({ type: "user", text: "private fixture " + "测".repeat(24000) });
    session.append({ type: "assistant", text: "reply" });
    session.append({ type: "done", text: "reply", status: "done" });
    mkdirSync(out);
    writeFileSync(join(out, "sample.txt"), "original");
  }
  core.crane.renameSession("writer", id, title);
  const bytes = readFileSync(live), receipt = core.crane.projects.trashPath("p");
  const list = async () => (await api("/project-trash")).body.projects[0];
  const archive = async () => {
    const revision = (await api(project + "/contents")).body.revision;
    const result = await api(project, "DELETE", revision);
    assert.equal(result.status, 200);
    const original = readFileSync(receipt), manifest = JSON.parse(original.toString());
    const src = join(memory.dir, "sessions-trash", id + "." + manifest.generation);
    assert.deepEqual(readFileSync(src + ".jsonl"), bytes);
    assert.equal(manifest.code[0].witness.logSha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(manifest.code[0].witness.outputSha256 === null, empty);
    const row = await list();
    assert.equal(row.revision, result.body.trashRevision);
    assert.deepEqual(row.items.find((i: { kind: string }) => i.kind === "code"), { kind: "code", title, state: "pending" });
    assert.doesNotMatch(JSON.stringify(row), /private fixture|Sha256|witness|sample.txt|sessions-trash/);
    return { log: src + ".jsonl", outputs: src + ".out", original, revision: row.revision };
  };
  return { api, restart, list, archive, home, id, key, memory, live, out, prefix, bytes, receipt,
    crane: () => core.crane, secondClient: () => core.devices.create("fixture-second") };
}

test("Code: a header-only session is verifiably empty, including legacy requests without If-Match", async t => {
  const { api, restart, live, bytes, archive, list } = await fixture(t, true);
  for (const guarded of [false, true]) {
    const { revision } = await archive();
    await restart();
    const result = await api(restore, "POST", guarded ? revision : undefined);
    assert.equal(result.status, 200);
    assert.equal(result.body.restored.sessions, 1);
    assert.equal(result.body.missing, undefined);
    assert.deepEqual(readFileSync(live), bytes);
    assert.equal(await list(), undefined);
  }
});

test("Code: a missing log, valid prefix, changed bytes or lost output invalidates Undo; exact repair works", async t => {
  const { api, restart, list, archive, live, out, prefix, bytes, receipt, home } = await fixture(t);
  const { log, outputs, original, revision } = await archive();
  const held = join(home, "held");
  const stale = async (history: string) => {
    const row = await list();
    assert.deepEqual(row.items, [{ kind: "code", title, state: "unavailable", history }]);
    assert.notEqual(row.revision, revision);
    const blocked = await api(restore, "POST", revision);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "project_trash_changed");
    assert.equal((await api(restore, "POST")).status, 409);
    assert.equal((await api(project + "/contents")).status, 404);
    assert.deepEqual(await list(), row);
    assert.deepEqual(readFileSync(receipt), original);
    assert.ok(!existsSync(live) && !existsSync(out));
    return row.revision;
  };
  renameSync(log, held);
  const missing = await stale("missing");
  for (const damage of [prefix, Buffer.alloc(0), bytes.subarray(0, -4), Buffer.from(bytes.toString().replace("reply", "other"))]) {
    writeFileSync(log, damage);
    assert.notEqual(await stale("changed"), missing);
    assert.deepEqual(readFileSync(log), damage);
  }
  rmSync(log);
  mkdirSync(log);
  await stale("changed");
  rmSync(log, { recursive: true });
  renameSync(held, log);
  renameSync(outputs, held);
  await stale("missing");
  renameSync(held, outputs);
  writeFileSync(join(outputs, "sample.txt"), "modified");
  const changed = await stale("changed");
  await restart();
  assert.equal((await list()).revision, changed);
  writeFileSync(join(outputs, "sample.txt"), "original");
  assert.equal((await api(restore, "POST", changed)).status, 409);
  assert.equal((await list()).revision, revision);
  assert.equal((await api(restore, "POST", revision)).body.restored.sessions, 1);
  await restart();
  assert.deepEqual(readFileSync(live), bytes);
  assert.equal(readFileSync(join(out, "sample.txt"), "utf8"), "original");
  assert.equal((await api(restore, "POST", revision)).status, 409);
  assert.equal((await api(restore, "POST")).status, 404);
});

test("Code: damaged live history fails preflight before any receipt, Room or session move", async t => {
  const { crane, api, live, bytes, prefix, receipt } = await fixture(t);
  const room = crane().rooms.create(["writer"], "Keep", { projectId: "p" });
  const revision = (await api(project + "/contents")).body.revision;
  for (const damage of [prefix, Buffer.alloc(0), Buffer.concat([bytes, Buffer.from('{"id":')]), Buffer.from(bytes.toString().replace('"text":"reply"', '"text":null'))]) {
    writeFileSync(live, damage);
    assert.equal((await api(project, "DELETE", revision)).status, 409);
    assert.equal(existsSync(receipt), false);
    assert.deepEqual(readFileSync(live), damage);
    assert.equal(crane().rooms.get(room.id).projectId, "p");
  }
  writeFileSync(live, bytes);
  assert.equal((await api(project, "DELETE", revision)).status, 200);
});

for (const when of ["review", "move", "destination"]) {
  test("Code: " + when + " loss stays a named omission, without committing title, outputs or project association", async t => {
    const { crane, api, archive, list, restart, home, memory, key, id, live, out, prefix, bytes } = await fixture(t);
    const binding = crane().worktrees.getBinding(key);
    crane().rooms.create(["writer"], "Keep", { projectId: "p" });
    const { log, outputs, original } = await archive();
    if (when === "review") writeFileSync(log, prefix);
    if (when === "move") {
      const move = memory.restoreSession.bind(memory);
      t.mock.method(memory, "restoreSession", (...args: Parameters<typeof move>) => { writeFileSync(log, prefix); return move(...args); });
    }
    if (when === "destination") {
      const set = memory.setSessionTitle.bind(memory);
      t.mock.method(memory, "setSessionTitle", (sid: string, value: string) => {
        const result = set(sid, value);
        if (value === title) writeFileSync(live, prefix);
        return result;
      });
    }
    const row = await list();
    assert.equal(row.items[1].state, when === "review" ? "unavailable" : "pending");
    const result = await api(restore, "POST", row.revision);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.restored, { rooms: 1, sessions: 0, botSessions: 0 });
    assert.deepEqual(result.body.missing, [title]);
    const dir = join(home, "state", "project-restore-missing");
    assert.deepEqual(readFileSync(join(dir, readdirSync(dir)[0])), original);
    await restart();
    const partial = await list();
    assert.equal(partial.state, "partial");
    assert.deepEqual(partial.items, [{ kind: "code", title, state: "unavailable", history: "changed" }]);
    assert.ok(!existsSync(live) && !existsSync(out));
    assert.deepEqual(readFileSync(log), prefix);
    assert.equal(readFileSync(join(outputs, "sample.txt"), "utf8"), "original");
    assert.equal(memory.sessionTitles()[id], undefined);
    assert.deepEqual(crane().worktrees.getBinding(key), binding);
    assert.equal((await api(restore, "POST", row.revision)).status, 409);
    writeFileSync(log, bytes);
    assert.equal((await list()).items[0].canRestoreDetached, undefined);
    assert.equal((await api(detached, "POST", (await list()).revision, { index: 0 })).status, 409);
    assert.equal((await api(project + "/contents")).body.sessions.length, 0);
  });
}

test("Code: detached review, final move and on-disk omission index all require the same witnessed bytes", async t => {
  const { api, archive, list, restart, id, live, bytes, prefix, memory, home, out } = await fixture(t);
  const { log, outputs } = await archive();
  assert.equal((await api("/worktrees/writer%2F" + id, "DELETE")).status, 200);
  assert.deepEqual((await api(restore, "POST", (await list()).revision)).body.missing, [title]);
  const partial = await list();
  assert.equal(partial.items[0].canRestoreDetached, true);
  const recover = () => api(detached, "POST", partial.revision, { index: 0 });
  const dir = join(home, "state", "project-restore-index"), index = join(dir, readdirSync(dir)[0]);
  const before = readFileSync(index);
  writeFileSync(log, prefix);
  assert.equal((await recover()).status, 409);
  assert.equal((await list()).items[0].canRestoreDetached, undefined);
  writeFileSync(log, bytes);
  const set = memory.setSessionTitle.bind(memory);
  t.mock.method(memory, "setSessionTitle", (sid: string, value: string) => {
    const result = set(sid, value);
    if (value === title) writeFileSync(live, prefix);
    return result;
  });
  assert.equal((await recover()).status, 409);
  assert.ok(!existsSync(live) && !existsSync(out));
  assert.deepEqual(readFileSync(log), prefix);
  assert.equal(readFileSync(join(outputs, "sample.txt"), "utf8"), "original");
  assert.deepEqual(readFileSync(index), before);
  assert.equal(memory.sessionTitles()[id], undefined);
  await restart();
  writeFileSync(log, bytes);
  assert.equal((await recover()).status, 200);
  assert.equal((await recover()).status, 409);
  assert.deepEqual(readFileSync(live), bytes);
  assert.equal((await api(project + "/contents")).body.sessions.length, 0);
});

test("Code: pre-witness v2 receipts cannot prove completeness from a generation, plausible history or binding", async t => {
  const { api, archive, list, restart, id, live, bytes, receipt, prefix } = await fixture(t);
  const { log, original, revision } = await archive();
  const old = JSON.parse(original.toString());
  delete old.code[0].witness;
  writeFileSync(receipt, JSON.stringify(old));
  await restart();
  const row = await list();
  assert.equal(row.state, "legacy");
  assert.deepEqual(row.items, [{ kind: "code", title, state: "unverified", history: "unverified" }]);
  assert.equal((await api(restore, "POST", revision)).status, 409);
  assert.equal((await api(restore, "POST")).body.code, "project_restore_review_required");
  writeFileSync(log, prefix);
  assert.deepEqual(await list(), row);
  assert.deepEqual((await api(restore, "POST", row.revision)).body.missing, [title]);
  writeFileSync(log, bytes);
  assert.equal((await api("/worktrees/writer%2F" + id, "DELETE")).status, 200);
  const partial = await list();
  assert.deepEqual(partial.items, row.items);
  assert.equal((await api(detached, "POST", partial.revision, { index: 0 })).status, 409);
  assert.ok(!existsSync(live));
  assert.deepEqual(readFileSync(log), bytes);
});

test("Code: a newer live title, output or log is never overwritten by an archive", async t => {
  const { api, archive, list, memory, id, bytes, live, out, receipt } = await fixture(t);
  const { log, original, revision } = await archive();
  memory.setSessionTitle(id, "Newer");
  assert.equal((await api(restore, "POST", revision)).status, 409);
  assert.equal(memory.sessionTitles()[id], "Newer");
  memory.setSessionTitle(id, "");
  mkdirSync(out);
  writeFileSync(join(out, "sample.txt"), "newer file");
  assert.equal((await api(restore, "POST", revision)).status, 409);
  assert.equal(readFileSync(join(out, "sample.txt"), "utf8"), "newer file");
  const newer = Buffer.from(bytes.toString().replace("reply", "newer"));
  writeFileSync(live, newer);
  assert.deepEqual((await list()).items, [{ kind: "code", title, state: "active" }]);
  assert.equal((await api(restore, "POST", revision)).status, 409);
  assert.deepEqual(readFileSync(live), newer);
  assert.deepEqual(readFileSync(log), bytes);
  assert.deepEqual(readFileSync(receipt), original);
});

test("Code: an interrupted detached index update rolls back the session and keeps the omission retryable", async t => {
  const { api, archive, list, restart, id, live, bytes, memory, home, out } = await fixture(t);
  const { log, outputs } = await archive();
  assert.equal((await api("/worktrees/writer%2F" + id, "DELETE")).status, 200);
  assert.deepEqual((await api(restore, "POST", (await list()).revision)).body.missing, [title]);
  const partial = await list();
  const recover = () => api(detached, "POST", partial.revision, { index: 0 });
  const dir = join(home, "state", "project-restore-index"), held = join(home, "held-index");
  const index = join(dir, readdirSync(dir)[0]), before = readFileSync(index);
  const set = memory.setSessionTitle.bind(memory);
  t.mock.method(memory, "setSessionTitle", (sid: string, value: string) => {
    const result = set(sid, value);
    if (value === title) renameSync(dir, held);
    return result;
  });
  const failed = await recover();
  assert.equal(failed.status, 500);
  assert.equal(JSON.stringify(failed.body).includes(home), false);
  assert.ok(!existsSync(live) && !existsSync(out));
  assert.deepEqual(readFileSync(log), bytes);
  assert.equal(readFileSync(join(outputs, "sample.txt"), "utf8"), "original");
  assert.equal(memory.sessionTitles()[id], undefined);
  renameSync(held, dir);
  assert.deepEqual(readFileSync(index), before);
  await restart();
  assert.deepEqual(await list(), partial);
  assert.equal((await recover()).status, 200);
  assert.deepEqual(readFileSync(live), bytes);
});

const bound = restore + "-bound";
async function omittedBound(t: TestContext, beforeProof = false) {
  const f = await fixture(t);
  const { log, outputs, original } = await f.archive();
  if (beforeProof) {
    const m = JSON.parse(original.toString());
    delete m.code[0].bindingSha256;
    writeFileSync(f.receipt, JSON.stringify(m));
  }
  const prior = readFileSync(f.receipt);
  renameSync(log, log + ".held");
  const absent = await f.list();
  assert.equal(absent.items[0].history, "missing");
  const result = await f.api(restore, "POST", absent.revision);
  assert.equal(result.status, 200);
  assert.equal(result.body.restored.sessions, 0);
  assert.deepEqual(result.body.missing, [title]);
  const missing = await f.list();
  assert.equal(missing.state, "partial");
  assert.equal(missing.items[0].canRestoreBound, undefined);
  assert.equal((await f.api(bound, "POST", missing.revision, { index: 0 })).status, 409);
  const dir = join(f.home, "state", "project-restore-missing");
  const file = readdirSync(dir)[0], saved = join(dir, file), idx = join(f.home, "state", "project-restore-index", file);
  assert.deepEqual(readFileSync(saved), prior);
  renameSync(log + ".held", log);
  return { ...f, log, outputs, missing, saved, prior, idx, row: await f.list() };
}

test("Code: only a new explicit decision restores the verified omission to its retained binding, once across restart", async t => {
  const { api, restart, list, log, live, out, id, bytes, saved, prior, missing, row, key, crane, home, secondClient } = await omittedBound(t);
  const files = ["projects.json", "worktrees.json"].map(name => join(home, name));
  const preserved = files.map(file => readFileSync(file)), binding = crane().worktrees.getBinding(key);
  assert.deepEqual(row.items, [{ kind: "code", title, state: "bound", canRestoreBound: true }]);
  assert.equal(row.targetName, row.name);
  assert.doesNotMatch(JSON.stringify(row), /private fixture|Sha256|witness|sample.txt|sessions-trash|restoredFrom|worktreePath/);
  assert.doesNotMatch(JSON.stringify((await api("/projects")).body), /restoredFrom|generation/);
  const submit = (revision?: string, index: unknown = 0) => api(bound, "POST", revision, { index });
  for (const invalid of [undefined, missing.revision, "*"]) assert.equal((await submit(invalid)).status, 409);
  for (const index of [null, -1, 1, "0"]) assert.equal((await submit(row.revision, index)).status, 409);
  for (const wrong of [restore, detached, restore + "-room"]) assert.equal((await api(wrong, "POST", row.revision, { index: 0 })).status, 409);
  await crane().projects.withBindingChange("p", async () => {
    assert.equal((await submit(row.revision)).body.code, "project_mutation_in_progress");
  });
  assert.deepEqual(await list(), row);
  assert.deepEqual(readFileSync(log), bytes);
  assert.equal(existsSync(live), false);
  const before = await api(project + "/contents");
  assert.equal(before.body.count, 0);
  await restart();
  assert.deepEqual(await list(), row);
  const other = secondClient();
  const replies = await Promise.all([submit(row.revision), api(bound, "POST", row.revision, { index: 0 }, other)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(replies.find(r => r.status === 200)!.body, { ok: true, projectId: "p", roleId: "writer", sessionId: id });
  assert.equal((await api(project, "DELETE", before.body.revision)).body.code, "project_contents_changed");
  await restart();
  assert.equal((await submit(row.revision)).status, 409);
  assert.equal(await list(), undefined);
  assert.deepEqual((await api(project + "/contents")).body.sessions, [{ role: "writer", id, title }]);
  assert.deepEqual(readFileSync(live), bytes);
  assert.equal(readFileSync(join(out, "sample.txt"), "utf8"), "original");
  assert.equal(existsSync(log), false);
  assert.deepEqual(readFileSync(saved), prior);
  assert.deepEqual(crane().worktrees.getBinding(key), binding);
  assert.deepEqual(files.map(file => readFileSync(file)), preserved);
});

test("Code: stale destination, missing outputs, changed transcript or a newer live title invalidate retained recovery", async t => {
  const { api, restart, list, log, outputs, row, memory, id, bytes, prefix, live, idx, out } = await omittedBound(t);
  const before = readFileSync(idx), file = join(outputs, "sample.txt");
  const submit = (rev = row.revision) => api(bound, "POST", rev, { index: 0 });
  writeFileSync(log, prefix);
  assert.equal((await list()).items[0].history, "changed");
  assert.equal((await submit()).status, 409);
  writeFileSync(log, bytes);
  renameSync(outputs, outputs + ".held");
  assert.equal((await list()).items[0].history, "missing");
  assert.equal((await submit()).status, 409);
  renameSync(outputs + ".held", outputs);
  writeFileSync(file, "modified");
  assert.equal((await submit()).status, 409);
  writeFileSync(file, "original");
  memory.setSessionTitle(id, "Newer");
  assert.equal((await submit()).status, 409);
  assert.equal(memory.sessionTitles()[id], "Newer");
  memory.setSessionTitle(id, "");
  mkdirSync(out);
  assert.equal((await submit()).status, 409);
  renameSync(out, out + ".held");
  assert.deepEqual(await list(), row);
  assert.equal((await api(project, "PATCH", undefined, { name: "新名字" })).status, 200);
  const renamed = await list();
  assert.equal(renamed.targetName, "新名字");
  assert.notEqual(renamed.revision, row.revision);
  assert.equal((await submit()).status, 409);
  assert.deepEqual(readFileSync(idx), before);
  assert.equal(existsSync(live), false);
  assert.deepEqual(readFileSync(log), bytes);
  await restart();
  assert.deepEqual(await list(), renamed);
  assert.equal((await submit(renamed.revision)).status, 200);
});

test("Code: a recycled project ID, name, repo and timestamp cannot inherit another restore's authority", async t => {
  t.mock.method(Date, "now", () => 1724040000000);
  const { api, restart, list, log, row, live, bytes, idx } = await omittedBound(t);
  const config = (await api("/projects")).body, index = readFileSync(idx);
  assert.equal((await api(project, "DELETE")).status, 200);
  assert.equal((await api(restore, "POST")).status, 200);
  await restart();
  assert.deepEqual((await api("/projects")).body, config);
  const replacement = await list();
  assert.deepEqual(replacement.items, [{ kind: "code", title, state: "bound" }]);
  assert.equal(replacement.targetName, undefined);
  for (const rev of [row.revision, replacement.revision]) {
    assert.equal((await api(bound, "POST", rev, { index: 0 })).status, 409);
  }
  assert.equal(existsSync(live), false);
  assert.deepEqual(readFileSync(idx), index);
  assert.deepEqual(readFileSync(log), bytes);
});

for (const fault of ["old receipt", "old project", "changed binding", "unscoped binding"]) {
  test("Code: no retained restoration with " + fault + " after upgrade", async t => {
    const { api, restart, list, log, row, key, home, live, bytes } = await omittedBound(t, fault === "old receipt");
    const path = join(home, fault === "old project" ? "projects.json" : "worktrees.json");
    if (fault !== "old receipt") {
      const state = JSON.parse(readFileSync(path, "utf8"));
      if (fault === "old project") delete state.projects[0].restoredFrom;
      else if (fault === "changed binding") state.bindings[key].branch += "-changed";
      else delete state.bindings[key].projectScope;
      writeFileSync(path, JSON.stringify(state));
    }
    await restart();
    const partial = await list();
    assert.deepEqual(partial.items, [{ kind: "code", title, state: "bound" }]);
    for (const rev of [row.revision, partial.revision]) {
      assert.equal((await api(bound, "POST", rev, { index: 0 })).status, 409);
      assert.equal((await api(detached, "POST", rev, { index: 0 })).status, 409);
    }
    assert.equal(existsSync(live), false);
    assert.deepEqual(readFileSync(log), bytes);
  });
}

test("Code: an interrupted retained recovery rolls back title, log and outputs without consuming the omission", async t => {
  const { api, restart, list, log, live, out, outputs, row, idx, memory, id, bytes } = await omittedBound(t);
  const set = memory.setSessionTitle.bind(memory);
  const original = readFileSync(idx);
  t.mock.method(memory, "setSessionTitle", (sid: string, value: string) => {
    const result = set(sid, value);
    if (value === title) renameSync(idx, idx + ".held");
    return result;
  });
  const recover = () => api(bound, "POST", row.revision, { index: 0 });
  assert.equal((await recover()).status, 409);
  assert.equal(existsSync(live) || existsSync(out) || existsSync(idx), false);
  assert.deepEqual(readFileSync(log), bytes);
  assert.equal(readFileSync(join(outputs, "sample.txt"), "utf8"), "original");
  assert.equal(memory.sessionTitles()[id], undefined);
  renameSync(idx + ".held", idx);
  assert.deepEqual(readFileSync(idx), original);
  await restart();
  assert.deepEqual(await list(), row);
  assert.equal((await recover()).status, 200);
});

test("Code: a separate Room choice shifts the omission list; only a fresh review can restore the remaining bound item", async t => {
  const { api, archive, live, home, crane, list, restart, bytes } = await fixture(t);
  const room = crane().rooms.create(["writer"], "出行群", { projectId: "p" });
  const { log } = await archive();
  const meta = join(home, "rooms-trash", room.id + ".json");
  for (const f of [log, meta]) renameSync(f, f + ".held");
  assert.deepEqual((await api(restore, "POST", (await list()).revision)).body.missing, ["出行群", title]);
  for (const f of [log, meta]) renameSync(f + ".held", f);
  await restart();
  const row = await list();
  assert.deepEqual(row.items, [
    { kind: "room", title: "出行群", state: "separate", canRestoreRoom: true },
    { kind: "code", title, state: "bound", canRestoreBound: true },
  ]);
  assert.equal((await api(bound, "POST", row.revision, { index: 0 })).status, 409);
  assert.equal((await api(restore + "-room", "POST", row.revision, { index: 1 })).status, 409);
  assert.equal((await api(restore + "-room", "POST", row.revision, { index: 0 })).status, 200);
  const next = await list();
  assert.deepEqual(next.items, [row.items[1]]);
  assert.notEqual(next.revision, row.revision);
  for (const index of [0, 1]) assert.equal((await api(bound, "POST", row.revision, { index })).status, 409);
  assert.equal(existsSync(live), false);
  assert.equal((await api(bound, "POST", next.revision, { index: 0 })).status, 200);
  await restart();
  assert.deepEqual(readFileSync(live), bytes);
  assert.equal(crane().rooms.get(room.id).projectId, undefined);
  assert.equal((await api(project + "/contents")).body.count, 1);
  assert.equal(await list(), undefined);
});

test("Code: a newer live log wins even when the exact archived bytes and binding still exist", async t => {
  const { api, log, live, row, list, restart, bytes, idx } = await omittedBound(t);
  const current = Buffer.from(bytes.toString().replace("reply", "other"));
  const index = readFileSync(idx);
  writeFileSync(live, current);
  await restart();
  const active = await list();
  assert.deepEqual(active.items, [{ kind: "code", title, state: "active" }]);
  for (const revision of [row.revision, active.revision]) {
    assert.equal((await api(bound, "POST", revision, { index: 0 })).status, 409);
  }
  assert.deepEqual(readFileSync(live), current);
  assert.deepEqual(readFileSync(log), bytes);
  assert.deepEqual(readFileSync(idx), index);
});
