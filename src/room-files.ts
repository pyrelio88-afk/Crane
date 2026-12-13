/**
 * 群聊（rooms）的磁盘层：meta / 记录的读、追加、成员会话索引、删除与还原时的成对搬移。
 * 从 rooms.ts 拆出（iter-1203 会话层修复），只依赖 node:* 与 fs/ 原语，不 import rooms.ts（避免依赖环）。
 *  - BX-R01 / BX-S06：一个坏 meta（截断、非对象、id 与文件名不符、同步盘冲突副本这类非法文件名）只影响它自己；
 *  - BX-R02：追加前补齐撕裂尾行（appendJsonlText），下一条 id 取文件里出现过的最大 id（含撕裂行里能认出的 id）+1；
 *  - BX-R03 / BX-S07：成员会话索引同时覆盖 rooms/ 与回收区 rooms-trash/，删除的群聊的成员会话不会以单聊形式冒出来；
 *  - BX-R11：两个文件成对搬移，任一步失败就把已搬的搬回去；EPERM/EBUSY/EACCES 短退避重试（与 writeJsonAtomic 一致）。
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { appendJsonlText } from "./fs/append-line.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";

export const ROOM_ID = /^[\w-]+$/;
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [10, 40, 120];
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const reported = new Set<string>();

/** A plain object whose `id` is its file name, with a members list and a sessions map (a missing map becomes `{}`). */
function isRoomMeta(value: unknown, id: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const meta = value as { id?: unknown; members?: unknown; sessions?: unknown };
  if (meta.sessions === undefined) meta.sessions = {}; // an old meta without the map reads as "nobody has spoken yet"
  return meta.id === id && Array.isArray(meta.members) && !!meta.sessions && typeof meta.sessions === "object" && !Array.isArray(meta.sessions);
}

/** Read one meta; an unreadable one throws 500 `room_corrupt` naming the file (never a bare SyntaxError). */
export function readRoomMeta<T>(path: string, id: string): T {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code === "ENOENT") throw Object.assign(new Error(`no such room ${id}`), { status: 404 });
    value = undefined;
  }
  if (!isRoomMeta(value, id)) throw Object.assign(new Error(`room meta ${id}.json is unreadable; it is left in place for you to restore`), { status: 500, code: "room_corrupt" });
  return value as T;
}

/** Every readable meta in `dir`; bad files are skipped and reported once per process (console.error), not thrown. */
export function readRoomMetas<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  const out: T[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const id = file.slice(0, -5);
    try {
      if (!ROOM_ID.test(id)) throw new Error("not a room file name");
      out.push(readRoomMeta<T>(join(dir, file), id));
    } catch (problem) {
      if ((problem as { status?: number }).status === 404) continue; // removed while listing
      const key = join(dir, file);
      if (!reported.has(key)) { reported.add(key); console.error(`[crane] rooms: skipped ${file} (${(problem as Error).message})`); }
    }
  }
  return out;
}

/** `role/sessionId` of every member session of a room, live or in the 回收区 (a deleted room's sessions stay its own). */
export function memberSessionKeys(home: string): Set<string> {
  const keys = new Set<string>();
  for (const dir of ["rooms", "rooms-trash"]) {
    for (const meta of readRoomMetas<{ sessions: Record<string, unknown> }>(join(home, dir))) {
      for (const [role, sid] of Object.entries(meta.sessions)) if (typeof sid === "string" && sid) keys.add(`${role}/${sid}`);
    }
  }
  return keys;
}

/** The transcript, skipping torn lines; `maxId` also counts an id still readable at the head of a torn line. */
export function readTranscript<E extends { id: number }>(path: string): { entries: E[]; maxId: number } {
  if (!existsSync(path)) return { entries: [], maxId: 0 };
  let maxId = 0;
  const entries = readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      const entry = JSON.parse(line) as E;
      if (Number.isSafeInteger(entry?.id)) maxId = Math.max(maxId, entry.id);
      return [entry];
    } catch {
      const torn = /^\{"id":(\d{1,15})[,}]/.exec(line);
      if (torn) maxId = Math.max(maxId, Number(torn[1]));
      return [];
    }
  });
  return { entries, maxId };
}

