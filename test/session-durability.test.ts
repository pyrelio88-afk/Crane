import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionLog, type AnyEvent } from "../src/session.ts";

const header = { type: "session_start", v: 2, roleId: "r", id: 1, ts: 1, turn: 0 };
const user = { type: "user", text: "hello", id: 2, ts: 1, turn: 1 };
const jsonl = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), "crane-session-durability-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "session.jsonl");
  const backups = () => fs.readdirSync(dir).filter((name) => name.startsWith("session.jsonl.corrupt-")).map((name) => join(dir, name));
  return { dir, path, backups };
}

function mockFs(t: TestContext, name: "appendFileSync" | "writeFileSync" | "renameSync" | "fsyncSync", impl: (...args: any[]) => any) {
  const spy = t.mock.method(fs, name, impl);
  syncBuiltinESMExports();
  const restore = () => { spy.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

function assertCorrupt(path: string) {
  assert.throws(() => new SessionLog(path, "r"), (error: Error) => {
    assert.equal(error.message, "Session log is corrupt; refusing to load.");
    assert.equal(error.cause, undefined, "no parser error or record contents escape");
    return true;
  });
}

test("cursor replay finds only newer events across gaps in a durable log", (t) => {
  const { path } = fixture(t);
  const done = { id: 45, type: "done", text: "settled", status: "done", ts: 1, turn: 1 };
  fs.writeFileSync(path, jsonl([header, { ...user, id: 20 }, done]));
  const log = new SessionLog(path, "r");
  assert.deepEqual(log.since(0).map((event) => event.id), [1, 20, 45]);
  assert.deepEqual(log.since(14).map((event) => event.id), [20, 45]);
  assert.deepEqual(log.since(20).map((event) => event.id), [45]);
  assert.deepEqual(log.since(45), []);
  assert.deepEqual(log.since(46), []);
  assert.deepEqual(log.since(NaN), []);
});

test("torn UTF-8 tail is backed up byte-for-byte, repaired, appended and reloaded with tool history intact", (t) => {
  const { path, backups } = fixture(t);
  const call = { id: "c1", name: "bash", args: { command: "fixture" } };
  const prefix = jsonl([header, user,
    { type: "assistant", text: "checking", toolCalls: [call], id: 3, ts: 1, turn: 1 },
    { type: "tool_call", call, risk: "low", id: 4, ts: 1, turn: 1 },
  ]);
  const original = Buffer.concat([Buffer.from(prefix + '{"id":5,"type":"tool_result","output":"'), Buffer.from([0xe4, 0xbd])]);
  fs.writeFileSync(path, original);
  const log = new SessionLog(path, "r");
  assert.equal(log.lastId, 4);
  assert.equal(log.turn, 1);
  assert.deepEqual(log.all()[0], header);
  assert.deepEqual(log.openTurn()?.pendingCalls, [call]);
  assert.equal(fs.readFileSync(path, "utf8"), prefix);
  const firstBackup = backups()[0];
  assert.equal(backups().length, 1);
  assert.deepEqual(fs.readFileSync(firstBackup), original);
  const result = log.append({ type: "tool_result", callId: "c1", name: "bash", output: "ok", ok: true });
  assert.equal(result.id, 5);
  const reloaded = new SessionLog(path, "r");
  assert.deepEqual(reloaded.all(), log.all());
  assert.deepEqual(reloaded.messages().map((m) => m.content), ["hello", "checking", "ok"]);

  fs.appendFileSync(path, '{"id":6');
  const secondOriginal = fs.readFileSync(path);
  new SessionLog(path, "r").append({ type: "done", text: "ok", status: "done" });
  assert.equal(backups().length, 2);
  assert.deepEqual(fs.readFileSync(firstBackup), original, "an earlier backup is never overwritten");
  assert.deepEqual(fs.readFileSync(backups().find((p) => p !== firstBackup)!), secondOriginal);
  assert.deepEqual(new SessionLog(path, "r").all().map((e) => e.id), [1, 2, 3, 4, 5, 6]);
});

test("valid unterminated final JSON is retained and durably newline-normalized before append", (t) => {
  const { path, backups } = fixture(t);
  const original = JSON.stringify(header) + "\r\n" + JSON.stringify({ ...user, text: "你好" });
  fs.writeFileSync(path, original);
  const realAppend = fs.appendFileSync;
  const writes: string[] = [];
  mockFs(t, "appendFileSync", (file, data, options) => {
    assert.equal(options.flush, true);
    writes.push(data);
    return realAppend(file, data, options);
  });
  const log = new SessionLog(path, "r");
  assert.equal(fs.readFileSync(path, "utf8"), original + "\n");
  assert.deepEqual(writes, ["\n"]);
  assert.deepEqual(backups(), []);
  assert.equal(log.append({ type: "assistant", text: "answer" }).id, 3);
  assert.deepEqual(new SessionLog(path, "r").all(), log.all());
  assert.ok(fs.readFileSync(path, "utf8").startsWith(original + "\n"));
});

test("completed or middle corrupt records fail closed without rewriting or backing up", async (t) => {
  const secret = "synthetic-private-record-do-not-echo";
  const prefix = jsonl([header, user]);
  const cases = [
    prefix + `{"text":"${secret}"\n`,
    jsonl([header]) + secret + "\n" + jsonl([user]),
    prefix + secret + '\n{"id":3',
    prefix + JSON.stringify({ text: secret }) + "\n",
    prefix + JSON.stringify({ text: secret }),
    Buffer.concat([Buffer.from(prefix + '{"id":3,"turn":1,"type":"assistant","text":"'), Buffer.from([0xff]), Buffer.from('"}\n')]),
  ];
  for (const [i, original] of cases.entries()) await t.test(`corrupt record ${i}`, (t) => {
    const { path, dir } = fixture(t);
    fs.writeFileSync(path, original);
    assertCorrupt(path);
    assert.deepEqual(fs.readFileSync(path), Buffer.from(original));
    assert.deepEqual(fs.readdirSync(dir), ["session.jsonl"]);
  });
});

test("minimal event envelope rejects invalid or non-monotonic numeric ids and turns, even at EOF", async (t) => {
  const event = { type: "assistant", text: "fixture", id: 3, ts: 1, turn: 1 };
  const invalid: unknown[] = [
    ...[0, -1, 1, 2, 2.5, "3", null, undefined, Number.MAX_SAFE_INTEGER + 1, Infinity].map((id) => ({ ...event, id })),
    ...[-1, 0, 1.5, "1", null, undefined, Number.MAX_SAFE_INTEGER + 1, Infinity].map((turn) => ({ ...event, turn })),
    { ...event, type: undefined }, { ...event, type: "" }, null, [], 3,
  ];
  for (const [i, bad] of invalid.entries()) await t.test(`invalid envelope ${i}`, (t) => {
    const { path, dir } = fixture(t);
    for (const ending of ["\n", ""]) {
      const original = jsonl([header, user]) + JSON.stringify(bad) + ending;
      fs.writeFileSync(path, original);
      assertCorrupt(path);
      assert.equal(fs.readFileSync(path, "utf8"), original);
      assert.deepEqual(fs.readdirSync(dir), ["session.jsonl"]);
    }
  });
});

test("monotonic gaps remain compatible and append continues above the last persisted id and turn", (t) => {
  const { path } = fixture(t);
  fs.writeFileSync(path, jsonl([header, { ...user, id: 7, turn: 3 }, { type: "assistant", text: "ok", id: 11, ts: 1, turn: 3 }]));
  const log = new SessionLog(path, "r");
  const next = log.append({ type: "user", text: "next" });
  assert.equal(next.id, 12);
  assert.equal(next.turn, 4);
  assert.deepEqual(new SessionLog(path, "r").all(), log.all());
});

test("exhausted safe-integer counters never write or broadcast reused ids or turns", async (t) => {
  for (const counter of ["id", "turn"] as const) await t.test(counter, (t) => {
    const { path } = fixture(t);
    const original = jsonl([header, { ...user, [counter]: Number.MAX_SAFE_INTEGER }]);
    fs.writeFileSync(path, original);
    const log = new SessionLog(path, "r");
    const before = { id: log.lastId, turn: log.turn, events: [...log.all()] };
    const live: AnyEvent[] = [];
    log.subscribe((e) => live.push(e), log.lastId);
    assert.throws(() => log.append({ type: "user", text: "next" }), /counters exhausted/);
    assert.deepEqual({ id: log.lastId, turn: log.turn, events: log.all() }, before);
    assert.deepEqual(live, []);
    assert.equal(fs.readFileSync(path, "utf8"), original);
  });
});

test("failed append does not commit counters, events, a broadcast, or the partial-stream reset", (t) => {
  const { path } = fixture(t);
  const log = new SessionLog(path, "r");
  log.append({ type: "user", text: "first" });
  log.running = true;
  log.ephemeral({ type: "delta", text: "pending" });
  const live: AnyEvent[] = [];
  log.subscribe((e) => live.push(e), log.lastId);
  live.length = 0;
  const before = fs.readFileSync(path);
  const events = [...log.all()];
  let attempts = 0;
  const restore = mockFs(t, "appendFileSync", (_file, _data, options) => {
    assert.equal(options.flush, true);
    attempts++;
    throw new Error("synthetic-secret-from-IO");
  });
  assert.throws(() => log.append({ type: "user", text: "failed" }), { message: "Session log write failed; reopen before appending." });
  assert.equal(log.lastId, 2);
  assert.equal(log.turn, 1);
  assert.deepEqual(log.all(), events);
  assert.deepEqual(live, []);
  const snapshots: AnyEvent[] = [];
  log.subscribe((e) => snapshots.push(e), log.lastId);
  assert.deepEqual(snapshots, [{ type: "delta", text: "pending", snapshot: true }]);
  restore();
  assert.throws(() => log.append({ type: "user", text: "unsafe retry" }), /reopen before appending/);
  assert.equal(attempts, 1);
  assert.deepEqual(fs.readFileSync(path), before);
  const reopened = new SessionLog(path, "r");
  const next = reopened.append({ type: "user", text: "retry" });
  assert.equal(next.id, 3);
  assert.equal(next.turn, 2);
  assert.deepEqual(new SessionLog(path, "r").all(), reopened.all());
});

test("initial recursive session_start failure stays uncommitted and recovers with exactly one header", async (t) => {
  for (const written of ["none", "partial", "complete"]) await t.test(written, (t) => {
    const { path, backups } = fixture(t);
    const log = new SessionLog(path, "r");
    const live: AnyEvent[] = [];
    log.subscribe((e) => live.push(e));
    const realAppend = fs.appendFileSync;
    let attempts = 0;
    const restore = mockFs(t, "appendFileSync", (file, data, options) => {
      attempts++;
      assert.equal(JSON.parse(data).type, "session_start");
      assert.equal(options.flush, true);
      if (written !== "none") realAppend(file, written === "partial" ? data.slice(0, 12) : data, options);
      throw new Error("injected initial failure");
    });
    assert.throws(() => log.append({ type: "user", text: "first" }), /reopen before appending/);
    assert.equal(attempts, 1, "the user write was never attempted");
    assert.equal(log.lastId, 0);
    assert.equal(log.turn, 0);
    assert.deepEqual(log.all(), []);
    assert.deepEqual(live, []);
    restore();
    assert.throws(() => log.append({ type: "user", text: "unsafe retry" }), /reopen before appending/);
    const reopened = new SessionLog(path, "r");
    const first = reopened.append({ type: "user", text: "first" });
    assert.equal(first.id, 2);
    assert.equal(first.turn, 1);
    assert.deepEqual(reopened.all().map((e) => e.type), ["session_start", "user"]);
    assert.equal(backups().length, written === "partial" ? 1 : 0);
    assert.deepEqual(new SessionLog(path, "r").all(), reopened.all());
  });
});

test("successful header remains committed when the following user append fails", (t) => {
  const { path } = fixture(t);
  const log = new SessionLog(path, "r");
  const live: AnyEvent[] = [];
  log.subscribe((e) => live.push(e));
  const realAppend = fs.appendFileSync;
  const restore = mockFs(t, "appendFileSync", (file, data, options) => {
    if (JSON.parse(data).type === "user") throw new Error("injected user failure");
    return realAppend(file, data, options);
  });
  assert.throws(() => log.append({ type: "user", text: "first" }), /reopen before appending/);
  assert.equal(log.lastId, 1);
  assert.equal(log.turn, 0);
  assert.deepEqual(log.all().map((e) => e.type), ["session_start"]);
  assert.deepEqual(live, log.all(), "only the successfully flushed header was broadcast");
  restore();
  const reopened = new SessionLog(path, "r");
  const first = reopened.append({ type: "user", text: "retry" });
  assert.equal(first.id, 2);
  assert.equal(first.turn, 1);
  assert.equal(reopened.all().filter((e) => e.type === "session_start").length, 1);
});

test("partial-write and full-write-then-flush-failure recovery cannot concatenate records or reuse complete ids", async (t) => {
  for (const partial of [true, false]) await t.test(partial ? "partial write" : "complete but unacknowledged write", (t) => {
    const { path, backups } = fixture(t);
    const log = new SessionLog(path, "r");
    log.append({ type: "user", text: "first" });
    const before = fs.readFileSync(path, "utf8");
    const events = [...log.all()];
    const live: AnyEvent[] = [];
    log.subscribe((e) => live.push(e), log.lastId);
    const realAppend = fs.appendFileSync;
    const restore = partial ? mockFs(t, "appendFileSync", (file, data, options) => {
      realAppend(file, data.slice(0, -8), options);
      throw new Error("injected partial-write failure");
    }) : mockFs(t, "fsyncSync", () => { throw new Error("injected fsync failure"); });
    assert.throws(() => log.append({ type: "user", text: "unacknowledged" }), /reopen before appending/);
    assert.equal(log.lastId, 2);
    assert.equal(log.turn, 1);
    assert.deepEqual(log.all(), events);
    assert.deepEqual(live, []);
    const failedBytes = fs.readFileSync(path);
    restore();
    assert.throws(() => log.append({ type: "user", text: "unsafe retry" }), /reopen before appending/);
    assert.deepEqual(fs.readFileSync(path), failedBytes);
    const reopened = new SessionLog(path, "r");
    assert.equal(reopened.lastId, partial ? 2 : 3);
    assert.equal(reopened.turn, partial ? 1 : 2);
    if (partial) {
      assert.equal(fs.readFileSync(path, "utf8"), before);
      assert.deepEqual(fs.readFileSync(backups()[0]), failedBytes);
    } else assert.deepEqual(backups(), []);
    const next = reopened.append({ type: "user", text: "next" });
    assert.equal(next.id, partial ? 3 : 4);
    assert.equal(next.turn, partial ? 2 : 3);
    assert.deepEqual(new SessionLog(path, "r").all(), reopened.all());
    assert.equal(new Set(reopened.all().map((e) => e.id)).size, reopened.all().length);
  });
});

test("backup failure leaves the torn original untouched", (t) => {
  const { path } = fixture(t);
  const original = jsonl([header, user]) + '{"id":3';
  fs.writeFileSync(path, original);
  mockFs(t, "writeFileSync", () => { throw new Error("injected backup failure"); });
  assert.throws(() => new SessionLog(path, "r"), /injected backup failure/);
  assert.equal(fs.readFileSync(path, "utf8"), original);
});

test("v1 migration preserves header, tools, turns and exact originals without replacing an older v1 backup", async (t) => {
  const messages = [
    { role: "system", content: "legacy system" },
    { role: "user", content: "q" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "bash", args: {} }] },
    { role: "tool", toolCallId: "c1", toolName: "bash", content: "ok" },
    { role: "assistant", content: "a" },
    { role: "user", content: "q2" },
    { role: "assistant", content: "a2" },
  ];
  for (const ending of ["newline", "unterminated", "torn"]) await t.test(ending, (t) => {
    const { path, dir } = fixture(t);
    const original = jsonl(messages).slice(0, -1) + (ending === "newline" ? "\n" : ending === "torn" ? '\n{"role":"assistant"' : "");
    fs.writeFileSync(path, original);
    if (ending === "torn") fs.writeFileSync(path + ".v1", "older backup");
    const log = new SessionLog(path, "r");
    const copies = fs.readdirSync(dir).filter((name) => name.startsWith("session.jsonl.v1")).map((name) => fs.readFileSync(join(dir, name), "utf8"));
    assert.ok(copies.includes(original));
    if (ending === "torn") {
      assert.equal(fs.readFileSync(path + ".v1", "utf8"), "older backup");
      assert.equal(copies.length, 2);
    }
    assert.deepEqual(log.all()[0], { ...header, ts: log.all()[0].ts });
    assert.deepEqual(log.all().map((e) => e.type), ["session_start", "user", "assistant", "tool_result", "assistant", "done", "user", "assistant", "done"]);
    assert.deepEqual(log.all().map((e) => e.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(log.all().map((e) => e.turn), [0, 1, 1, 1, 1, 1, 2, 2, 2]);
    assert.deepEqual(log.messages().map((m) => m.content), ["q", "", "ok", "a", "q2", "a2"]);
    const next = log.append({ type: "user", text: "new" });
    assert.equal(next.id, 10);
    assert.equal(next.turn, 3);
    // Optional legacy fields with undefined values are omitted by JSON serialization.
    assert.deepEqual(new SessionLog(path, "r").all(), JSON.parse(JSON.stringify(log.all())));
  });
});

test("failed v1 replacement preserves the original and its backup", (t) => {
  const { path, dir } = fixture(t);
  const original = jsonl([{ role: "user", content: "legacy" }]);
  fs.writeFileSync(path, original);
  mockFs(t, "renameSync", () => { throw new Error("injected replacement failure"); });
  assert.throws(() => new SessionLog(path, "r"), /injected replacement failure/);
  assert.equal(fs.readFileSync(path, "utf8"), original);
  assert.equal(fs.readFileSync(path + ".v1", "utf8"), original);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["session.jsonl", "session.jsonl.v1"]);
});
