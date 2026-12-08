import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { normalizeCliKind } from "./profiles.ts";
import type { ProviderInstance, ProviderInstanceStore } from "./provider-instances.ts";
import type { QuotaEntry, QuotaStore, QuotaWindow } from "./quota-store.ts";
import { redactIdentities, redactText } from "./security/redact.ts";
import type { UsageLedger } from "./usage.ts";
import type { ProviderVault } from "./vault.ts";

export type QuotaWindowKind = "5h" | "weekly" | "daily" | "monthly" | "other";

export interface QuotaSegment {
  accountId: string;
  source: "instance" | "vault" | "subscription";
  label: string;
  vendor: string;
  agent?: string;
  plan?: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt?: string;
  unlimited?: boolean;
  balance?: string;
  activeLeases: number;
  concurrencyLimit: number;
  cooldownUntil?: number;
  healthy: boolean;
  poolTags: string[];
  usageTokens5h?: number;
  usageCalls5h?: number;
  segmentWeight: number;
}

export interface SegmentedQuotaBar {
  id: string;
  vendor: string;
  vendorLabel: string;
  windowKind: QuotaWindowKind;
  windowLabel: string;
  segments: QuotaSegment[];
  totalRemainingPercent: number | null;
  totalUsedPercent: number | null;
  healthyCount: number;
  totalCount: number;
}

export interface UnifiedQuotaSnapshot {
  version: 1;
  at: number;
  bars: SegmentedQuotaBar[];
  summary: {
    totalAccounts: number;
    healthyAccounts: number;
    activeLeases: number;
  };
}

export interface AcquireLeaseOptions {
  accountId?: string;
  poolTags?: string[];
  agent?: string;
  excludeAccountIds?: string[];
  excludeProfileDirs?: string[];
  leaseTimeoutMs?: number;
  now?: number;
}

export interface AccountLease {
  leaseId: string;
  accountId: string;
  instance: ProviderInstance;
  acquiredAt: number;
  expiresAt: number;
  released: boolean;
  release: (outcome?: "ok" | "error" | "timeout") => void;
  markRateLimited: (retryAfterMs?: number, reason?: string, at?: number) => void;
  renew: (extraMs?: number) => void;
}

export interface FailoverRunOptions extends AcquireLeaseOptions {
  maxAttempts?: number;
  defaultCooldownMs?: number;
}

const DEFAULT_LEASE_TIMEOUT_MS = 300_000;

const WINDOW_LABELS: Record<QuotaWindowKind, string> = {
  "5h": "5 小时窗口",
  weekly: "每周窗口",
  daily: "每日窗口",
  monthly: "每月窗口",
  other: "其他窗口",
};

