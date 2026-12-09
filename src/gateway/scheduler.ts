import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { isPlainObject } from "../http-status.ts";
import { loadStateFile } from "../store-guard.ts";

export type ScheduledTaskKind = "quota" | "checkin" | "warmup";

export interface ScheduledTaskRecord {
  taskId: string;
  kind: ScheduledTaskKind;
  targetId: string;
  intervalMs: number;
  lastRunAt?: number;
  nextRunAt: number;
  consecutiveFailures: number;
  paused: boolean;
  lastError?: string;
  lastResult?: string;
}

export interface TaskRegistration {
  taskId: string;
  kind: ScheduledTaskKind;
  targetId: string;
  intervalMs: number;
  run: () => Promise<{ ok: boolean; message?: string }>;
}

interface SchedulerStateFile {
  version: 1;
  tasks: Record<string, ScheduledTaskRecord>;
}

const MAX_CONSECUTIVE_CHECKIN_FAILURES = 3;

/**
 * Persistent staggered background scheduler for:
 *  - Quota probing (idle/active accounts)
 *  - Daily plugin Check-in (auto-pauses after 3 consecutive failures with notice)
 *  - Prompt-cache / cold-start Warmups
 */
export class GatewayScheduler {
  readonly file: string;
  private tasks = new Map<string, ScheduledTaskRecord>();
  private runners = new Map<string, TaskRegistration>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private onPauseNotice?: (task: ScheduledTaskRecord) => void;
  private random: () => number;
  /** False after a corrupt scheduler.json could not be moved aside: run in memory, never write over it. */
  private persist = true;

  constructor(home: string, opts: { onPauseNotice?: (task: ScheduledTaskRecord) => void; random?: () => number } = {}) {
    this.file = join(home, "state", "scheduler.json");
    this.onPauseNotice = opts.onPauseNotice;
    this.random = opts.random ?? Math.random;
    this.load();
  }

  private load() {
    this.tasks.clear();
    // Truncated / hand-broken / unknown version: kept as scheduler.json.corrupt-<time>, then rebuilt from the registrations.
    const loaded = loadStateFile(this.file, (v) => isPlainObject(v) && v.version === 1 && isPlainObject(v.tasks));
    this.persist = loaded.persist;
    const raw = loaded.value as { tasks: Record<string, unknown> } | undefined;
    if (!raw) return;
    for (const [id, t] of Object.entries<any>(raw.tasks)) {
      if (!t || typeof t !== "object" || typeof t.taskId !== "string") continue;
      this.tasks.set(id, {
        taskId: t.taskId,
        kind: t.kind === "checkin" || t.kind === "warmup" ? t.kind : "quota",
        targetId: String(t.targetId ?? ""),
        intervalMs: Math.max(5_000, Number(t.intervalMs) || 300_000),
        ...(typeof t.lastRunAt === "number" ? { lastRunAt: t.lastRunAt } : {}),
        nextRunAt: typeof t.nextRunAt === "number" ? t.nextRunAt : Date.now() + 60_000,
        consecutiveFailures: Number.isInteger(t.consecutiveFailures) ? t.consecutiveFailures : 0,
        paused: t.paused === true,
        ...(typeof t.lastError === "string" ? { lastError: t.lastError } : {}),
        ...(typeof t.lastResult === "string" ? { lastResult: t.lastResult } : {}),
      });
    }
  }

  private save() {
    if (!this.persist) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const payload: SchedulerStateFile = {
      version: 1,
      tasks: Object.fromEntries(this.tasks.entries()),
    };
    writeJsonAtomic(this.file, payload, 0o600);
  }

  /** Compute interval with ±15% random jitter to stagger wakeups. */
  private jitteredNext(intervalMs: number, now: number): number {
    const jitterFactor = 1 + (this.random() * 0.3 - 0.15);
    return now + Math.max(1_000, Math.round(intervalMs * jitterFactor));
  }

  register(reg: TaskRegistration, now = Date.now()): ScheduledTaskRecord {
    this.runners.set(reg.taskId, reg);
    let rec = this.tasks.get(reg.taskId);
    if (!rec) {
      rec = {
        taskId: reg.taskId,
        kind: reg.kind,
        targetId: reg.targetId,
        intervalMs: Math.max(5_000, reg.intervalMs),
        nextRunAt: this.jitteredNext(reg.intervalMs, now),
        consecutiveFailures: 0,
        paused: false,
      };
      this.tasks.set(reg.taskId, rec);
      this.save();
    } else {
      rec.intervalMs = Math.max(5_000, reg.intervalMs);
      this.save();
    }
    return structuredClone(rec);
  }

  unregister(taskId: string) {
    this.runners.delete(taskId);
    if (this.tasks.delete(taskId)) this.save();
  }

  resume(taskId: string, now = Date.now()): ScheduledTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec) return null;
    rec.paused = false;
    rec.consecutiveFailures = 0;
    rec.lastError = undefined;
    rec.nextRunAt = now;
    this.save();
    return structuredClone(rec);
  }

  list(): ScheduledTaskRecord[] {
    return [...this.tasks.values()].map((t) => structuredClone(t));
  }

  async triggerNow(taskId: string, now = Date.now()): Promise<ScheduledTaskRecord | null> {
    const rec = this.tasks.get(taskId);
    const runner = this.runners.get(taskId);
    if (!rec || !runner) return null;
    rec.lastRunAt = now;
    try {
      const res = await runner.run();
      if (res.ok) {
        rec.consecutiveFailures = 0;
        rec.lastError = undefined;
        rec.lastResult = res.message ?? "ok";
      } else {
        this.recordFailure(rec, res.message ?? "failed");
      }
    } catch (e: any) {
      this.recordFailure(rec, String(e?.message ?? e));
    }
    rec.nextRunAt = this.jitteredNext(rec.intervalMs, now);
    this.save();
    return structuredClone(rec);
  }

  private recordFailure(rec: ScheduledTaskRecord, err: string) {
    rec.consecutiveFailures += 1;
    rec.lastError = err.slice(0, 300);
    if (rec.kind === "checkin" && rec.consecutiveFailures >= MAX_CONSECUTIVE_CHECKIN_FAILURES) {
      rec.paused = true;
      try { this.onPauseNotice?.(structuredClone(rec)); } catch {}
    }
  }

  async runDueTasks(now = Date.now()): Promise<ScheduledTaskRecord[]> {
    const ran: ScheduledTaskRecord[] = [];
    for (const [id, rec] of this.tasks) {
      if (rec.paused || rec.nextRunAt > now) continue;
      if (!this.runners.has(id)) continue;
      const updated = await this.triggerNow(id, now);
      if (updated) ran.push(updated);
    }
    return ran;
  }

  start(pollMs = 30_000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runDueTasks().catch(() => {});
    }, pollMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
