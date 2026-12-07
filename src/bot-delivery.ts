import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type DeliveryStatus = "sending" | "accepted" | "done" | "uncertain" | "failed_not_accepted";

export type DeliveryRecord = {
  botId: string;
  requestId: string;
  fingerprint: string;
  status: DeliveryStatus;
  version?: number;
  text?: string;
  error?: string;
  sessionId?: string;
  prompt?: string;
  model?: string;
  runId?: string;
  baselineCount?: number;
  baselineLastId?: string;
  baselineLastTs?: number;
  /** RB2 BU-09 (optional): the turn was stopped; status is done and text holds the part streamed before the stop. */
  cancelled?: boolean;
  /** QA1 NT-PERF-04 (optional): the upstream had already streamed output for this turn (it was accepted and may be billed). */
  upstreamOutput?: boolean;
  createdAt: number;
  updatedAt: number;
};

export interface DeliveryMeta {
  sessionId?: string;
  prompt?: string;
  model?: string;
  baselineCount?: number;
  baselineLastId?: string;
  baselineLastTs?: number;
}

function writeRawLinesAtomic(file: string, lines: string[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = lines.length ? `${lines.join("\n")}\n` : "";
  try {
    writeFileSync(tmp, payload, "utf8");
    renameSync(tmp, file);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function writeJsonlCompact(file: string, records: DeliveryRecord[]): void {
  writeRawLinesAtomic(file, records.map((record) => JSON.stringify(record)));
}

export class BotDelivery {
  private file: string;
  private legacyFile: string;
  private entries = new Map<string, DeliveryRecord>();
  private appendedLines = 0;

  constructor(home: string) {
    mkdirSync(home, { recursive: true });
    this.legacyFile = join(home, "bot-delivery.json");
    this.file = join(home, "bot-delivery.jsonl");

    if (existsSync(this.legacyFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.legacyFile, "utf8"));
        const rows = Array.isArray(parsed?.entries) ? parsed.entries : [];
        for (const row of rows) {
          const normalized = this.normalize(row);
          if (normalized) this.entries.set(this.keyOf(normalized.botId, normalized.requestId), normalized);
        }
      } catch {
        // Ignore corrupt legacy snapshot and recover from JSONL log.
      }
    }

    if (existsSync(this.file)) {
      const raw = readFileSync(this.file, "utf8");
      const lines = raw.split(/\r?\n/);
      const validRawLines: string[] = [];
      let needsRepair = raw.length > 0 && !raw.endsWith("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const normalized = this.normalize(parsed);
          if (normalized) {
            this.entries.set(this.keyOf(normalized.botId, normalized.requestId), normalized);
            validRawLines.push(trimmed);
            this.appendedLines++;
          } else {
            needsRepair = true;
          }
        } catch {
          needsRepair = true;
        }
      }
      // Strip any crash-truncated partial fragment & restore newline boundary BEFORE accepting new appends.
      if (needsRepair) {
        writeRawLinesAtomic(this.file, validRawLines);
        this.appendedLines = validRawLines.length;
      }
    } else if (this.entries.size > 0) {
      writeJsonlCompact(this.file, [...this.entries.values()]);
      this.appendedLines = this.entries.size;
    }
  }

  private keyOf(botId: string, requestId: string): string {
    return `${botId}/${requestId}`;
  }

  private normalize(raw: unknown): DeliveryRecord | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.botId !== "string" || typeof r.requestId !== "string" || typeof r.fingerprint !== "string") return null;
    const status = r.status;
    if (status !== "sending" && status !== "accepted" && status !== "done" && status !== "uncertain" && status !== "failed_not_accepted") {
      return null;
    }
    const now = Date.now();
    return {
      botId: r.botId,
      requestId: r.requestId,
      fingerprint: r.fingerprint,
      status,
      ...(typeof r.version === "number" && Number.isFinite(r.version) ? { version: r.version } : {}),
      ...(typeof r.text === "string" ? { text: r.text } : {}),
      ...(typeof r.error === "string" ? { error: r.error } : {}),
      ...(typeof r.sessionId === "string" ? { sessionId: r.sessionId } : {}),
      ...(typeof r.prompt === "string" ? { prompt: r.prompt } : {}),
      ...(typeof r.model === "string" ? { model: r.model } : {}),
      ...(typeof r.runId === "string" ? { runId: r.runId } : {}),
      ...(typeof r.baselineCount === "number" && Number.isFinite(r.baselineCount) ? { baselineCount: r.baselineCount } : {}),
      ...(typeof r.baselineLastId === "string" ? { baselineLastId: r.baselineLastId } : {}),
      ...(typeof r.baselineLastTs === "number" && Number.isFinite(r.baselineLastTs) ? { baselineLastTs: r.baselineLastTs } : {}),
      ...(r.cancelled === true ? { cancelled: true } : {}),
      ...(r.upstreamOutput === true ? { upstreamOutput: true } : {}),
      createdAt: typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : now,
      updatedAt: typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : now,
    };
  }

  private commit(key: string, entry: DeliveryRecord): DeliveryRecord {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, "utf8");
    this.entries.set(key, entry);
    this.appendedLines++;
    if (this.appendedLines > Math.max(4000, this.entries.size * 4)) {
      writeJsonlCompact(this.file, [...this.entries.values()]);
      this.appendedLines = this.entries.size;
    }
    return entry;
  }

  get(botId: string, requestId: string): DeliveryRecord | undefined {
    return this.entries.get(this.keyOf(botId, requestId));
  }

  listForBot(botId: string, sessionId?: string): DeliveryRecord[] {
    const out: DeliveryRecord[] = [];
    for (const entry of this.entries.values()) {
      if (entry.botId !== botId) continue;
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      out.push(entry);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  resolve(
    botId: string,
    requestId: string,
    patch: { status: DeliveryStatus; text?: string; error?: string; sessionId?: string; runId?: string; cancelled?: boolean; upstreamOutput?: boolean },
    opts?: { expectedVersion?: number },
  ): DeliveryRecord | undefined {
    const key = this.keyOf(botId, requestId);
    const current = this.entries.get(key);
    if (!current) return undefined;
    if (opts?.expectedVersion !== undefined && (current.version ?? 0) !== opts.expectedVersion) {
      return current;
    }
    if (current.status === "done" && patch.status !== "done") {
      return current;
    }
    const next: DeliveryRecord = {
      ...current,
      status: patch.status,
      version: (current.version ?? 0) + 1,
      ...(patch.text !== undefined ? { text: patch.text } : {}),
      ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
      ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
      ...(patch.cancelled ? { cancelled: true } : {}),
      ...(patch.upstreamOutput ? { upstreamOutput: true } : {}),
      updatedAt: Date.now(),
    };
    if (patch.error !== undefined) next.error = patch.error;
    else if (patch.status === "done" || patch.status === "accepted" || patch.status === "sending") delete next.error;
    return this.commit(key, next);
  }

  start(botId: string, requestId: string, payload: unknown, meta?: DeliveryMeta) {
    if (!/^[\w-]{1,128}$/.test(requestId)) throw Object.assign(new Error("invalid Bot request id"), { status: 400 });
    const key = this.keyOf(botId, requestId);
    const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const current = this.entries.get(key);
    if (current) {
      if (current.fingerprint !== fingerprint) throw Object.assign(new Error("Bot request id has already been used"), { status: 409 });
      if (current.status !== "failed_not_accepted") {
        return { created: false as const, current };
      }
    }
    const now = Date.now();
    const nextVersion = (current?.version ?? 0) + 1;
    const initial: DeliveryRecord = current
      ? {
          ...current,
          status: "sending",
          version: nextVersion,
          updatedAt: now,
          ...(meta?.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
          ...(meta?.prompt !== undefined ? { prompt: meta.prompt } : {}),
          ...(meta?.model !== undefined ? { model: meta.model } : {}),
          ...(meta?.baselineCount !== undefined ? { baselineCount: meta.baselineCount } : {}),
          ...(meta?.baselineLastId !== undefined ? { baselineLastId: meta.baselineLastId } : {}),
          ...(meta?.baselineLastTs !== undefined ? { baselineLastTs: meta.baselineLastTs } : {}),
        }
      : {
          botId,
          requestId,
          fingerprint,
          status: "sending",
          version: nextVersion,
          ...(meta?.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
          ...(meta?.prompt !== undefined ? { prompt: meta.prompt } : {}),
          ...(meta?.model !== undefined ? { model: meta.model } : {}),
          ...(meta?.baselineCount !== undefined ? { baselineCount: meta.baselineCount } : {}),
          ...(meta?.baselineLastId !== undefined ? { baselineLastId: meta.baselineLastId } : {}),
          ...(meta?.baselineLastTs !== undefined ? { baselineLastTs: meta.baselineLastTs } : {}),
          createdAt: now,
          updatedAt: now,
        };
    if ("error" in initial) delete initial.error;
    delete initial.upstreamOutput;
    this.commit(key, initial);
    const update = (
      status: Exclude<DeliveryStatus, "sending">,
      text?: string,
      extra?: string | { error?: string; sessionId?: string; runId?: string; cancelled?: boolean; upstreamOutput?: boolean },
    ) => {
      const errorMsg = typeof extra === "string" ? extra : extra?.error;
      const cancelled = typeof extra === "string" ? undefined : extra?.cancelled;
      const sessionId = typeof extra === "string" ? undefined : extra?.sessionId;
      const runId = typeof extra === "string" ? undefined : extra?.runId;
      const upstreamOutput = typeof extra === "string" ? undefined : extra?.upstreamOutput;
      return this.resolve(botId, requestId, {
        status,
        ...(text !== undefined ? { text } : {}),
        ...(errorMsg !== undefined ? { error: errorMsg } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(cancelled ? { cancelled } : {}),
        ...(upstreamOutput ? { upstreamOutput } : {}),
      })!;
    };
    return { created: true as const, retried: Boolean(current), update };
  }
}

/** QA1 NT-PERF-04: shown in the transcript and on the delivery when Crane died after the upstream started answering. */
const INTERRUPTED_BOT_TURN = "回复在途中中断（Crane 退出或重启）。上游已开始回复，可能已计费；请先核对，确认需要时再重发。";

type TranscriptStore = {
  getMessages(botId: string, scope?: string): Array<{ id: number | string }>;
  appendMessages(botId: string, items: Array<{ id?: number | string; type: "user" | "assistant" | "error"; text: string }>, scope?: string): unknown;
};

/**
 * QA1 NT-PERF-04: an owned Bot turn whose upstream already streamed output, with no reply in the transcript and nothing
 * running (Crane was killed mid-reply). It was accepted and may be billed, so it is uncertain, never "retry"; the user's
 * message goes back into the transcript (once) with a note, so it does not vanish.
 */
export function settleInterruptedDelivery(delivery: BotDelivery, bots: TranscriptStore, rec: DeliveryRecord, scope: string | undefined, version: number): DeliveryRecord {
  if (rec.prompt && !bots.getMessages(rec.botId, scope).some((row) => String(row.id) === rec.requestId)) {
    bots.appendMessages(rec.botId, [
      { id: rec.requestId, type: "user", text: rec.prompt },
      { id: `${rec.requestId}:interrupted`, type: "error", text: INTERRUPTED_BOT_TURN },
    ], scope);
  }
  return delivery.resolve(rec.botId, rec.requestId, { status: "uncertain", error: INTERRUPTED_BOT_TURN }, { expectedVersion: version }) ?? rec;
}