const VENDOR_META: Record<string, { vendor: string; label: string; order: number }> = {
  anthropic: { vendor: "anthropic", label: "Anthropic / Claude", order: 1 },
  "claude-code": { vendor: "anthropic", label: "Anthropic / Claude", order: 1 },
  "claude-agent-acp": { vendor: "anthropic", label: "Anthropic / Claude", order: 1 },
  claude: { vendor: "anthropic", label: "Anthropic / Claude", order: 1 },
  openai: { vendor: "openai", label: "OpenAI / Codex", order: 2 },
  codex: { vendor: "openai", label: "OpenAI / Codex", order: 2 },
  "codex-acp": { vendor: "openai", label: "OpenAI / Codex", order: 2 },
  chatgpt: { vendor: "openai", label: "OpenAI / Codex", order: 2 },
  google: { vendor: "google", label: "Google (Antigravity / Gemini)", order: 3 },
  antigravity: { vendor: "google", label: "Google (Antigravity / Gemini)", order: 3 },
  "agy-cli": { vendor: "google", label: "Google (Antigravity / Gemini)", order: 3 },
  gemini: { vendor: "google", label: "Google (Antigravity / Gemini)", order: 3 },
  github: { vendor: "github", label: "GitHub Copilot", order: 4 },
  copilot: { vendor: "github", label: "GitHub Copilot", order: 4 },
  kiro: { vendor: "kiro", label: "Kiro (AWS Claude)", order: 5 },
  grok: { vendor: "grok", label: "Grok (xAI)", order: 6 },
  xai: { vendor: "grok", label: "Grok (xAI)", order: 6 },
  workbuddy: { vendor: "workbuddy", label: "WorkBuddy (腾讯混元)", order: 7 },
  "workbuddy-ai": { vendor: "workbuddy", label: "WorkBuddy (腾讯混元)", order: 7 },
  qoder: { vendor: "qoder", label: "Qoder", order: 8 },
  "trae-cn": { vendor: "trae", label: "Trae", order: 9 },
  "trae-global": { vendor: "trae", label: "Trae", order: 9 },
  "minimax-code": { vendor: "minimax", label: "MiniMax Coding Plan", order: 10 },
  "minimax-code-global": { vendor: "minimax", label: "MiniMax Coding Plan", order: 10 },
  minimax: { vendor: "minimax", label: "MiniMax", order: 10 },
  deepseek: { vendor: "deepseek", label: "DeepSeek", order: 11 },
  openrouter: { vendor: "openrouter", label: "OpenRouter", order: 12 },
  nvidia: { vendor: "nvidia", label: "NVIDIA NIM", order: 13 },
  "moonshot-cn": { vendor: "kimi", label: "Moonshot Kimi", order: 14 },
  kimi: { vendor: "kimi", label: "Moonshot Kimi", order: 14 },
  codearts: { vendor: "codearts", label: "华为云 CodeArts", order: 15 },
  raccoon: { vendor: "raccoon", label: "商汤小浣熊 Raccoon", order: 16 },
  "aws-quick": { vendor: "aws-quick", label: "AWS Quick Suite", order: 17 },
};

export function vendorForAgentOrProvider(name: string): { vendor: string; label: string; order: number } {
  const key = String(name ?? "").trim().toLowerCase();
  if (VENDOR_META[key]) return VENDOR_META[key];
  const clean = key.replace(/[^a-z0-9_-]+/g, "-") || "other";
  return { vendor: clean, label: name || "Other", order: 50 };
}

export function classifyWindowKind(name: string): QuotaWindowKind {
  const s = String(name ?? "").trim().toLowerCase();
  if (/\b5\s*h\b|5\s*hour|5\s*小时|session|rolling.?5/.test(s)) return "5h";
  if (/week|7\s*d|7\s*day|每周|周/.test(s)) return "weekly";
  if (/day|daily|24\s*h|每日|今日/.test(s)) return "daily";
  if (/month|30\s*d|每月|本月/.test(s)) return "monthly";
  return "other";
}

function sanitizeLabel(label: string): string {
  return redactText(redactIdentities(String(label ?? "").trim())).slice(0, 80) || "account";
}

function clampPct(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.max(0, Math.min(100, Math.round(v * 100) / 100));
}

function windowPercents(w?: QuotaWindow): { usedPercent: number | null; remainingPercent: number | null } {
  if (!w) return { usedPercent: null, remainingPercent: null };
  if (w.unlimited === true) return { usedPercent: 0, remainingPercent: 100 };
  const u = clampPct(w.used);
  const r = clampPct(w.remaining);
  if (u !== null && r !== null) return { usedPercent: u, remainingPercent: r };
  if (r !== null) return { usedPercent: Math.round((100 - r) * 100) / 100, remainingPercent: r };
  if (u !== null) return { usedPercent: u, remainingPercent: Math.round((100 - u) * 100) / 100 };
  return { usedPercent: null, remainingPercent: null };
}

function isQuotaExhausted(windows: QuotaWindow[] | undefined, now: number): boolean {
  if (!windows?.length) return false;
  for (const w of windows) {
    if (w.unlimited) continue;
    const { remainingPercent } = windowPercents(w);
    if (remainingPercent !== 0) continue;
    if (!w.resetsAt) return true;
    const resetMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > now) return true;
  }
  return false;
}

