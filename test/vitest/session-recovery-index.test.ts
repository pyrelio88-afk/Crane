// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Crane } from "../../src/engine.ts";
import { startServer } from "../../src/server.ts";
import { RECOVERY_INDEX_MAX_LOG_BYTES, RECOVERY_INDEX_THRESHOLD, recoveryFileStamp, SessionRecoveryIndex } from "../../src/session-recovery-index.ts";
import { fakeModel, tempHome } from "../helpers.ts";

const homes: string[] = [];
const instances: Crane[] = [];
afterEach(async () => {
  for (const crane of instances.splice(0).reverse()) await crane.close();
  for (const home of homes.splice(0)) await rm(home, { force: true, maxRetries: 5, retryDelay: 50, recursive: true });
});

const header = { id: 1, ts: 1, turn: 0, type: "session_start", v: 2, roleId: "r" };
const prompt = { id: 2, ts: 2, turn: 1, type: "user", text: "Review the workspace" };
const done = { id: 3, ts: 3, turn: 1, type: "done", text: "Completed", status: "done" };
const jsonl = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";

function fixture(size = RECOVERY_INDEX_THRESHOLD, roleOverrides = {}) {
  const dirs = tempHome([{ id: "r", name: "Fixture", persona: "Fixture", runtime: "chat", tools: [], accounts: [], ...roleOverrides }]);
  const userHome = mkdtempSync(join(tmpdir(), "crane-index-user-"));
  homes.push(dirs.home, userHome);
  const start = () => {
    const core = new Crane({ ...dirs, userHome });
    instances.push(core);
    return core;
  };
  const sessionsDir = join(dirs.home, "roles", "r", "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const path = (sid: string) => join(sessionsDir, `${sid}.jsonl`);
  for (let i = 0; i < size; i++) writeFileSync(path(`s${i}`), jsonl(header, prompt, done));
  return { start, path, index: join(dirs.home, "state", "session-recovery-index.json") };
}

function loaded(core: Crane): number {
  return (core as unknown as { logs: ReadonlyMap<string, unknown> }).logs.size;
}

it("indexes settled sessions while leaving their transcripts unloaded through the thread API", async () => {
  const { start, index } = fixture();
  const first = start();
  expect(first.recover()).toEqual([]);
  expect(existsSync(index)).toBe(true);
  expect(readFileSync(index, "utf8")).not.toContain(prompt.text);
  expect(loaded(first)).toBe(0);
  const warm = start();
  const { server, port, devices } = await startServer(warm, { host: "127.0.0.1", port: 0, automations: false, channels: false });
  try {
    const { token } = devices.create("fixture");
    const response = await fetch(`http://127.0.0.1:${port}/api/threads`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const threads = await response.json() as { id: string }[];
    expect(threads).toHaveLength(RECOVERY_INDEX_THRESHOLD);
    expect(threads.find((thread) => thread.id === "s0")).toMatchObject({ title: prompt.text, answered: true, turnStatus: "done" });
    expect(warm.sessions("r").find((session) => session.id === "s0")).toMatchObject({ lastEventId: 3, open: false });
    expect(loaded(warm)).toBe(0);
    expect(warm.session("r", "s0").all()).toEqual([header, prompt, done]);
    expect(loaded(warm)).toBe(1);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("ignores changed JSONL and a corrupt index, isolates bad records, and recovers torn and open turns", () => {
  const { start, path, index } = fixture();
  expect(start().recover()).toEqual([]);
  const stamped = statSync(path("s0"));
  // Change bytes without changing the file length or ordinary mtime.
  const sameSize = jsonl(header, { ...prompt, id: 0 }, done);
  expect(Buffer.byteLength(sameSize)).toBe(stamped.size);
  writeFileSync(path("s0"), sameSize);
  utimesSync(path("s0"), stamped.atime, stamped.mtime);
  appendFileSync(path("s1"), jsonl({ ...prompt, id: 4, turn: 2 }));
  appendFileSync(path("s2"), '{"id":4,"type":"user"');
  const core = start();
  expect(core.recover()).toEqual([{ roleId: "r", sessionId: "s1", reasked: 0, closed: true }]);
  expect(core.sessions("r").find((session) => session.id === "s0")).toMatchObject({ corrupt: true });
  expect(readFileSync(path("s0"), "utf8")).toBe(sameSize);
  expect(readFileSync(path("s2"), "utf8")).toBe(jsonl(header, prompt, done));
  expect(core.session("r", "s1").latest("done")?.status).toBe("interrupted");

  const metadata = JSON.parse(readFileSync(index, "utf8"));
  writeFileSync(index, JSON.stringify({ ...metadata, checksum: "wrong" }));
  expect(start().recover()).toEqual([]);
  expect(JSON.parse(readFileSync(index, "utf8")).checksum).not.toBe("wrong");
});

it("reopens a pending approval appended to a formerly settled session", async () => {
  const model = await fakeModel([{ text: "Recovered" }]);
  const keyEnv = "CRANE_RECOVERY_FIXTURE_KEY";
  process.env[keyEnv] = randomUUID();
  try {
    const { start, path, index } = fixture(RECOVERY_INDEX_THRESHOLD, {
      runtime: "agent", tools: ["bash"], permissions: { exec: "ask" },
      accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: keyEnv }],
    });
    expect(start().recover()).toEqual([]);
    expect(readFileSync(index, "utf8")).toContain("r/s0");
    const call = { id: "test-call", name: "bash", args: { command: "echo resumed" } };
    const oldId = "before-restart";
    appendFileSync(path("s0"), jsonl(
      { ...prompt, id: 4, turn: 2 },
      { id: 5, ts: 5, turn: 2, type: "assistant", text: "", toolCalls: [call] },
      { id: 6, ts: 6, turn: 2, type: "approval", requestId: oldId, call, risk: "medium", resources: [], suggested: [], reason: "Fixture" },
    ));
    const core = start();
    expect(core.recover()).toEqual([{ roleId: "r", sessionId: "s0", reasked: 1, closed: false }]);
    await vi.waitFor(() => expect(core.pendingApprovals()).toHaveLength(1));
    const approval = core.pendingApprovals()[0];
    expect(approval).toMatchObject({ call });
    expect(approval.requestId).not.toBe(oldId);
    core.decide(approval.requestId, { allow: false });
    await core.settle("r", "s0");
    expect(core.session("r", "s0").latest("done")?.status).toBe("done");
  } finally {
    delete process.env[keyEnv];
    await model.close();
  }
});

it("leaves a small library unindexed and ignores unsupported entries", () => {
  const { start, path, index } = fixture(3);
  const sessions = dirname(path("s0"));
  writeFileSync(join(sessions, "copied session.jsonl"), jsonl(header, prompt, done));
  mkdirSync(join(sessions, "directory.jsonl"));
  const junctionTarget = mkdtempSync(join(tmpdir(), "crane-index-junc-"));
  homes.push(junctionTarget);
  symlinkSync(junctionTarget, join(sessions, "junction.jsonl"), "junction");
  let fileSymlinkCreated = false;
  const linkedPath = join(sessions, "linked.jsonl");
  try {
    symlinkSync(path("s0"), linkedPath);
    fileSymlinkCreated = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
  }
  const core = start();
  expect(core.recover()).toEqual([]);
  expect(existsSync(index)).toBe(false);
  expect(core.sessions("r")).toHaveLength(3);
  if (fileSymlinkCreated) {
    expect(recoveryFileStamp(linkedPath)).toBeUndefined();
  }
  expect(recoveryFileStamp(join(sessions, "directory.jsonl"))).toBeUndefined();
  expect(recoveryFileStamp(join(sessions, "junction.jsonl"))).toBeUndefined();
});

it("handles corrupt/unparseable index, stale stamp, and valid same-size preserved-mtime edits", () => {
  const { start, path, index } = fixture();
  expect(start().recover()).toEqual([]);

  // Corrupt non-JSON index is rebuilt cleanly.
  writeFileSync(index, "{corrupt-json");
  const afterCorrupt = start();
  expect(afterCorrupt.recover()).toEqual([]);
  expect(loaded(afterCorrupt)).toBe(0);
  expect(JSON.parse(readFileSync(index, "utf8")).version).toBe(2);

  // Stale stamp (identical bytes, touched timestamps) triggers re-verification and updates index.
  const stamped1 = statSync(path("s1"));
  utimesSync(path("s1"), stamped1.atime, new Date(stamped1.mtimeMs + 5000));
  const afterStale = start();
  expect(afterStale.recover()).toEqual([]);
  expect(loaded(afterStale)).toBe(0);

  // Valid JSONL with same size + preserved mtime updates title and digest rather than trusting stale index.
  const stamped2 = statSync(path("s2"));
  const editedPrompt = { ...prompt, text: "Inspect the codebase" }; // exact same byte length as "Review the workspace"
  const editedContent = jsonl(header, editedPrompt, done);
  expect(Buffer.byteLength(editedContent)).toBe(stamped2.size);
  writeFileSync(path("s2"), editedContent);
  utimesSync(path("s2"), stamped2.atime, stamped2.mtime);
  const afterTamper = start();
  expect(afterTamper.recover()).toEqual([]);
  expect(loaded(afterTamper)).toBe(0);
  expect(afterTamper.sessions("r").find((s) => s.id === "s2")?.title).toBe("Inspect the codebase");
});

it("indexes settled CRLF JSONL logs and keeps transcripts unloaded on warm recovery", () => {
  const { start, path, index } = fixture(0);
  const crlf = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\r\n") + "\r\n";
  for (let i = 0; i < RECOVERY_INDEX_THRESHOLD; i++) {
    writeFileSync(path(`s${i}`), crlf(header, prompt, done));
  }
  const cold = start();
  expect(cold.recover()).toEqual([]);
  expect(existsSync(index)).toBe(true);
  expect(loaded(cold)).toBe(0);

  const warm = start();
  expect(warm.recover()).toEqual([]);
  expect(loaded(warm)).toBe(0);
  expect(warm.sessions("r").find((s) => s.id === "s0")).toMatchObject({
    title: prompt.text,
    lastEventId: 3,
    open: false,
    turnStatus: "done",
  });
  expect(loaded(warm)).toBe(0);
  expect(warm.session("r", "s0").all()).toEqual([header, prompt, done]);
});

it("skips indexing logs larger than 16 MiB while still recovering and listing them", () => {
  const { start, path, index } = fixture();
  const oversizedText = "x".repeat(RECOVERY_INDEX_MAX_LOG_BYTES + 1024);
  const bigDone = { id: 3, ts: 3, turn: 1, type: "done", text: oversizedText, status: "done" };
  writeFileSync(path("big"), jsonl(header, prompt, bigDone));
  expect(statSync(path("big")).size).toBeGreaterThan(RECOVERY_INDEX_MAX_LOG_BYTES);

  const cold = start();
  expect(cold.recover()).toEqual([]);
  expect(readFileSync(index, "utf8")).not.toContain("r/big");
  expect(loaded(cold)).toBe(1);

  const warm = start();
  expect(warm.recover()).toEqual([]);
  expect(loaded(warm)).toBe(1);
  expect(warm.sessions("r").find((s) => s.id === "big")).toMatchObject({
    title: prompt.text,
    lastEventId: 3,
    open: false,
    turnStatus: "done",
  });
});

it("caps indexed entries at 4096 sessions without dropping overflow sessions", async () => {
  const total = 4098;
  const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
  const { start, path, index } = fixture(0);
  const record = jsonl(header, prompt, done);
  for (let i = 0; i < total; i++) {
    writeFileSync(path(`s${i}`), record);
    if (i > 0 && i % 256 === 0) await yieldLoop();
  }
  await yieldLoop();
  const cold = start();
  expect(cold.recover()).toEqual([]);
  await yieldLoop();
  const envelope = JSON.parse(readFileSync(index, "utf8"));
  const entries = JSON.parse(envelope.payload) as unknown[];
  expect(entries).toHaveLength(4096);
  expect(loaded(cold)).toBe(2);
  expect(cold.sessions("r")).toHaveLength(total);

  await yieldLoop();
  const warm = start();
  expect(warm.recover()).toEqual([]);
  await yieldLoop();
  expect(loaded(warm)).toBe(2);
  expect(warm.sessions("r")).toHaveLength(total);
}, 60_000);

it("reflects post-recovery opens and writes and re-indexes on subsequent restart", () => {
  const { start } = fixture();
  expect(start().recover()).toEqual([]);

  const active = start();
  expect(active.recover()).toEqual([]);
  expect(loaded(active)).toBe(0);

  // Open and append an incomplete turn after recovery.
  const log = active.session("r", "s0");
  expect(loaded(active)).toBe(1);
  log.append({ type: "user", text: "Follow-up task" });
  expect(active.sessions("r").find((s) => s.id === "s0")).toMatchObject({
    lastEventId: 4,
    open: true,
    turnStatus: "done",
  });

  // Next restart detects the change, closes the open turn, and persists the updated state.
  const restarted = start();
  expect(restarted.recover()).toEqual([{ roleId: "r", sessionId: "s0", reasked: 0, closed: true }]);
  expect(restarted.session("r", "s0").all().at(-1)).toMatchObject({ type: "done", status: "interrupted", id: 5 });

  // A subsequent restart indexes the newly settled s0 again.
  const settled = start();
  expect(settled.recover()).toEqual([]);
  expect(loaded(settled)).toBe(0);
  expect(settled.sessions("r").find((s) => s.id === "s0")).toMatchObject({
    lastEventId: 5,
    open: false,
    turnStatus: "interrupted",
  });
});

it("rejects directory path passed directly to SessionRecoveryIndex.verify()", () => {
  const { start, path, index } = fixture();
  expect(start().recover()).toEqual([]);
  const idx = new SessionRecoveryIndex(dirname(dirname(index)));
  const dirPath = dirname(path("s0"));
  expect(idx.verify("r/s0", dirPath, recoveryFileStamp(path("s0")))).toBe(false);
});
