import { readFileSync } from "node:fs";
import { join } from "node:path";

interface LogEntry {
  key: Buffer;
  val: Buffer;
  seq: bigint;
  valType: number;
}

const LOG_BLOCK_SIZE = 32768;
const LOG_HEADER_SIZE = 7;
const CRC32C_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  }
  return crc;
});

function maskedCrc32c(type: number, data: Buffer): number {
  let crc = CRC32C_TABLE[(0xffffffff ^ type) & 0xff] ^ (0xffffffff >>> 8);
  for (const byte of data) crc = CRC32C_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  crc ^= 0xffffffff;
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
}

/**
 * LevelDB's active log and its manifest share a framed record format. Only
 * complete records with a valid checksum are visible in a live read snapshot.
 * https://github.com/google/leveldb/blob/main/doc/log_format.md
 */
function* logRecords(buffer: Buffer): Iterable<Buffer> {
  let fragments: Buffer[] | undefined;
  for (let offset = 0; offset < buffer.length; offset += LOG_BLOCK_SIZE) {
    const end = Math.min(buffer.length, offset + LOG_BLOCK_SIZE);
    let position = offset;
    while (position + LOG_HEADER_SIZE <= end) {
      const checksum = buffer.readUInt32LE(position);
      const length = buffer.readUInt16LE(position + 4);
      const type = buffer[position + 6];
      position += LOG_HEADER_SIZE;
      if (position + length > end || (!type && !length)) {
        fragments = undefined;
        break;
      }
      const data = buffer.subarray(position, position + length);
      position += length;
      if (maskedCrc32c(type, data) !== checksum) {
        fragments = undefined;
        break;
      }
      if (type === 1) {
        fragments = undefined;
        yield data;
      } else if (type === 2) {
        fragments = [data];
      } else if ((type === 3 || type === 4) && fragments) {
        fragments.push(data);
        if (type === 4) {
          yield Buffer.concat(fragments);
          fragments = undefined;
        }
      } else {
        fragments = undefined;
      }
    }
  }
}

class RecordReader {
  position: number;
  private bytes: Buffer;
  constructor(bytes: Buffer, start = 0) {
    this.bytes = bytes;
    this.position = start;
  }

  get done(): boolean { return this.position === this.bytes.length; }

  byte(): number {
    if (this.position >= this.bytes.length) throw new Error("truncated LevelDB record");
    return this.bytes[this.position++];
  }

  varint(): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      const next = this.byte();
      value |= BigInt(next & 0x7f) << shift;
      if (!(next & 0x80) && value <= 0xffffffffffffffffn) return value;
    }
    throw new Error("invalid LevelDB varint");
  }

  slice(): Buffer {
    const length = Number(this.varint());
    const end = this.position + length;
    if (!Number.isSafeInteger(length) || end > this.bytes.length) throw new Error("truncated LevelDB field");
    const data = this.bytes.subarray(this.position, end);
    this.position = end;
    return data;
  }
}

/** The write batch layout is fixed-width sequence and count, then typed operations. */
export function* readLevelDbLog(path: string, match: (key: Buffer) => boolean): Iterable<LogEntry> {
  for (const record of logRecords(readFileSync(path))) {
    if (record.length < 12) continue;
    const seq = record.readBigUInt64LE(0);
    const count = record.readUInt32LE(8);
    const reader = new RecordReader(record, 12);
    const entries: LogEntry[] = [];
    try {
      for (let i = 0; i < count; i++) {
        const valType = reader.byte();
        if (valType !== 0 && valType !== 1) throw new Error("invalid LevelDB value type");
        const key = reader.slice();
        const val = valType ? reader.slice() : Buffer.alloc(0);
        if (match(key)) entries.push({ key, val, valType, seq: seq + BigInt(i) });
      }
      if (reader.done) yield* entries;
    } catch {
      // A batch is atomic, including when an older batch contains bad data.
    }
  }
}

interface ManifestState { tables: Set<bigint>; log: bigint; previousLog: bigint }

/** Ignore obsolete tables and logs in a live profile when CURRENT is available. */
export function readLevelDbManifest(directory: string): ManifestState | undefined {
  try {
    const name = readFileSync(join(directory, "CURRENT"), "utf8").trim();
    if (!/^MANIFEST-[0-9]+$/.test(name)) return undefined;
    const tables = new Set<bigint>();
    let log: bigint | undefined;
    let previousLog = 0n;
    for (const record of logRecords(readFileSync(join(directory, name)))) {
      const reader = new RecordReader(record);
      while (!reader.done) {
        const tag = Number(reader.varint());
        switch (tag) {
          case 1: reader.slice(); break; // comparator
          case 2: log = reader.varint(); break;
          case 3: // next file number
          case 4: reader.varint(); break; // last sequence
          case 5: reader.varint(); reader.slice(); break; // compact pointer
          case 6: reader.varint(); tables.delete(reader.varint()); break;
          case 7: {
            reader.varint(); // level
            const table = reader.varint();
            reader.varint(); // size
            reader.slice(); // smallest key
            reader.slice(); // largest key
            tables.add(table);
            break;
          }
          case 9: previousLog = reader.varint(); break;
          default: return undefined;
        }
      }
    }
    return log === undefined ? undefined : { tables, log, previousLog };
  } catch {
    return undefined;
  }
}