function effectiveWindowRemaining(w: QuotaWindow, now: number): number | null {
  if (w.unlimited) return 100;
  const { remainingPercent } = windowPercents(w);
  if (remainingPercent === null) return null;
  if (remainingPercent === 0 && w.resetsAt) {
    const resetMs = Date.parse(w.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= now) return null;
  }
  return remainingPercent;
}

function minRemainingPercent(windows: QuotaWindow[] | undefined, now: number): number | null {
  if (!windows?.length) return null;
  let min: number | null = null;
  for (const w of windows) {
    const rem = effectiveWindowRemaining(w, now);
    if (rem === null) continue;
    min = min === null ? rem : Math.min(min, rem);
  }
  return min;
}

export function isRateLimitError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as any;
  if (anyErr.status === 429 || anyErr.httpStatus === 429) return true;
  if (anyErr.kind === "rate_limit") return true;
  if (Array.isArray(anyErr.attempts) && anyErr.attempts.some((a: any) => a?.kind === "rate_limit" || a?.status === 429)) {
    return true;
  }
  const msg = String(anyErr.message ?? err);
  return /\b429\b|rate.?limit|too many requests|quota.?exceeded|resource_exhausted|冷却/i.test(msg);
}

export function extractRetryAfterMs(err: unknown): number | undefined {
  const anyErr = err as any;
  if (typeof anyErr?.retryAfterMs === "number" && Number.isFinite(anyErr.retryAfterMs) && anyErr.retryAfterMs > 0) {
    return anyErr.retryAfterMs;
  }
  if (typeof anyErr?.coolUntil === "number" && Number.isFinite(anyErr.coolUntil)) {
    const delta = anyErr.coolUntil - Date.now();
    if (delta > 0) return delta;
  }
  return undefined;
}

export class NoIdleAccountError extends Error {
  readonly status = 429;
  constructor(message = "No idle provider instance available for subagent routing") {
    super(message);
    this.name = "NoIdleAccountError";
  }
}

export class QuotaAggregator {
  home: string;
  userHome?: string;
  file: string;
  instances: ProviderInstanceStore;
  vault?: ProviderVault;
  quotas?: QuotaStore;
  ledger?: UsageLedger;
  private activeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(opts: {
    home: string;
    userHome?: string;
    instances: ProviderInstanceStore;
    vault?: ProviderVault;
    quotas?: QuotaStore;
    ledger?: UsageLedger;
  }) {
    this.home = resolve(opts.home);
    this.userHome = opts.userHome ? resolve(opts.userHome) : undefined;
    this.file = join(this.home, "state", "unified-quotas.json");
    this.instances = opts.instances;
    this.vault = opts.vault;
    this.quotas = opts.quotas;
    this.ledger = opts.ledger;
  }

  readCached(): UnifiedQuotaSnapshot | null {
    if (!existsSync(this.file)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (raw?.version !== 1 || typeof raw.at !== "number" || !Array.isArray(raw.bars)) return null;
      return raw as UnifiedQuotaSnapshot;
    } catch {
      return null;
    }
  }

