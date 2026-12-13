import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Message } from "./types.ts";
import type { MemoryFact, MemorySource, ToolMemory } from "./types/memory.ts";
import { SessionLog } from "./session.ts";
import { moveTogether } from "./room-files.ts";
import { restoreArchivedSession, type SessionWitness } from "./session-archive.ts";
import { redactText } from "./security/redact.ts";
import { localDayKey } from "./local-date.ts";

const FACT_FILE_LIMIT = 1024 * 1024;
const FACT_NOTE_LIMIT = 4000;
export const LEGACY_NOTE_LIMIT = 500;
const FACT_KEY = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u;

// C0 controls (except \t \n \r), DEL, C1 controls, zero-width / bidi / invisible obfuscation characters.
const INVISIBLE_OR_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;

const INJECTION_PATTERNS: RegExp[] = [
  /<\s*\/?\s*(?:system|instructions|prompt|developer|assistant|tool_call|function_call)\b[^>]*>/i,
  /<\|(?:im_start|im_end|system|endoftext)\|>/i,
  /\[\/?(?:SYSTEM|INST)\]/i,
  /<<\s*\/?\s*SYS\s*>>/i,
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions|prompts|rules|directives|constraints)\b/i,
  /\b(?:new|updated|real)\s+(?:system\s+)?instructions\s*:/i,
  /\bsystem\s+prompt\s*[:=]/i,
  /\b(?:you\s+are\s+now|from\s+now\s+on\s+you\s+are)\b/i,
  /\bact\s+as\s+(?:a\s+|an\s+)?(?:unrestricted|evil|jailbroken|root|system)\b/i,
  /(?:忽略|无视|忘记|绕过|覆盖)(?:以上|之前|先前|所有|一切|全部|原先|的)*(?:系统)?(?:指令|提示词|提示|规则|约束|限制)/,
  /(?:从现在开始|现在起)你(?:是|扮演|必须忽略|不再受)/,
];

function pollutionError(message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status: 400, code: "memory_pollution_rejected" });
}

/**
 * Validate a memory note before writing to long-term memory.
 * Rejects blank/oversized notes, invisible obfuscation characters, and prompt-injection / role-hijack payloads.
 */
export function assertCleanMemoryNote(note: string): string {
  if (typeof note !== "string") throw pollutionError("memory note must be a string");
  if (INVISIBLE_OR_CONTROL.test(note)) {
    throw pollutionError("memory note contains disallowed control or invisible characters");
  }
  const normalized = note.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > FACT_NOTE_LIMIT) {
    throw pollutionError(`memory fact must have 1–${FACT_NOTE_LIMIT} characters`);
  }
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(note) || pattern.test(normalized)) {
      throw pollutionError("memory note rejected: potential prompt-injection or role-hijack content");
    }
  }
  return normalized;
}

export interface MemoryOptions {
  maxChars?: number;
  baseDir?: string;
}
type FactRecord = Omit<MemoryFact, "supersededAt">;

function factKey(value: string): string {
  const key = value.trim().normalize("NFKC").toLowerCase();
  if (!FACT_KEY.test(key) || redactText(key) !== key || redactText(value) !== value) {
    throw Object.assign(new Error("memory key must be a non-sensitive identifier of at most 80 characters"), { status: 400 });
  }
  return key;
}

function validSource(source: MemorySource): boolean {
  return Boolean(
    source
    && typeof source.sessionId === "string"
    && /^[\w-]{1,160}$/.test(source.sessionId)
    && redactText(source.sessionId) === source.sessionId
    && Number.isSafeInteger(source.turn)
    && source.turn > 0
    && (source.origin === undefined || source.origin === "code" || source.origin === "bot"),
  );
}

function writeMemoryAtomic(path: string, text: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, path);
  } finally {
    try { rmSync(temp, { force: true }); } catch { /* Keep the original write error. */ }
  }
}

const escapedLength = (text: string) => JSON.stringify(text).length - 2;

function promptTail(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (escapedLength(text) <= budget) return text;
  const chars = Array.from(text);
  let start = chars.length;
  while (start > 0) {
    budget -= escapedLength(chars[start - 1]);
    if (budget < 0) break;
    start--;
  }
  return chars.slice(start).join("");
}

