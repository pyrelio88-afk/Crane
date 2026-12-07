/**
 * 防篡改审计日志（G0-e）：~/.crane/audit.jsonl，每行一条 JSON，带前一行的哈希（哈希链）。
 *
 * 记录：审批决定、计划审批、模式切换、权限规则变更（"始终允许"写入）、MCP 固定/变更/复核、钥匙串增删。
 * hash = sha256(prev + "\n" + 规范化 JSON(本行除 hash 外的字段))；第一行 prev = "0"*64。
 * `crane audit verify` 逐行重算：改动、删除、插入、调换任意一行都会在那一行报错。
 *
 * 诚实说明：哈希链只能发现"悄悄改了一行"。本机恶意软件若有写权限，可以把整条链重算后整体替换；
 * 要防这个需要把链头哈希存到别处（比如定期发到手机），这是后续工作。
 */
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { redactDeep } from "./redact.ts";

export const GENESIS = "0".repeat(64);

export type AuditKind =
  | "approval" | "plan_approval" | "mode_change" | "permission_change"
  | "mcp_pinned" | "mcp_changed" | "mcp_approved"
  | "keychain_set" | "keychain_removed" | (string & {});

export interface AuditEntry { seq: number; ts: string; kind: AuditKind; role?: string; data: Record<string, unknown>; prev: string; hash: string }

/** JSON with object keys sorted at every level, so the hash does not depend on key order. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().filter((k) => (v as any)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

export const entryHash = (e: Omit<AuditEntry, "hash">) => createHash("sha256").update(`${e.prev}\n${canonical(e)}`).digest("hex");

/** Last complete line of a file without reading all of it. */
function lastLine(path: string): string | null {
  if (!existsSync(path)) return null;
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (!size) return null;
    let chunk = 4096, text = "";
    for (;;) {
      const start = Math.max(0, size - chunk);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8");
      const lines = text.split("\n").filter((l) => l.trim());
      if (lines.length >= 2 || start === 0) return lines.length ? lines[lines.length - 1] : null;
      chunk *= 4;
    }
  } finally { closeSync(fd); }
}

export class AuditLog {
  path: string;
  constructor(home: string) { this.path = join(home, "audit.jsonl"); }

  /** Append one entry, chained to the current last line (re-read each time: several Crane objects may share a home). */
  append(kind: AuditKind, data: Record<string, unknown>, role?: string): AuditEntry {
    mkdirSync(dirname(this.path), { recursive: true });
    let prev = GENESIS, seq = 0;
    const last = lastLine(this.path);
    if (last) {
      try { const p = JSON.parse(last); prev = String(p.hash); seq = Number(p.seq) || 0; }
      catch { prev = createHash("sha256").update(last).digest("hex"); } // torn line: chain to its raw bytes; verify reports it
    }
    const base = { seq: seq + 1, ts: new Date().toISOString(), kind, ...(role ? { role } : {}), data: redactDeep(data), prev };
    const entry: AuditEntry = { ...base, hash: entryHash(base) };
    appendFileSync(this.path, JSON.stringify(entry) + "\n", { mode: 0o600 });
    return entry;
  }

  entries(): AuditEntry[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8").split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null as any; } });
  }

  /** The last n entries; n must be a positive integer (0, a negative or NaN would otherwise slice the whole chain). */
  tail(n = 20): AuditEntry[] { return this.entries().filter(Boolean).slice(-(Number.isInteger(n) && n > 0 ? n : 20)); }

  /** Recompute the chain. ok=false names the first bad line (1-based) and why. */
  verify(): { ok: boolean; count: number; line?: number; reason?: string; head?: string } {
    if (!existsSync(this.path)) return { ok: true, count: 0, head: GENESIS };
    const lines = readFileSync(this.path, "utf8").split("\n").filter((l) => l.trim());
    let prev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let e: AuditEntry;
      try { e = JSON.parse(lines[i]); } catch { return { ok: false, count: lines.length, line: i + 1, reason: "not valid JSON (torn or edited line)" }; }
      if (e.prev !== prev) return { ok: false, count: lines.length, line: i + 1, reason: "prev hash does not match the line before (a line was removed, inserted or reordered)" };
      if (e.seq !== i + 1) return { ok: false, count: lines.length, line: i + 1, reason: `sequence number ${e.seq}, expected ${i + 1}` };
      const { hash, ...rest } = e;
      if (entryHash(rest) !== hash) return { ok: false, count: lines.length, line: i + 1, reason: "content does not match its hash (the line was edited)" };
      prev = hash;
    }
    return { ok: true, count: lines.length, head: prev };
  }
}