/** Append one entry as its own line, even after a torn tail (BX-R02). */
export function appendTranscript(path: string, entry: unknown) {
  appendJsonlText(path, JSON.stringify(entry) + "\n");
}

const historyUnavailable = () => Object.assign(new Error("无法核对群聊记录，请检查原存档后重试。"), { status: 409 });
const EMPTY_LOG = createHash("sha256").digest("hex");

/** A new room has no file (null). A zero-byte file has its own digest. Never treat an I/O error
 * as either. Validate records when establishing a witness; later checks only stream the bytes. */
function transcriptDigest(path: string, validate: boolean, lastId?: number): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && lastId === undefined) return null;
  if (!stat?.isFile()) throw historyUnavailable();
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(65536);
    const decoder = validate ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }) : undefined;
    let tail = "", bytes = 0, last: number | undefined;
    const check = (line: string) => {
      if (!line) return;
      const entry = JSON.parse(line);
      if (!Number.isSafeInteger(entry?.id) || entry.id < 1 || typeof entry.text !== "string" || typeof entry.from !== "string") throw historyUnavailable();
      last = entry.id;
    };
    for (let n; (n = readSync(fd, buffer)) > 0;) {
      const chunk = buffer.subarray(0, n);
      hash.update(chunk);
      bytes += n;
      if (decoder) {
        const lines = decoder.decode(chunk, { stream: true }).split("\n");
        lines[0] = tail + lines[0];
        tail = lines.pop()!;
        lines.forEach(check);
      }
    }
    if (decoder) check(tail + decoder.decode());
    if (bytes !== stat.size || (validate && bytes && !last) || (lastId !== undefined && last !== lastId)) throw historyUnavailable();
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

/** Called before the project receipt or any moves. A cached last entry must still be on disk. */
export function captureRoomTranscript(dir: string, id: string, lastId?: number) {
  try { return transcriptDigest(join(dir, id + ".jsonl"), true, lastId); }
  catch { throw historyUnavailable(); }
}

export type RoomRestore = {
  projectId: string; generation: string; transcriptSha256?: string | null; reviewedSha256?: string;
  /** Verify the same deletion as bulk recovery, but consume it without filing the Room. */
  unfiled?: { title: string };
};
export type ArchivedRoom = { title?: string; projectId?: string; unfiledFrom?: { projectId: string; generation?: string; transcriptSha256?: string | null } };

/** The same check drives the recovery list and the final move, including individual restore.
 * Early v2 receipts didn't record a witness: require a readable, nonempty transcript and
 * bind its observed bytes to the review. Absence alone cannot prove the room was empty. */
export function checkRoomTranscript(dir: string, trash: string, id: string, expected?: string | null) {
  try {
    if (lstatSync(join(dir, id + ".jsonl"), { throwIfNoEntry: false })) throw historyUnavailable();
    const digest = transcriptDigest(join(trash, id + ".jsonl"), expected === undefined);
    if (expected !== undefined ? digest !== expected : !digest || digest === EMPTY_LOG) throw historyUnavailable();
    return digest;
  } catch { throw historyUnavailable(); }
}