  snapshot(opts: { now?: number; persist?: boolean } = {}): UnifiedQuotaSnapshot {
    const now = opts.now ?? Date.now();
    const barsMap = new Map<string, { meta: { vendor: string; label: string; order: number }; windowKind: QuotaWindowKind; segments: QuotaSegment[] }>();

    const addSegment = (vendorMeta: { vendor: string; label: string; order: number }, windowKind: QuotaWindowKind, seg: Omit<QuotaSegment, "segmentWeight">) => {
      const barId = `${vendorMeta.vendor}:${windowKind}`;
      let entry = barsMap.get(barId);
      if (!entry) {
        entry = { meta: vendorMeta, windowKind, segments: [] };
        barsMap.set(barId, entry);
      }
      entry.segments.push({ ...seg, segmentWeight: 1 });
    };

    const usage5hByAccount = new Map<string, { tokens: number; calls: number }>();
    if (this.ledger) {
      try {
        const since5h = new Date(now - 5 * 3600_000);
        const lines = this.ledger.lines({ since: since5h });
        for (const l of lines) {
          const k = l.account;
          const prev = usage5hByAccount.get(k) ?? { tokens: 0, calls: 0 };
          prev.tokens += (l.input ?? 0) + (l.output ?? 0);
          prev.calls += 1;
          usage5hByAccount.set(k, prev);
        }
      } catch {}
    }

    const allInstances = this.instances.list();
    let healthyAccounts = 0;
    let totalAccounts = 0;
    let activeLeases = 0;

    for (const inst of allInstances) {
      totalAccounts++;
      activeLeases += inst.activeLeases;
      const inCooldown = !!inst.cooldownUntil && inst.cooldownUntil > now;
      const exhausted = isQuotaExhausted(inst.quotaWindows, now);
      const authBad = inst.authStatus === "signed_out" || inst.authStatus === "auth_required" || inst.authStatus === "not_installed";
      const healthy = inst.enabled && !authBad && !inCooldown && !exhausted;
      if (healthy) healthyAccounts++;

      const vendorMeta = vendorForAgentOrProvider(inst.agent);
      const u5 = usage5hByAccount.get(inst.id) ?? usage5hByAccount.get(`instance:${inst.id}`);
      const baseSeg = {
        accountId: inst.id,
        source: "instance" as const,
        label: sanitizeLabel(inst.displayName),
        vendor: vendorMeta.vendor,
        agent: inst.agent,
        ...(inst.plan ? { plan: sanitizeLabel(inst.plan) } : {}),
        activeLeases: inst.activeLeases,
        concurrencyLimit: inst.concurrencyLimit,
        ...(inCooldown ? { cooldownUntil: inst.cooldownUntil } : {}),
        healthy,
        poolTags: [...inst.poolTags],
        ...(u5 ? { usageTokens5h: u5.tokens, usageCalls5h: u5.calls } : {}),
      };

      const byKind = new Map<QuotaWindowKind, QuotaWindow>();
      for (const w of inst.quotaWindows ?? []) {
        const wk = classifyWindowKind(w.name);
        const cur = byKind.get(wk);
        if (!cur) {
          byKind.set(wk, w);
          continue;
        }
        const curRem = effectiveWindowRemaining(cur, now);
        const nextRem = effectiveWindowRemaining(w, now);
        if (nextRem !== null && (curRem === null || nextRem < curRem)) {
          byKind.set(wk, w);
        }
      }

      // Always include 5h & weekly bars so multi-account dashboards align per vendor.
      const kinds = new Set<QuotaWindowKind>(["5h", "weekly", ...byKind.keys()]);
      for (const wk of kinds) {
        const w = byKind.get(wk);
        const pct = windowPercents(w);
        addSegment(vendorMeta, wk, {
          ...baseSeg,
          usedPercent: pct.usedPercent,
          remainingPercent: pct.remainingPercent,
          ...(w?.resetsAt ? { resetsAt: w.resetsAt } : {}),
          ...(w?.unlimited ? { unlimited: true } : {}),
        });
      }
    }

    if (this.vault) {
      for (const p of this.vault.list()) {
        if (this.vault.isRetiredGateway(p)) continue;

        const configured = new Map<string, { healthy: boolean; source: "vault" | "subscription" }>();
        const isEnabled = (account: { enabled: boolean; expiresAt?: string }) => {
          const expiration = account.expiresAt ? Date.parse(account.expiresAt) : NaN;
          return p.enabled && account.enabled && (!Number.isFinite(expiration) || expiration > now);
        };
        for (const key of p.keys) configured.set(key.id, { healthy: isEnabled(key), source: "vault" });
        for (const account of p.accounts ?? []) {
          if (account.agent || account.ref || account.header?.toLowerCase() === "x-magpie-account") continue; // legacy gateway accounts (vault.ts)
          configured.set(account.id, {
            healthy: isEnabled(account) && Boolean(account.chatgpt || account.plugin || p.keyOptional),
            source: "subscription",
          });
        }
        const keyless = configured.size === 0 && p.keyOptional === true;
        // Quota snapshots describe existing credentials. An old snapshot never creates another account.
        const quotaEntries = (this.quotas?.get(p.id)?.accounts ?? [])
          .filter((account) => account.poolAccountId ? configured.has(account.poolAccountId) : configured.size > 0 || keyless);
        const configuredId = (account: QuotaEntry) => account.poolAccountId ?? (configured.has(account.id) ? account.id : undefined);
        for (const entry of quotaEntries) {
          const id = configuredId(entry);
          const credential = id ? configured.get(id) : undefined;
          if (credential && (entry.error || isQuotaExhausted(entry.windows, now))) credential.healthy = false;
        }
        totalAccounts += configured.size;
        healthyAccounts += [...configured.values()].filter((credential) => credential.healthy).length;
        if (keyless) {
          totalAccounts++;
          if (p.enabled) healthyAccounts++;
        }

        for (const acc of quotaEntries) {
          const vendorMeta = vendorForAgentOrProvider(acc.provider || p.preset || p.id);
          const id = configuredId(acc);
          const credential = id ? configured.get(id) : undefined;
          const healthy = credential?.healthy ?? (p.enabled && !acc.error && !isQuotaExhausted(acc.windows, now));
          const source = credential?.source ?? "vault";

          const segLabel = sanitizeLabel(acc.poolAccount || `${p.name} · ${acc.id}`);
          const accKey = id ?? `${p.id}.${acc.id}`;
          const u5 = usage5hByAccount.get(accKey);

          if (!acc.windows.length) {
            addSegment(vendorMeta, "5h", {
              accountId: accKey,
              source,
              label: segLabel,
              vendor: vendorMeta.vendor,
              agent: acc.provider,
              ...(acc.plan ? { plan: sanitizeLabel(acc.plan) } : {}),
              usedPercent: null,
              remainingPercent: null,
              activeLeases: 0,
              concurrencyLimit: 1,
              healthy,
              poolTags: p.tags ? [...p.tags] : [],
              ...(u5 ? { usageTokens5h: u5.tokens, usageCalls5h: u5.calls } : {}),
            });
            continue;
          }

          for (const w of acc.windows) {
            const wk = classifyWindowKind(w.name);
            const pct = windowPercents(w);
            addSegment(vendorMeta, wk, {
              accountId: accKey,
              source,
              label: segLabel,
              vendor: vendorMeta.vendor,
              agent: acc.provider,
              ...(acc.plan ? { plan: sanitizeLabel(acc.plan) } : {}),
              usedPercent: pct.usedPercent,
              remainingPercent: pct.remainingPercent,
              ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
              ...(w.unlimited ? { unlimited: true } : {}),
              activeLeases: 0,
              concurrencyLimit: 1,
              healthy,
              poolTags: p.tags ? [...p.tags] : [],
              ...(u5 ? { usageTokens5h: u5.tokens, usageCalls5h: u5.calls } : {}),
            });
          }
        }
      }
    }

    const windowOrder: Record<QuotaWindowKind, number> = { "5h": 0, weekly: 1, daily: 2, monthly: 3, other: 4 };
    const bars: SegmentedQuotaBar[] = [...barsMap.entries()]
      .sort((a, b) => a[1].meta.order - b[1].meta.order || a[1].meta.vendor.localeCompare(b[1].meta.vendor) || windowOrder[a[1].windowKind] - windowOrder[b[1].windowKind])
      .map(([id, entry]) => {
        const count = entry.segments.length;
        const weight = count > 0 ? Math.round((1 / count) * 10_000) / 10_000 : 1;
        const segments = entry.segments.map((s) => ({ ...s, segmentWeight: weight }));
        const knownRem = segments.map((s) => s.remainingPercent).filter((v): v is number => v !== null);
        const knownUsed = segments.map((s) => s.usedPercent).filter((v): v is number => v !== null);
        return {
          id,
          vendor: entry.meta.vendor,
          vendorLabel: entry.meta.label,
          windowKind: entry.windowKind,
          windowLabel: WINDOW_LABELS[entry.windowKind],
          segments,
          totalRemainingPercent: knownRem.length ? Math.round((knownRem.reduce((a, b) => a + b, 0) / knownRem.length) * 100) / 100 : null,
          totalUsedPercent: knownUsed.length ? Math.round((knownUsed.reduce((a, b) => a + b, 0) / knownUsed.length) * 100) / 100 : null,
          healthyCount: segments.filter((s) => s.healthy).length,
          totalCount: count,
        };
      });

    const snap: UnifiedQuotaSnapshot = {
      version: 1,
      at: now,
      bars,
      summary: { totalAccounts, healthyAccounts, activeLeases },
    };

    if (opts.persist !== false) {
      mkdirSync(dirname(this.file), { recursive: true });
      writeJsonAtomic(this.file, snap, 0o600);
    }

    return snap;
  }

