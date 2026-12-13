/** Code project receipts. Only a witness made while the original log is live can prove that
 * a lone session_start really was the whole session. Never load/repair a log during review. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";
import { moveTogether } from "./room-files.ts";
import { validStoredEvent } from "./session.ts";

export type SessionWitness = { logSha256: string; outputSha256: string | null };
type SessionFiles = {
  dir: string; roleId: string;
  sessionPath(id: string): string;
  outDir(id: string): string;
  sessionTitles(): Record<string, string>;
  setSessionTitle(id: string, title: string): string;
};
type History = "intact" | "missing" | "changed" | "unverified" | "unavailable";
const unavailable = () => Object.assign(new Error("无法核对 Code 会话记录，请检查原存档后重试。"), { status: 409 });
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const stamp = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
const sha256 = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function witnessed(w?: SessionWitness): w is SessionWitness {
  return !!w && sha256(w.logSha256) && (w.outputSha256 === null || sha256(w.outputSha256));
}

// Bound working storage to a chunk plus the current event, not the transcript or tool output.
function digest(path: string, validate?: (line: string) => void) {
  const source = lstatSync(path);
  if (!source.isFile()) throw unavailable();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (stamp(fstatSync(fd)) !== stamp(source)) throw unavailable();
    const hash = createHash("sha256"), chunk = Buffer.allocUnsafe(65536);
    const decoder = validate && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let tail = "", bytes = 0;
    for (let n; (n = readSync(fd, chunk)) > 0;) {
      const data = chunk.subarray(0, n);
      hash.update(data);
      bytes += n;
      if (decoder && validate) {
        const lines = decoder.decode(data, { stream: true }).split("\n");
        lines[0] = tail + lines[0];
        tail = lines.pop()!;
        lines.forEach(validate);
      }
    }
    if (decoder && validate) validate(tail + decoder.decode());
    if (bytes !== source.size || stamp(lstatSync(path)) !== stamp(source)) throw unavailable();
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

// Crane spill files are direct children. Never follow a path supplied by an event.
// An empty directory, absent directory, and unreadable directory are three different cases.
function outputs(dir: string) {
  const source = stat(dir);
  if (!source) return null;
  if (!source.isDirectory()) throw unavailable();
  const hash = createHash("sha256");
  for (const name of readdirSync(dir).sort()) hash.update(JSON.stringify([name, digest(join(dir, name))]));
  if (stamp(lstatSync(dir)) !== stamp(source)) throw unavailable();
  return hash.digest("hex");
}

/** Preflight before creating a receipt or moving anything. Check the cached last event as
 * well as the ordinary replay rules: a valid prefix may not match the open session. */
export function captureSession(files: SessionFiles, id: string, lastEventId: number | undefined): SessionWitness {
  if (!lastEventId) throw unavailable();
  return scan(files, id, lastEventId);
}

function scan(files: SessionFiles, id: string, cursor: number | undefined, row?: { first?: string }): SessionWitness {
  try {
    let last = 0, turn = 0, open = false;
    const logSha256 = digest(files.sessionPath(id), line => {
      if (!line.trim()) return;
      const e = JSON.parse(line);
      if (!validStoredEvent(e, last, turn)) throw unavailable();
      if (!last && (e.type !== "session_start" || e.v !== 2 || e.roleId !== files.roleId)) throw unavailable();
      if (row) {
        if (e.type === "user") row.first ??= e.text.slice(0, 60);
        if (e.type === "user" && !e.continued) open = true;
        if (e.type === "done") open = false;
      }
      last = e.id;
      turn = e.turn;
    });
    if (!last || open || (cursor !== undefined && last !== cursor)) throw unavailable();
    return { logSha256, outputSha256: outputs(files.outDir(id)) };
  } catch { throw unavailable(); }
}

/** Only a single cold, standalone review can derive its cursor from disk.
 * The title and the bytes that will move are read in the same pass. */
export function removalRecord(files: SessionFiles, id: string, cursor?: number) {
  const path = files.sessionPath(id), before = stat(path);
  if (!before?.isFile()) throw unavailable();
  const row: { first?: string } = {};
  const witness = scan(files, id, cursor, row);
  const custom = files.sessionTitles()[id];
  const after = stat(path);
  if (!after || stamp(after) !== stamp(before)) throw unavailable();
  return { title: custom || row.first || id, custom: !!custom, updated: before.mtimeMs, identity: stamp(before), witness };
}

function compare(log: string, out: string, expected: SessionWitness): History {
  if (!stat(log) || (expected.outputSha256 !== null && !stat(out))) return "missing";
  return digest(log) === expected.logSha256 && outputs(out) === expected.outputSha256 ? "intact" : "changed";
}

export function sessionArchiveState(files: SessionFiles, id: string, generation: string, expected?: SessionWitness): History {
  if (!witnessed(expected)) return "unverified";
  try {
    if (!/^[\w-]+$/.test(generation) || stat(files.sessionPath(id)) || stat(files.outDir(id)) || files.sessionTitles()[id]) return "unavailable";
    const dir = join(files.dir, "sessions-trash"), name = id + "." + generation;
    if (!stat(dir)) return "missing";
    if (!lstatSync(dir).isDirectory()) return "unavailable";
    const logs = readdirSync(dir).filter(n => n.startsWith(id + ".") && n.endsWith(".jsonl"));
    if (!logs.length) return "missing";
    if (logs.length !== 1 || logs[0] !== name + ".jsonl") return "unavailable";
    return compare(join(dir, name + ".jsonl"), join(dir, name + ".out"), expected);
  } catch { return "changed"; }
}

/** Repeat verification at the move, then again on the destination before acknowledging
 * the binding or consuming an omission. All witnessed files are required; reverse on error. */
export function restoreArchivedSession(files: SessionFiles, id: string, generation: string, title: string,
  expected: SessionWitness | undefined, commit?: () => void): boolean {
  if (!expected || sessionArchiveState(files, id, generation, expected) !== "intact") return false;
  const src = join(files.dir, "sessions-trash", id + "." + generation);
  const log = files.sessionPath(id), out = files.outDir(id);
  const moves: Array<[string, string]> = [[src + ".jsonl", log]];
  if (expected.outputSha256 !== null) moves.unshift([src + ".out", out]);
  moveTogether(moves, true);
  try {
    if (title !== id) files.setSessionTitle(id, title);
    if (compare(log, out, expected) !== "intact") throw unavailable();
    commit?.();
  } catch (error) {
    moveTogether(moves.reverse().map(([from, to]) => [to, from]));
    if (title !== id && files.sessionTitles()[id]) files.setSessionTitle(id, "");
    throw error;
  }
  return true;
}