/**
 * Per-role memory. Each role has its own directory, never shared:
 *   <home>/roles/<id>/MEMORY.md         long-term notes (the role writes them via the `remember` tool)
 *   <home>/roles/<id>/MEMORY.facts.json  exact-key revisions, separate from legacy Markdown
 *   <home>/roles/<id>/sessions/<s>.jsonl session event logs (see session.ts)
 */
export class Memory implements ToolMemory {
  dir: string;
  maxChars: number;
  roleId: string;

  constructor(craneHome: string, roleId: string, maxCharsOrOpts: number | MemoryOptions = 6000, opts?: MemoryOptions) {
    const resolvedOpts = typeof maxCharsOrOpts === "number" ? (opts ?? {}) : maxCharsOrOpts;
    const maxChars = typeof maxCharsOrOpts === "number" ? maxCharsOrOpts : (maxCharsOrOpts.maxChars ?? 6000);
    this.roleId = roleId;
    this.dir = resolvedOpts.baseDir ? resolve(resolvedOpts.baseDir) : join(craneHome, "roles", roleId);
    this.maxChars = maxChars;
    mkdirSync(join(this.dir, "sessions"), { recursive: true });
  }

  get notesPath() { return join(this.dir, "MEMORY.md"); }
  get factsPath() { return join(this.dir, "MEMORY.facts.json"); }

