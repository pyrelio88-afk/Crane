import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";

/**
 * 额度快照：调用方注入的只读额度读取（Crane 原生适配器）的最近一次结果，存在 state/quotas.json
 * （不进 providers.json，免得一次读取就触发角色号池重建）。Crane 不从 Magpie 网关读取额度。
 * 只存脱敏字段：kind / plan / balance / windows / readAt，以及号池账号的 id 与别名；绝不存账号身份。
 * 读取有频率限制：成功后 30 秒内、失败后 5 秒内不再读。
 */
export const QUOTA_MIN_INTERVAL_MS = 30_000;
export const QUOTA_RETRY_AFTER_FAILURE_MS = 5_000;
export const QUOTA_STALE_MS = 15 * 60_000;

export interface QuotaWindow { name: string; used?: number; remaining?: number; resetsAt?: string; unlimited?: boolean }
export interface QuotaEntry {
  id: string; provider: string; kind: string; plan?: string; balance?: string; readAt?: string;
  windows: QuotaWindow[]; poolAccount?: string; poolAccountId?: string; error?: string;
}
export interface QuotaSnapshot { at: number; accounts: QuotaEntry[] }

const str = (v: unknown, n = 120) => typeof v === "string" && v ? v.slice(0, n) : undefined;
const pct = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : undefined;

/** Whitelist copy: anything not named here (user, token, name …) never reaches disk. */
export function redactQuota(e: any, i = 0): QuotaEntry {
  const out: QuotaEntry = {
    id: str(e?.id, 40) ?? `account-${i + 1}`, provider: str(e?.provider, 60) ?? "unknown",
    kind: ["subscription", "plan", "balance"].includes(e?.kind) ? e.kind : "unknown",
    windows: (Array.isArray(e?.windows) ? e.windows : []).slice(0, 20).filter((w: any) => w && typeof w === "object").map((w: any) => {
      const x: QuotaWindow = { name: str(w.name, 40) ?? "额度窗口" };
      if (pct(w.used) !== undefined) x.used = w.used;
      if (pct(w.remaining) !== undefined) x.remaining = w.remaining;
      if (str(w.resetsAt, 80)) x.resetsAt = str(w.resetsAt, 80);
      if (w.unlimited === true) x.unlimited = true;
      return x;
    }),
  };
  for (const k of ["plan", "balance", "readAt", "poolAccount", "poolAccountId", "error"] as const) { const v = str(e?.[k]); if (v) (out as any)[k] = v; }
  return out;
}

export class QuotaStore {
  file: string;
  private attempts = new Map<string, { at: number; ok: boolean }>();
  private inflight = new Map<string, Promise<QuotaSnapshot>>();
  constructor(home: string) { this.file = join(home, "state", "quotas.json"); }

  private all(): Record<string, QuotaSnapshot> {
    // A cache, not user data: unreadable or malformed means "not read yet", never a guess.
    try {
      const d = JSON.parse(readFileSync(this.file, "utf8"));
      if (d?.version !== 1 || !d.providers || typeof d.providers !== "object" || Array.isArray(d.providers)) return {};
      const out: Record<string, QuotaSnapshot> = {};
      for (const [pid, s] of Object.entries<any>(d.providers))
        if (s && typeof s.at === "number" && Array.isArray(s.accounts)) out[pid] = { at: s.at, accounts: s.accounts.map(redactQuota) };
      return out;
    } catch { return {}; }
  }
  get(pid: string): QuotaSnapshot | null { return this.all()[pid] ?? null; }

  /** Milliseconds until another live read is allowed (0 = now). */
  wait(pid: string, now = Date.now()): number {
    const last = this.attempts.get(pid), saved = this.get(pid);
    const fromAttempt = last ? last.at + (last.ok ? QUOTA_MIN_INTERVAL_MS : QUOTA_RETRY_AFTER_FAILURE_MS) - now : 0;
    const fromSaved = saved ? saved.at + QUOTA_MIN_INTERVAL_MS - now : 0;
    return Math.max(0, fromAttempt, fromSaved);
  }

  /** Live read through `read`, rate-limited; a failure leaves the stored snapshot untouched. */
  refresh(pid: string, read: () => Promise<{ accounts: any[] }>, now = Date.now()): Promise<QuotaSnapshot> {
    const running = this.inflight.get(pid);
    if (running) return running;
    const wait = this.wait(pid, now);
    if (wait > 0) return Promise.reject(Object.assign(new Error(`额度刚读取过，${Math.ceil(wait / 1000)} 秒后可再读`), { status: 429, retryAfterMs: wait }));
    const job = (async () => {
      try {
        const r = await read();
        const snap: QuotaSnapshot = { at: Date.now(), accounts: (r.accounts ?? []).slice(0, 500).map(redactQuota) };
        const all = this.all(); all[pid] = snap;
        mkdirSync(dirname(this.file), { recursive: true });
        writeJsonAtomic(this.file, { version: 1, providers: all });
        this.attempts.set(pid, { at: now, ok: true });
        return snap;
      } catch (e) { this.attempts.set(pid, { at: now, ok: false }); throw e; }
      finally { this.inflight.delete(pid); }
    })();
    this.inflight.set(pid, job);
    return job;
  }

  remove(pid: string) {
    const all = this.all();
    if (!(pid in all)) return;
    delete all[pid];
    writeJsonAtomic(this.file, { version: 1, providers: all });
  }
}
