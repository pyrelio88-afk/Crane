import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import type { TurnStatus } from "./types/session.ts";

export const RECOVERY_INDEX_THRESHOLD = 100;
export const RECOVERY_INDEX_MAX_LOG_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const MAX_INDEX_BYTES = 3 * 1024 * 1024;
const SCRATCH_REUSE_LIMIT = 256 * 1024;
const OPEN_RDONLY_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const VERSION = 2;
const DIGEST = /^[a-f0-9]{64}$/;
const SESSION_KEY = /^[\w-]+\/[\w-]+$/;
const TURN_STATUS = new Set<TurnStatus>(["done", "error", "cancelled", "interrupted", "budget", "limit"]);

export type RecoveryFileStamp = { id: string; size: number; updated: number };
type SettledSessionMetadata = {
  stamp: string;
  digest: string;
  firstUserOffset?: number;
  lastEventId: number;
  turnStatus: TurnStatus;
};
export type SettledSessionSummary = { metadata: SettledSessionMetadata; title: string };

function stampIdFromStat(stat: BigIntStats): string | undefined {
  if (!stat.isFile() || stat.size === 0n || stat.size > BigInt(RECOVERY_INDEX_MAX_LOG_BYTES)) return;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
}

export function recoveryFileStamp(path: string): RecoveryFileStamp | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    const id = stampIdFromStat(stat);
    if (!id) return;
    return {
      id,
      size: Number(stat.size),
      updated: Number(stat.mtimeNs) / 1_000_000,
    };
  } catch { /* A non-indexable log still uses the regular reader. */ }
}

export function recoveryFdStampId(fd: number): string | undefined {
  try { return stampIdFromStat(fstatSync(fd, { bigint: true })); }
  catch { return undefined; }
}

export const recoveryDigest = (source: string | Buffer) => createHash("sha256").update(source).digest("hex");

export function isRecoveryTurnStatus(status: unknown): status is TurnStatus {
  return TURN_STATUS.has(status as TurnStatus);
}

/** An optimization of startup and the thread list. Only explicitly settled, previously parsed logs are indexed. */
export class SessionRecoveryIndex {
  private readonly previous = new Map<string, SettledSessionMetadata>();
  private readonly verified = new Map<string, SettledSessionSummary>();
  private readonly file: string;
  private scratch?: Buffer;

  constructor(home: string) {
    this.file = join(home, "state", "session-recovery-index.json");
    let fd: number | undefined;
    try {
      if (!lstatSync(this.file).isFile()) return;
      fd = openSync(this.file, OPEN_RDONLY_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_INDEX_BYTES) return;
      const data = JSON.parse(readFileSync(fd, "utf8"));
      if (data?.version !== VERSION || typeof data.payload !== "string" || data.checksum !== recoveryDigest(data.payload)) return;
      const list: unknown = JSON.parse(data.payload);
      if (!Array.isArray(list) || list.length > MAX_ENTRIES) return;
      for (const item of list) {
        if (!Array.isArray(item) || item.length !== 2) continue;
        const [key, entry] = item;
        if (typeof key !== "string" || key.length > 512 || !SESSION_KEY.test(key) || this.previous.has(key)) continue;
        if (!entry || typeof entry.stamp !== "string" || !/^(?:-?\d+:){5}\d+$/.test(entry.stamp) ||
          typeof entry.digest !== "string" || !DIGEST.test(entry.digest) ||
          (entry.firstUserOffset !== undefined && (!Number.isSafeInteger(entry.firstUserOffset) ||
            entry.firstUserOffset < 0 || entry.firstUserOffset >= RECOVERY_INDEX_MAX_LOG_BYTES)) ||
          !Number.isSafeInteger(entry.lastEventId) || entry.lastEventId < 1 ||
          !isRecoveryTurnStatus(entry.turnStatus)) continue;
        const { stamp, digest, firstUserOffset, lastEventId, turnStatus } = entry;
        this.previous.set(key, { stamp, digest, firstUserOffset, lastEventId, turnStatus });
      }
    } catch { /* Missing or invalid index is always rebuilt from JSONL. */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }

  private readExact(fd: number, size: number): Buffer | undefined {
    const needed = size + 1;
    let buf = this.scratch;
    if (!buf || needed > buf.length) {
      buf = Buffer.allocUnsafe(Math.max(needed, 64 * 1024));
      if (needed <= SCRATCH_REUSE_LIMIT) this.scratch = buf;
    }
    let offset = 0;
    while (offset <= size) {
      const n = readSync(fd, buf, offset, needed - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return offset === size ? buf.subarray(0, size) : undefined;
  }

  hasCandidate(key: string): boolean { return this.previous.has(key); }

  verify(key: string, path: string, stamp?: RecoveryFileStamp): boolean {
    const entry = this.previous.get(key);
    if (!entry || !stamp || entry.stamp !== stamp.id) return false;
    let fd: number | undefined;
    try {
      fd = openSync(path, OPEN_RDONLY_NOFOLLOW);
      const stat = fstatSync(fd, { bigint: true });
      if (stampIdFromStat(stat) !== stamp.id) return false;
      const bytes = this.readExact(fd, stamp.size);
      // A matching timestamp by itself cannot certify a log. Check exact bytes before
      // omitting validation and recovery.
      if (!bytes || recoveryDigest(bytes) !== entry.digest) return false;
      if (bytes[bytes.length - 1] !== 10) return false;
      const lastLine = JSON.parse(bytes.subarray(bytes.lastIndexOf(10, bytes.length - 2) + 1, bytes.length - 1).toString("utf8"));
      if (lastLine?.type !== "done" || lastLine.id !== entry.lastEventId || lastLine.status !== entry.turnStatus) return false;
      let title = "";
      const start = entry.firstUserOffset;
      if (start !== undefined) {
        if (start >= bytes.length) return false;
        const end = bytes.indexOf(10, start);
        if (end < 0 || (start > 0 && bytes[start - 1] !== 10)) return false;
        const user = JSON.parse(bytes.subarray(start, end).toString("utf8"));
        if (user?.type !== "user" || typeof user.text !== "string") return false;
        title = user.text.slice(0, 60);
      }
      return this.record(key, { metadata: entry, title });
    } catch { return false; }
    finally { if (fd !== undefined) closeSync(fd); }
  }

  record(key: string, entry: SettledSessionSummary): boolean {
    if ((!this.verified.has(key) && this.verified.size >= MAX_ENTRIES) || key.length > 512 || !SESSION_KEY.test(key)) return false;
    this.verified.set(key, entry);
    return true;
  }

  lookup(key: string, stamp?: RecoveryFileStamp) {
    const entry = this.verified.get(key);
    return stamp && entry?.metadata.stamp === stamp.id ? entry : undefined;
  }

  save() {
    this.scratch = undefined;
    if (!this.verified.size && !this.previous.size) return;
    if (this.verified.size === this.previous.size && [...this.verified].every(([key, entry]) => this.previous.get(key) === entry.metadata)) return;
    const payload = JSON.stringify([...this.verified].map(([key, entry]) => [key, entry.metadata]));
    const output = JSON.stringify({ version: VERSION, checksum: recoveryDigest(payload), payload }) + "\n";
    if (Buffer.byteLength(output) > MAX_INDEX_BYTES) return;
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(temp, output, { flag: "wx", mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      try { unlinkSync(temp); } catch {}
    }
  }
}