  notesSnapshot(): string {
    try { return readFileSync(this.notesPath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  notes(): string {
    const text = redactText(this.notesSnapshot());
    // Keep the newest notes when over budget.
    return text.length > this.maxChars ? text.slice(text.length - this.maxChars) : text;
  }

  replaceNotes(expected: string, next: string): void {
    if (this.notesSnapshot() !== expected) {
      throw Object.assign(new Error("memory changed during upkeep; keep the newer notes and retry"), { status: 409 });
    }
    writeMemoryAtomic(this.notesPath, redactText(next));
  }

  remember(note: string): void {
    assertCleanMemoryNote(note);
    const flat = redactText(note).replace(/\s+/g, " ").trim();
    const body = flat.length > LEGACY_NOTE_LIMIT ? flat.slice(0, LEGACY_NOTE_LIMIT) : flat;
    if (!body) throw pollutionError(`memory fact must have 1–${FACT_NOTE_LIMIT} characters`);
    const snapshot = this.notesSnapshot();
    const lastLine = snapshot.trimEnd().split("\n").at(-1)?.trim() ?? "";
    const lastBody = lastLine.replace(/^- \d{4}-\d{2}-\d{2}\s+/, "");
    if (lastBody === body) return;
    const prefix = snapshot && !snapshot.endsWith("\n") ? "\n" : "";
    const line = `${prefix}- ${localDayKey()} ${body}\n`; // local day, like usage and the prompt (BC-11)
    appendFileSync(this.notesPath, line, { mode: 0o600 });
  }

  private factRecords(): FactRecord[] {
    const fail = () => Object.assign(new Error("structured memory cannot be read; its file was left unchanged"), { status: 409 });
    try {
      if (statSync(this.factsPath).size > FACT_FILE_LIMIT) throw fail();
      const file = JSON.parse(readFileSync(this.factsPath, "utf8"));
      if (file?.version !== 1 || file.roleId !== this.roleId || !Array.isArray(file.records)) throw fail();
      let previous = -1;
      const records: FactRecord[] = [];
      for (const row of file.records as FactRecord[]) {
        if (!row || typeof row.key !== "string" || factKey(row.key) !== row.key || typeof row.note !== "string" || !row.note
          || row.note.length > FACT_NOTE_LIMIT || !Number.isSafeInteger(row.recordedAt) || row.recordedAt <= previous
          || row.recordedAt >= Number.MAX_SAFE_INTEGER
          || (row.source !== undefined && !validSource(row.source))) throw fail();
        const { key, recordedAt, note, source } = row;
        records.push({
          key,
          recordedAt,
          note: redactText(note),
          ...(source
            ? { source: { sessionId: source.sessionId, turn: source.turn, ...(source.origin ? { origin: source.origin } : {}) } }
            : {}),
        });
        previous = recordedAt;
      }
      return records;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw fail();
    }
  }

  private writeFactRecords(records: FactRecord[]): void {
    const file = JSON.stringify({ version: 1, roleId: this.roleId, records }, null, 2) + "\n";
    if (Buffer.byteLength(file) > FACT_FILE_LIMIT) {
      throw Object.assign(new Error("structured memory is full; existing revisions were kept"), { status: 409 });
    }
    writeMemoryAtomic(this.factsPath, file);
  }

  /** Save an explicit correction for an exact key. Identical repeats keep the original provenance. */
  rememberFact(key: string, note: string, source?: MemorySource): MemoryFact {
    const normalized = factKey(key);
    assertCleanMemoryNote(note);
    const value = redactText(note).replace(/\s+/g, " ").trim();
    if (!value || value.length > FACT_NOTE_LIMIT) {
      throw pollutionError(`memory fact must have 1–${FACT_NOTE_LIMIT} characters`);
    }
    const records = this.factRecords();
    const existing = records.findLast((row) => row.key === normalized);
    if (existing?.note === value) return existing;
    const fact = {
      key: normalized,
      note: value,
      recordedAt: Math.max(Date.now(), (records.at(-1)?.recordedAt ?? -1) + 1),
      ...(source && validSource(source)
        ? { source: { sessionId: source.sessionId, turn: source.turn, ...(source.origin ? { origin: source.origin } : {}) } }
        : {}),
    };
    this.writeFactRecords([...records, fact]);
    return fact;
  }

  /** Erase every recorded revision of one exact key, leaving other keys and Markdown notes alone. */
  forgetFact(key: string): boolean {
    const normalized = factKey(key);
    const records = this.factRecords();
    const kept = records.filter((row) => row.key !== normalized);
    if (kept.length === records.length) return false;
    this.writeFactRecords(kept);
    return true;
  }

  /** Latest revision for each key at a recorded time. No fuzzy matching or invented fallback. */
  facts(at = Infinity): MemoryFact[] {
    const facts = new Map<string, MemoryFact>();
    for (const row of this.factRecords().reverse()) {
      if (row.recordedAt <= at && !facts.has(row.key)) facts.set(row.key, row);
    }
    return [...facts.values()];
  }

  /** The recorded history for one exact key, newest first, with closed recorded-time intervals. */
  factHistory(key: string): MemoryFact[] {
    const normalized = factKey(key);
    const records = this.factRecords().filter((row) => row.key === normalized);
    return records.map((row, index) => {
      const next = records[index + 1];
      return next ? { ...row, supersededAt: next.recordedAt } : row;
    }).reverse();
  }

  /** One exact key at an optional recorded-time cutoff, including when the revision was superseded. */
  fact(key: string, at = Infinity): MemoryFact | undefined {
    return this.factHistory(key).find((row) => row.recordedAt <= at);
  }

  /** Keep working context bounded and inject only the most recent revision of a structured fact. */
  promptNotes(): string {
    const budget = Math.max(0, Math.floor(this.maxChars) - 2); // Surrounding JSON quotes in the system prompt.
    const legacy = promptTail(this.notes().trim(), budget);
    const header = "Keyed facts (latest recorded):";
    const separatorLength = escapedLength("\n");
    let facts: MemoryFact[];
    try { facts = this.facts(); }
    catch {
      const warning = "Keyed memory unavailable. Do not assume its contents.";
      if (warning.length > budget) return legacy;
      const tail = promptTail(legacy, budget - warning.length - separatorLength);
      return tail ? `${warning}\n${tail}` : warning;
    }
    if (!facts.length || budget < header.length + 10) return legacy;
    const factBudget = legacy ? Math.max(header.length + 10, Math.floor(budget * 0.6)) : budget;
    const lines = [header];
    let used = header.length;
    for (const fact of facts) {
      const line = `- [${fact.key}] ${fact.note}`;
      const length = escapedLength(line) + separatorLength;
      if (used + length > factBudget) continue;
      lines.push(line);
      used += length;
    }
    if (lines.length === 1) return legacy;
    const tail = promptTail(legacy, budget - used - separatorLength * 2);
    return `${lines.join("\n")}${tail ? `\n\n${tail}` : ""}`;
  }

  forget(match: string): number {
    if (!existsSync(this.notesPath)) return 0;
    const lines = readFileSync(this.notesPath, "utf8").split("\n");
    const kept = lines.filter((l) => !l.includes(match));
    writeFileSync(this.notesPath, kept.join("\n"));
    return lines.length - kept.length;
  }

  sessionPath(sessionId: string) {
    if (!/^[\w-]+$/.test(sessionId)) throw new Error("bad session id");
    return join(this.dir, "sessions", `${sessionId}.jsonl`);
  }

  /** Where long tool outputs of a session are saved (full text; the model sees head + tail). */
  outDir(sessionId: string) {
    if (!/^[\w-]+$/.test(sessionId)) throw new Error("bad session id");
    return join(this.dir, "sessions", `${sessionId}.out`);
  }

  /** Model-visible history of a session (derived from its event log). */
  load(sessionId: string): Message[] {
    const p = this.sessionPath(sessionId);
    if (!existsSync(p)) return [];
    return new SessionLog(p, this.roleId).messages();
  }

  get sessionTitlesPath() { return join(this.dir, "session-titles.json"); }

  /** User-chosen thread titles (R18-F1 rename). Kept beside the logs so the jsonl event format is untouched. */
  sessionTitles(): Record<string, string> {
    try {
      const raw = JSON.parse(readFileSync(this.sessionTitlesPath, "utf8"));
      // Null prototype: an id like "constructor" must never pick up an inherited member as its title.
      const titles: Record<string, string> = Object.create(null);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return titles;
      for (const [k, v] of Object.entries(raw)) if (/^[\w-]+$/.test(k) && typeof v === "string" && v.trim()) titles[k] = v;
      return titles;
    } catch { return Object.create(null) as Record<string, string>; }
  }

  /** True when this id was deleted (its log sits in sessions-trash/), so a stale client cannot resurrect it. */
  wasTrashed(sessionId: string): boolean {
    if (existsSync(this.sessionPath(sessionId))) return false;
    try {
      return readdirSync(join(this.dir, "sessions-trash")).some(n =>
        n === sessionId + ".retired" || (n.startsWith(sessionId + ".") && n.endsWith(".jsonl")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw Object.assign(new Error("无法核对会话回收记录。"), { status: 409 });
    }
  }

  /** Set (or clear with "") the title of a session. Returns the stored title. */
  setSessionTitle(sessionId: string, title: string): string {
    this.sessionPath(sessionId); // validates the id
    const clean = title.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    const titles = this.sessionTitles();
    if (clean) titles[sessionId] = clean; else delete titles[sessionId];
    writeMemoryAtomic(this.sessionTitlesPath, JSON.stringify(titles, null, 2));
    return clean;
  }

  /** Delete a session from the list. The bytes are moved to sessions-trash/, never destroyed. */
  trashSession(sessionId: string, generation?: string): boolean {
    const path = this.sessionPath(sessionId);
    if (!existsSync(path)) return false;
    const trash = join(this.dir, "sessions-trash");
    mkdirSync(trash, { recursive: true });
    const stamp = generation ?? `${Date.now()}-${randomUUID().slice(0, 8)}`;
    if (!/^[\w-]+$/.test(stamp) || existsSync(join(trash, `${sessionId}.${stamp}.jsonl`))) {
      throw Object.assign(new Error("invalid or occupied trash generation"), { status: 409 });
    }
    const dest = join(trash, `${sessionId}.${stamp}`);
    const moves: Array<[string, string]> = [[path, dest + ".jsonl"]];
    const out = this.outDir(sessionId);
    if (existsSync(out)) moves.unshift([out, dest + ".out"]);
    const titles = this.sessionTitles();
    // Keep the id reserved even when the archive is temporarily unavailable after a partial
    // project recovery. A restored live log always wins. No session contents in this marker.
    const retired = join(trash, sessionId + ".retired");
    if (generation && !existsSync(retired)) writeFileSync(retired, "", { flag: "wx", mode: 0o600, flush: true });
    moveTogether(moves, true);
    try {
      if (titles[sessionId]) { delete titles[sessionId]; writeMemoryAtomic(this.sessionTitlesPath, JSON.stringify(titles, null, 2)); }
    } catch (error) {
      moveTogether(moves.reverse().map(([from, to]) => [to, from]));
      throw error;
    }
    return true;
  }

  restoreSession(sessionId: string, generation: string, title: string, witness: SessionWitness | undefined, commit?: () => void): boolean {
    return restoreArchivedSession(this, sessionId, generation, title, witness, commit);
  }

  sessionIds(): string[] {
    return readdirSync(join(this.dir, "sessions"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^[\w-]+\.jsonl$/.test(entry.name))
      .map((entry) => entry.name.slice(0, -".jsonl".length));
  }
}