  /**
   * Idle-First Subagent Lease Router:
   * Picks an eligible account preferring `activeLeases === 0` first, then lowest active load,
   * signed-in status, highest remaining quota headroom, and least recently used.
   * Atomically increments `activeLeases` and binds a timeout release watchdog.
   */
  acquireAccountLease(opts: AcquireLeaseOptions = {}): AccountLease | null {
    const now = opts.now ?? Date.now();
    const excludeIds = new Set(opts.excludeAccountIds ?? []);
    const normDir = (p: string) => {
      const expanded = p.replace(/^~(?=$|[\\/])/, () => this.instances.userHome);
      const r = resolve(expanded);
      return process.platform === "win32" ? r.toLowerCase() : r;
    };
    const excludeDirs = new Set((opts.excludeProfileDirs ?? []).map(normDir));
    const wantedTags = (opts.poolTags ?? []).filter((t) => typeof t === "string" && t.trim());
    const wantedAgent = opts.agent ? (normalizeCliKind(opts.agent) ?? opts.agent) : undefined;

    const candidates = this.instances.list({ enabledOnly: true }).filter((inst) => {
      if (opts.accountId && inst.id !== opts.accountId) return false;
      if (excludeIds.has(inst.id) || inst.purpose === "bot") return false; // 统一号池: a Bot-only CLI account never serves Code
      if (inst.profileDir && excludeDirs.has(normDir(inst.profileDir))) return false;
      if (inst.authStatus === "signed_out" || inst.authStatus === "auth_required" || inst.authStatus === "not_installed") {
        return false;
      }
      if (inst.cooldownUntil && inst.cooldownUntil > now) return false;
      if (inst.activeLeases >= Math.max(1, inst.concurrencyLimit)) return false;
      if (wantedAgent) {
        const instKind = normalizeCliKind(inst.agent) ?? inst.agent;
        if (inst.agent !== opts.agent && instKind !== wantedAgent) return false;
      }
      if (wantedTags.length && !wantedTags.some((t) => inst.poolTags.includes(t))) return false;
      if (isQuotaExhausted(inst.quotaWindows, now)) return false;
      return true;
    });

    if (!candidates.length) return null;

    candidates.sort((a, b) => {
      // 1. Strictly Idle-First: 0 active leases always beats > 0 active leases.
      const aIdle = a.activeLeases === 0 ? 0 : 1;
      const bIdle = b.activeLeases === 0 ? 0 : 1;
      if (aIdle !== bIdle) return aIdle - bIdle;

      // 2. Lowest active lease count, then lowest utilization ratio.
      if (a.activeLeases !== b.activeLeases) return a.activeLeases - b.activeLeases;
      const aUtil = a.activeLeases / Math.max(1, a.concurrencyLimit);
      const bUtil = b.activeLeases / Math.max(1, b.concurrencyLimit);
      if (aUtil !== bUtil) return aUtil - bUtil;

      // 3. Verified signed-in beats unprobed unknown.
      const aAuth = a.authStatus === "signed_in" ? 0 : 1;
      const bAuth = b.authStatus === "signed_in" ? 0 : 1;
      if (aAuth !== bAuth) return aAuth - bAuth;

      // 4. Highest remaining quota headroom (unknown defaults to neutral 50%).
      const aRem = minRemainingPercent(a.quotaWindows, now) ?? 50;
      const bRem = minRemainingPercent(b.quotaWindows, now) ?? 50;
      if (aRem !== bRem) return bRem - aRem;

      // 5. Least recently used spreads work evenly across identical idle accounts.
      const aUsed = a.lastUsedAt ?? 0;
      const bUsed = b.lastUsedAt ?? 0;
      if (aUsed !== bUsed) return aUsed - bUsed;

      return a.id.localeCompare(b.id);
    });

    const chosen = candidates[0];
    if (!this.instances.acquireLeaseSlot(chosen.id, true)) return null;

    const leaseId = randomUUID();
    const timeoutMs = Math.max(10, opts.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS);
    const materialized = this.instances.get(chosen.id) ?? { ...chosen, activeLeases: chosen.activeLeases + 1 };

    const lease: AccountLease = {
      leaseId,
      accountId: chosen.id,
      instance: materialized,
      acquiredAt: now,
      expiresAt: now + timeoutMs,
      released: false,
      release: () => {
        if (lease.released) return;
        lease.released = true;
        const t = this.activeTimers.get(leaseId);
        if (t) {
          clearTimeout(t);
          this.activeTimers.delete(leaseId);
        }
        this.instances.releaseLeaseSlot(chosen.id);
      },
      markRateLimited: (retryAfterMs = 60_000, reason = "429 rate limit", at = opts.now ?? Date.now()) => {
        const until = at + Math.max(1_000, retryAfterMs);
        this.instances.markCooldown(chosen.id, until, reason);
        lease.release("error");
      },
      renew: (extraMs = timeoutMs) => {
        if (lease.released) return;
        const old = this.activeTimers.get(leaseId);
        if (old) clearTimeout(old);
        const ms = Math.max(10, extraMs);
        lease.expiresAt = Date.now() + ms;
        const nextTimer = setTimeout(() => { lease.release("timeout"); }, ms);
        nextTimer.unref?.();
        this.activeTimers.set(leaseId, nextTimer);
      },
    };

    const timer = setTimeout(() => { lease.release("timeout"); }, timeoutMs);
    timer.unref?.();
    this.activeTimers.set(leaseId, timer);

    return lease;
  }

