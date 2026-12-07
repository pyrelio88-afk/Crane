import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { writeJsonAtomic } from "./fs/atomic.ts";

/**
 * 自动化：给某个角色定时布置任务。每个自动化有自己固定的一段对话（auto-<id>），
 * 到点就在那段对话里开一轮，结果和普通对话一样留在侧栏里；需要审批时照常进「需要你」。
 * 时间按本机时区。
 */
export interface Schedule {
  /** once = a one-off follow-up: it fires at `date` `at` and then turns itself off. */
  kind: "daily" | "weekly" | "interval" | "once";
  date?: string;          // "YYYY-MM-DD"（once）
  at?: string;            // "HH:MM"（daily / weekly）
  days?: number[];        // 0=周日 … 6=周六（weekly）
  everyMin?: number;      // interval，至少 15 分钟
}

export interface Automation {
  id: string;
  role: string;
  title: string;
  prompt: string;
  schedule: Schedule;
  enabled: boolean;
  created: number;
  lastRun?: number;
  /** started → done | passed (the role replied "(pass)": nothing to report) | error; skipped-busy when the thread was busy. */
  lastStatus?: "started" | "done" | "passed" | "skipped-busy" | "error";
  lastError?: string;
  sessionId: string;
}

export const AUTOMATION_STATUSES = ["started", "done", "passed", "skipped-busy", "error"];
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validSchedule(s: any): Schedule {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw Object.assign(new Error("schedule required"), { status: 400 });
  if (s.kind === "interval") {
    const m = s.everyMin;
    if (typeof m !== "number" || !Number.isInteger(m) || m < 15 || m > 7 * 24 * 60) throw Object.assign(new Error("everyMin must be 15 … 10080"), { status: 400 });
    return { kind: "interval", everyMin: m };
  }
  if (s.kind === "once") {
    if (typeof s.at !== "string" || !HHMM.test(s.at)) throw Object.assign(new Error("at must be HH:MM"), { status: 400 });
    const m = typeof s.date === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.date) : null;
    const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
    if (!m || !d || d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3]))
      throw Object.assign(new Error("once needs date as YYYY-MM-DD"), { status: 400 });
    return { kind: "once", date: s.date, at: s.at };
  }
  if (s.kind === "daily" || s.kind === "weekly") {
    if (typeof s.at !== "string" || !HHMM.test(s.at)) throw Object.assign(new Error("at must be HH:MM"), { status: 400 });
    if (s.kind === "daily") return { kind: "daily", at: s.at };
    if (!Array.isArray(s.days) || !s.days.length || !s.days.every((d: unknown) => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6))
      throw Object.assign(new Error("weekly needs days as integers 0 … 6"), { status: 400 });
    const days = [...new Set<number>(s.days)].sort((a, b) => a - b);
    return { kind: "weekly", at: s.at, days };
  }
  throw Object.assign(new Error("schedule.kind must be daily, weekly, interval or once"), { status: 400 });
}

function validInput(input: any, partial = false) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("automation must be an object"), { status: 400 });
  if ((!partial || input.role !== undefined) && (typeof input.role !== "string" || !/^[\w-]+$/.test(input.role))) throw Object.assign(new Error("role must be a role id"), { status: 400 });
  if ((!partial || input.prompt !== undefined) && (typeof input.prompt !== "string" || !input.prompt.trim())) throw Object.assign(new Error("prompt required"), { status: 400 });
  if (input.title !== undefined && typeof input.title !== "string") throw Object.assign(new Error("title must be a string"), { status: 400 });
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw Object.assign(new Error("enabled must be a boolean"), { status: 400 });
}

function validAutomation(a: any): a is Automation {
  try {
    validInput(a);
    validSchedule(a.schedule);
    const timestamp = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && Number.isFinite(new Date(n).getTime());
    return typeof a.id === "string" && /^[\w-]+$/.test(a.id) && a.sessionId === `auto-${a.id}`
      && typeof a.title === "string" && typeof a.enabled === "boolean" && timestamp(a.created)
      && (a.lastRun === undefined || timestamp(a.lastRun))
      && (a.lastStatus === undefined || AUTOMATION_STATUSES.includes(a.lastStatus))
      && (a.lastError === undefined || typeof a.lastError === "string");
  } catch { return false; }
}