function renameRetry(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; } catch (e: any) {
      if (!TRANSIENT.has(e?.code) || attempt >= RETRY_DELAYS_MS.length) throw e;
      sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** Move files in order. A verified restore requires every selected source; failed moves roll back. */
export function moveTogether(moves: Array<[from: string, to: string]>, required = false) {
  const done: Array<[string, string]> = [];
  try {
    for (const [from, to] of moves) {
      if (!required && !existsSync(from)) continue;
      if (existsSync(to)) throw Object.assign(new Error(`${to} already exists`), { status: 409 });
      renameRetry(from, to);
      done.push([from, to]);
    }
  } catch (problem) {
    for (const [from, to] of done.reverse()) try { renameRetry(to, from); } catch { /* left where it is; the error below names the step */ }
    throw problem;
  }
}

/** A room may be restored on its own and then deleted again. Consume the project receipt on
 * EVERY restore, so a former parent can never take the next trash entry (even unchanged). */
export function restoreRoomFiles(dir: string, trash: string, id: string, expected?: RoomRestore) {
  const metaPath = join(dir, `${id}.json`), trashPath = join(trash, `${id}.json`);
  if (!existsSync(trashPath)) throw Object.assign(new Error(`no deleted room ${id}`), { status: 404 });
  if (existsSync(metaPath)) throw Object.assign(new Error(`room ${id} already exists`), { status: 409 });
  if (expected?.unfiled && (!lstatSync(trashPath).isFile() || lstatSync(metaPath, { throwIfNoEntry: false }))) throw historyUnavailable();
  const meta = readRoomMeta<ArchivedRoom>(trashPath, id);
  if (expected?.unfiled && (expected.transcriptSha256 === undefined || meta.title !== expected.unfiled.title || meta.projectId !== undefined)) {
    throw historyUnavailable();
  }
  const receipt = meta.unfiledFrom;
  if (expected && (meta.projectId || !receipt || receipt.projectId !== expected.projectId || receipt.generation !== expected.generation
    || receipt.transcriptSha256 !== expected.transcriptSha256)) {
    throw Object.assign(new Error("这不是原项目删除时的会话"), { status: 409 });
  }
  const log = join(trash, id + ".jsonl"), destination = join(dir, id + ".jsonl");
  const digest = receipt?.generation
    ? checkRoomTranscript(dir, trash, id, expected?.reviewedSha256 ?? receipt.transcriptSha256)
    : undefined;
  mkdirSync(dir, { recursive: true });
  const present: Array<[string, string]> = [[trashPath, metaPath]];
  if (digest === undefined ? existsSync(log) : digest !== null) present.unshift([log, destination]);
  moveTogether(present, true); // BX-R11: transcript first
  if (receipt?.generation) {
    delete receipt.generation;
    delete receipt.transcriptSha256;
    if (expected && !expected.unfiled) meta.projectId = expected.projectId;
    try {
      // Do not consume the receipt for a file that changed during a move or retry.
      if (transcriptDigest(destination, false) !== digest) throw historyUnavailable();
      writeJsonAtomic(metaPath, meta);
    }
    catch (problem) { moveTogether(present.reverse().map(([from, to]) => [to, from])); throw problem; }
  }
}

export function lastRoomEntry<E extends { id: number; text: string }>(file: string): E | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code === "ENOENT") return;
    throw problem;
  }
  const parse = (line: Buffer): E | undefined => {
    if (!line.length) return;
    try {
      const entry = JSON.parse(line.toString("utf8")) as E | null;
      if (entry && Number.isSafeInteger(entry.id) && entry.id > 0 && typeof entry.text === "string") return entry;
    } catch {
      // A torn write may leave a partial trailing record.
    }
  };
  try {
    const bytes = Buffer.alloc(8192);
    const pieces: Buffer[] = [];
    for (let offset = fstatSync(fd).size; offset > 0;) {
      const count = Math.min(offset, bytes.length);
      offset -= count;
      const chunk = bytes.subarray(0, readSync(fd, bytes, 0, count, offset));
      for (let end = chunk.length; end > 0;) {
        const newline = chunk.lastIndexOf(10, end - 1);
        if (newline < 0) {
          pieces.push(Buffer.from(chunk.subarray(0, end)));
          break;
        }
        const fragment = chunk.subarray(newline + 1, end);
        const line = pieces.length ? Buffer.concat([fragment, ...pieces.reverse()]) : fragment;
        const entry = parse(line);
        if (entry) return entry;
        pieces.length = 0;
        end = newline;
      }
    }
    return parse(Buffer.concat(pieces.reverse()));
  } finally {
    closeSync(fd);
  }
}