  /**
   * Execute work under an idle-first account lease, automatically marking 429 cooldowns
   * and failing over to the next idle account up to `maxAttempts`.
   */
  async runWithAccountLease<T>(
    opts: FailoverRunOptions,
    fn: (lease: AccountLease) => Promise<T>,
  ): Promise<{ value: T; lease: AccountLease; attempts: number }> {
    const excluded = new Set(opts.excludeAccountIds ?? []);
    const totalCandidates = Math.max(1, this.instances.list({ enabledOnly: true }).length);
    const maxAttempts = Math.max(1, opts.maxAttempts ?? Math.min(8, totalCandidates));
    let attempts = 0;
    let lastRateError: unknown;

    while (attempts < maxAttempts) {
      const lease = this.acquireAccountLease({ ...opts, excludeAccountIds: [...excluded] });
      if (!lease) {
        if (lastRateError !== undefined) throw lastRateError;
        throw new NoIdleAccountError();
      }
      attempts++;
      try {
        const value = await fn(lease);
        lease.release("ok");
        return { value, lease, attempts };
      } catch (err) {
        if (isRateLimitError(err)) {
          lastRateError = err;
          const retryAfterMs = extractRetryAfterMs(err) ?? opts.defaultCooldownMs ?? 60_000;
          lease.markRateLimited(retryAfterMs, (err as any)?.message ?? "429 rate limit", opts.now);
          excluded.add(lease.accountId);
          continue;
        }
        lease.release("error");
        throw err;
      }
    }

    if (lastRateError !== undefined) throw lastRateError;
    throw new NoIdleAccountError();
  }

  close(): void {
    for (const timer of this.activeTimers.values()) clearTimeout(timer);
    this.activeTimers.clear();
  }
}

/** Standalone convenience wrapper around `QuotaAggregator.acquireAccountLease`. */
export function acquireAccountLease(instances: ProviderInstanceStore, opts: AcquireLeaseOptions = {}): AccountLease | null {
  return new QuotaAggregator({ home: instances.home, instances }).acquireAccountLease(opts);
}