/** Next fire time strictly after `from` (epoch ms, local time). */
export function onceAt(s: Schedule): number {
  const [y, mo, d] = s.date!.split("-").map(Number); const [h, m] = s.at!.split(":").map(Number);
  return new Date(y, mo - 1, d, h, m, 0, 0).getTime();
}

export function nextRun(a: Pick<Automation, "schedule" | "lastRun" | "created">, from = Date.now()): number {
  const s = a.schedule;
  // a follow-up fires once: due at its time (even if that passed while Crane was off), never again after a run
  if (s.kind === "once") return a.lastRun !== undefined && a.lastRun >= a.created ? Number.MAX_SAFE_INTEGER : onceAt(s);
  if (s.kind === "interval") {
    const base = a.lastRun ?? a.created;
    const step = s.everyMin! * 60_000;
    let t = base + step;
    if (t <= from) t = from + (step - ((from - base) % step || step));
    return t;
  }
  const [h, m] = s.at!.split(":").map(Number);
  const d = new Date(from);
  for (let i = 0; i < 8; i++) {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, h, m, 0, 0);
    if (c.getTime() <= from) continue;
    if (s.kind === "weekly" && !s.days!.includes(c.getDay())) continue;
    return c.getTime();
  }
  return from + 86_400_000;
}

export function describe(s: Schedule): string {
  if (s.kind === "once") { const d = new Date(onceAt(s)); return `${d.getMonth() + 1}月${d.getDate()}日 ${s.at} · 一次`; }
  if (s.kind === "interval") return s.everyMin! % 60 === 0 ? `每 ${s.everyMin! / 60} 小时` : `每 ${s.everyMin} 分钟`;
  if (s.kind === "daily") return `每天 ${s.at}`;
  const names = "日一二三四五六";
  const days = s.days!.length === 5 && [1, 2, 3, 4, 5].every((x) => s.days!.includes(x)) ? "工作日" : "每周" + s.days!.map((x) => names[x]).join("、");
  return `${days} ${s.at}`;
}

export class Automations {
  file: string;
  private timer?: ReturnType<typeof setInterval>;
  constructor(home: string) { this.file = join(home, "automations.json"); }

  private readItems(): unknown[] {
    if (!existsSync(this.file)) return [];
    try { const d = JSON.parse(readFileSync(this.file, "utf8")); return Array.isArray(d?.items) ? d.items : []; } catch { return []; }
  }
  // One damaged record must not break the list API or stop other tasks in the timer.
  list(): Automation[] { return this.readItems().filter(validAutomation); }
  private save(items: Automation[]) {
    // Keep rejected records on disk for repair rather than silently deleting user data.
    const invalid = this.readItems().filter((a) => !validAutomation(a));
    mkdirSync(join(this.file, ".."), { recursive: true });
    writeJsonAtomic(this.file, { version: 1, items: [...items, ...invalid] });
  }
  get(id: string) { return this.list().find((a) => a.id === id); }

  view(a: Automation) { return { ...a, next: a.enabled ? nextRun(a) : null, when: describe(a.schedule) }; }

  create(input: { role: string; title?: string; prompt: string; schedule: any; enabled?: boolean }): Automation {
    validInput(input);
    const schedule = validSchedule(input.schedule);
    if (schedule.kind === "once" && onceAt(schedule) < Date.now() - 60_000) throw Object.assign(new Error("that time has already passed"), { status: 400 });
    const id = randomBytes(4).toString("hex");
    const a: Automation = {
      id, role: input.role, title: (input.title?.trim() || input.prompt.trim().slice(0, 24)).slice(0, 60), prompt: input.prompt.trim().slice(0, 8000),
      schedule, enabled: input.enabled !== false, created: Date.now(), sessionId: `auto-${id}`,
    };
    this.save([...this.list(), a]);
    return a;
  }

  update(id: string, patch: any): Automation {
    validInput(patch, true);
    const items = this.list();
    const a = items.find((x) => x.id === id);
    if (!a) throw Object.assign(new Error("no such automation"), { status: 404 });
    if (typeof patch.title === "string" && patch.title.trim()) a.title = patch.title.trim().slice(0, 60);
    if (typeof patch.prompt === "string" && patch.prompt.trim()) a.prompt = patch.prompt.trim().slice(0, 8000);
    if (patch.schedule !== undefined) a.schedule = validSchedule(patch.schedule);
    if (typeof patch.enabled === "boolean") a.enabled = patch.enabled;
    this.save(items);
    return a;
  }

  remove(id: string): boolean {
    const items = this.list();
    if (!items.some((a) => a.id === id)) return false;
    this.save(items.filter((a) => a.id !== id));
    return true;
  }

  /** How a started run ended, from its final reply and the turn's done status. */
  finish(id: string, outcome: { text?: string; status?: string; error?: string }) {
    const a = this.get(id);
    if (!a || a.lastStatus !== "started") return;
    const failed = outcome.error !== undefined || (outcome.status !== undefined && outcome.status !== "done");
    const passed = !failed && /^\s*[(（]?\s*(pass|跳过|略过)\s*[)）]?\s*[。.!！]?\s*$/i.test(outcome.text ?? "");
    this.mark(id, failed ? { lastStatus: "error", lastError: String(outcome.error ?? outcome.status).slice(0, 200) } : { lastStatus: passed ? "passed" : "done", lastError: undefined });
  }

  mark(id: string, r: Partial<Pick<Automation, "lastRun" | "lastStatus" | "lastError">>) {
    const items = this.list();
    const a = items.find((x) => x.id === id);
    if (!a) return;
    Object.assign(a, r);
    this.save(items);
  }

  /** Fire every enabled automation whose time has come. `start` opens a turn; it throws when the session is busy. */
  tick(start: (a: Automation) => void, now = Date.now()) {
    for (const a of this.list()) {
      if (!a.enabled) continue;
      const due = nextRun(a, (a.lastRun ?? a.created) - 1);
      if (due > now) continue;
      this.fire(a, start, now);
    }
  }

  fire(a: Automation, start: (a: Automation) => void, now = Date.now()) {
    try {
      start(a); this.mark(a.id, { lastRun: now, lastStatus: "started", lastError: undefined });
      if (a.schedule.kind === "once") this.update(a.id, { enabled: false }); // a follow-up is done once it has run
    }
    catch (e: any) { this.mark(a.id, { lastRun: now, lastStatus: e?.status === 409 ? "skipped-busy" : "error", lastError: String(e?.message ?? e).slice(0, 200) }); }
  }

  startTimer(start: (a: Automation) => void, everyMs = 30_000) {
    this.stopTimer();
    this.timer = setInterval(() => this.tick(start), everyMs);
    this.timer.unref?.();
  }
  stopTimer() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}

// ── Lead check-ins (主角汇报) ────────────────────────────────────────────────────────────────────
/** The marker a routine's prompt carries to receive the roster of recent conversations when it fires. */
export const CHECKIN_MARK = "{{近况}}";
export const CHECKIN_PROMPT = `这是过去一天各角色的对话近况：\n${CHECKIN_MARK}\n\n请像一位负责的主角那样简短汇报：哪些事有进展、哪些卡住或在等我批准、今天最值得我先看哪一件。没有值得说的就只回 (pass)。`;

export interface RosterRow { role: string; title: string; updated: number; running?: boolean; pendingApprovals?: number; auto?: boolean }

/** Recent conversations as plain lines (newest first, ≤ max, last `withinMs`): "- 码农 · 修登录 bug · 等你批准 2 项". Pure. */
export function checkinRoster(rows: RosterRow[], now = Date.now(), withinMs = 24 * 3600_000, max = 12): string {
  const recent = rows.filter((r) => !r.auto && now - r.updated <= withinMs).sort((a, b) => b.updated - a.updated);
  if (!recent.length) return "（过去一天没有新的对话）";
  const lines = recent.slice(0, max).map((r) => {
    const state = r.pendingApprovals ? `等你批准 ${r.pendingApprovals} 项` : r.running ? "进行中" : "已停";
    return `- ${r.role} · ${r.title.replace(/\s+/g, " ").slice(0, 60)} · ${state}`;
  });
  if (recent.length > max) lines.push(`- ……还有 ${recent.length - max} 段`);
  return lines.join("\n");
}

/** A check-in prompt with its roster filled in; any other prompt passes through unchanged. */
export function expandCheckin(prompt: string, roster: () => string): string {
  return prompt.includes(CHECKIN_MARK) ? prompt.split(CHECKIN_MARK).join(roster()) : prompt;
}
