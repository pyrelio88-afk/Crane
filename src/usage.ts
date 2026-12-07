/**
 * 用量/成本账本：每次尝试一行 JSONL，写到 ~/.crane/usage/YYYY-MM.jsonl。
 * 只记 key 的 sha256 前缀，绝不记 key 本身。价格表可选（~/.crane/prices.json，单位：每百万 token），
 * 没有价格时 cost 为 null，绝不瞎猜。角色可设日/月预算（金额或 token），超了就拒绝开始新回合。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { appendJsonlText } from "./fs/append-line.ts";
import type { AttemptRecord } from "./accounts.ts";
import type { RoleConfig } from "./types.ts";
import { globToRegExp } from "./permissions.ts";
import { redactLogText } from "./security/redact.ts";
import { localDayKey } from "./local-date.ts";
import { isModelSwitched } from "./model-match.ts";

export interface Price { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
export interface PriceTable { currency?: string; models?: Record<string, Price> }

export interface UsageLine {
  ts: string; role: string; session?: string; account: string; keyFp?: string; provider: string; preset?: string;
  alias?: string; model: string; mappedModel?: string; servedModel?: string;
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number;
  latencyMs: number; ttftMs?: number; status: string; httpStatus?: number; message?: string;
  cost: number | null; currency?: string; test?: boolean;
  source?: "crane" | "magpie"; sourceId?: string;
  /** BC-15: sent but no reply (first-byte timeout / reset): the upstream may have billed it. Placeholder line, tokens unknown. */
  /** QA1 NT-F8: "accepted" = 2xx / output received, then the attempt failed; it ran upstream and may be billed, tokens unknown. */
  outcome?: "uncertain" | "accepted";
  /** LV-R06 / LV-C11: input / output are Crane's estimate (a stream stopped after output began; the upstream reported no usage). */
  estimated?: boolean;
}

export class BudgetError extends Error {
  constructor(message: string) { super(message); this.name = "BudgetError"; }
}

const pad = (n: number) => String(n).padStart(2, "0");
export const dayKey = localDayKey; // one local-day rule with the system prompt and memory (BC-11)
export const monthKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

interface Totals { cost: number; tokens: number; calls: number }

export class UsageLedger {
  dir: string;
  pricesPath: string;
  private prices: PriceTable = {};
  private pricesStamp = -1;
  private totals = new Map<string, Totals>(); // `${role}|${day or month}`
  private scanned = new Set<string>();       // months already folded into totals

  constructor(home: string) {
    this.dir = join(home, "usage");
    this.pricesPath = join(home, "prices.json");
    mkdirSync(this.dir, { recursive: true });
  }

  private loadPrices(): PriceTable {
    if (!existsSync(this.pricesPath)) return (this.prices = {});
    try {
      const raw = readFileSync(this.pricesPath, "utf8");
      if (raw.length !== this.pricesStamp) { this.prices = JSON.parse(raw); this.pricesStamp = raw.length; }
    } catch { this.prices = {}; }
    return this.prices;
  }

  /** Price per 1M tokens. Lookup: "account:model" > "preset/model" > "model" > glob keys. */
  priceFor(r: { accountId?: string; preset?: string; model: string }): Price | undefined {
    const m = this.loadPrices().models ?? {};
    const keys = [`${r.accountId}:${r.model}`, r.preset ? `${r.preset}/${r.model}` : "", r.model].filter(Boolean);
    for (const k of keys) if (m[k]) return m[k];
    for (const [k, p] of Object.entries(m)) if (k.includes("*") && globToRegExp(k).test(r.model)) return p;
    return undefined;
  }

  cost(r: AttemptRecord): number | null {
    const u = r.usage;
    if (!u || (u.input === undefined && u.output === undefined)) return null;
    const p = this.priceFor(r);
    if (!p) return null;
    const cacheRead = u.cacheRead ?? 0, cacheWrite = u.cacheWrite ?? 0;
    const fresh = Math.max(0, (u.input ?? 0) - cacheRead - cacheWrite);
    const mult = typeof r.rateMultiplier === "number" && Number.isFinite(r.rateMultiplier) ? r.rateMultiplier : 1;
    const c = mult * (fresh * (p.input ?? 0) + cacheRead * (p.cacheRead ?? p.input ?? 0) + cacheWrite * (p.cacheWrite ?? p.input ?? 0) + (u.output ?? 0) * (p.output ?? 0)) / 1e6;
    return Math.round(c * 1e8) / 1e8;
  }

  private ensureScanned(month: string) {
    if (this.scanned.has(month)) return;
    this.scanned.add(month);
    for (const l of this.readMonth(month)) this.fold(l);
  }

  private fold(l: UsageLine) {
    if (l.test) return;
    const d = new Date(l.ts);
    if (isNaN(d.getTime())) return;
    for (const k of [`${l.role}|${dayKey(d)}`, `${l.role}|${monthKey(d)}`]) {
      const t = this.totals.get(k) ?? { cost: 0, tokens: 0, calls: 0 };
      t.cost += l.cost ?? 0;
      t.tokens += (l.input ?? 0) + (l.output ?? 0);
      t.calls++;
      this.totals.set(k, t);
    }
  }

  record(role: string, r: AttemptRecord & { session?: string; test?: boolean }): UsageLine {
    const now = new Date();
    this.ensureScanned(monthKey(now));
    const ttftMs = typeof r.ttftMs === "number" && Number.isFinite(r.ttftMs) && r.ttftMs >= 0 ? Math.round(r.ttftMs) : undefined;
    const line: UsageLine = {
      ts: now.toISOString(), role, session: r.session, account: r.accountId, keyFp: r.keyFp, provider: r.provider, preset: r.preset,
      alias: r.alias, model: r.model, ...(r.mappedModel ? { mappedModel: r.mappedModel } : {}), servedModel: r.servedModel,
      input: r.usage?.input, output: r.usage?.output, cacheRead: r.usage?.cacheRead, cacheWrite: r.usage?.cacheWrite, reasoning: r.usage?.reasoning,
      latencyMs: r.latencyMs, ...(ttftMs !== undefined ? { ttftMs } : {}), status: r.status, httpStatus: r.httpStatus, message: r.message === undefined ? undefined : redactLogText(r.message),
      cost: this.cost(r), currency: this.loadPrices().currency, test: r.test || undefined,
      source: "crane",
      ...(r.outcome ? { outcome: r.outcome } : {}),
      ...(r.estimated ? { estimated: true } : {}),
    };
    appendJsonlText(join(this.dir, `${monthKey(now)}.jsonl`), JSON.stringify(line) + "\n");
    this.fold(line);
    return line;
  }

  /** Idempotently import external/historical usage lines into monthly JSONL files without double-counting. */
  importLines(lines: UsageLine[]): { imported: number; skippedDuplicates: number; monthsTouched: string[] } {
    const byMonth = new Map<string, UsageLine[]>();
    for (const line of lines) {
      const d = new Date(line.ts);
      if (isNaN(d.getTime())) continue;
      const m = monthKey(d);
      (byMonth.get(m) ?? byMonth.set(m, []).get(m)!).push(line);
    }
    let imported = 0, skippedDuplicates = 0;
    const monthsTouched: string[] = [];
    for (const [month, items] of byMonth) {
      const existing = this.readMonth(month);
      const seenIds = new Set<string>();
      const seenNativeMagpie = new Set<string>();
      for (const e of existing) {
        if (e.sourceId) seenIds.add(e.sourceId);
        if ((e.preset === "magpie" || e.provider === "magpie" || e.source === "magpie") && !e.test) {
          const bucket = Math.floor(Date.parse(e.ts) / 5000);
          seenNativeMagpie.add(`${bucket}|${e.model}|${e.input ?? 0}|${e.output ?? 0}`);
        }
      }
      const toWrite: UsageLine[] = [];
      for (const item of items) {
        if (item.sourceId && seenIds.has(item.sourceId)) { skippedDuplicates++; continue; }
        if (item.source === "magpie") {
          const bucket = Math.floor(Date.parse(item.ts) / 5000);
          const fp = `${bucket}|${item.model}|${item.input ?? 0}|${item.output ?? 0}`;
          const prevBucket = `${bucket - 1}|${item.model}|${item.input ?? 0}|${item.output ?? 0}`;
          const nextBucket = `${bucket + 1}|${item.model}|${item.input ?? 0}|${item.output ?? 0}`;
          if (seenNativeMagpie.has(fp) || seenNativeMagpie.has(prevBucket) || seenNativeMagpie.has(nextBucket)) {
            if (!item.sourceId) { skippedDuplicates++; continue; }
          }
        }
        if (item.sourceId) seenIds.add(item.sourceId);
        toWrite.push(item);
      }
      if (!toWrite.length) continue;
      mkdirSync(this.dir, { recursive: true });
      appendJsonlText(join(this.dir, `${month}.jsonl`), toWrite.map((l) => JSON.stringify(l)).join("\n") + "\n", { mode: 0o600 });
      if (this.scanned.has(month)) for (const l of toWrite) this.fold(l);
      imported += toWrite.length;
      monthsTouched.push(month);
    }
    return { imported, skippedDuplicates, monthsTouched: monthsTouched.sort() };
  }

  spent(role: string, period: "day" | "month", at = new Date()): Totals {
    this.ensureScanned(monthKey(at));
    return this.totals.get(`${role}|${period === "day" ? dayKey(at) : monthKey(at)}`) ?? { cost: 0, tokens: 0, calls: 0 };
  }

  /** Throw BudgetError when the role is over its daily/monthly budget. */
  checkBudget(role: RoleConfig) {
    const b = role.budget;
    if (!b) return;
    const cur = this.loadPrices().currency ?? "";
    const day = this.spent(role.id, "day"), month = this.spent(role.id, "month");
    if (b.daily !== undefined && day.cost >= b.daily) throw new BudgetError(`role ${role.id} hit its daily budget (${day.cost.toFixed(4)} / ${b.daily} ${cur})`.trim());
    if (b.monthly !== undefined && month.cost >= b.monthly) throw new BudgetError(`role ${role.id} hit its monthly budget (${month.cost.toFixed(4)} / ${b.monthly} ${cur})`.trim());
    if (b.dailyTokens !== undefined && day.tokens >= b.dailyTokens) throw new BudgetError(`role ${role.id} hit its daily token budget (${day.tokens} / ${b.dailyTokens})`);
    if (b.monthlyTokens !== undefined && month.tokens >= b.monthlyTokens) throw new BudgetError(`role ${role.id} hit its monthly token budget (${month.tokens} / ${b.monthlyTokens})`);
  }

  readMonth(month: string): UsageLine[] {
    const f = join(this.dir, `${month}.jsonl`);
    if (!existsSync(f)) return [];
    const out: UsageLine[] = [];
    for (const l of readFileSync(f, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try { out.push(JSON.parse(l)); } catch {}
    }
    return out;
  }

  /** All lines since a date (inclusive), optionally for one role or source. */
  lines(opts: { since?: Date; role?: string; source?: "all" | "crane" | "magpie" } = {}): UsageLine[] {
    const since = opts.since?.getTime() ?? 0;
    const months = existsSync(this.dir) ? readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort() : [];
    const out: UsageLine[] = [];
    const wantSource = opts.source && opts.source !== "all" ? opts.source : undefined;
    for (const f of months) {
      if (opts.since && f.slice(0, 7) < monthKey(opts.since)) continue;
      for (const l of this.readMonth(f.slice(0, 7))) {
        const tsMs = Date.parse(l.ts);
        if (!Number.isFinite(tsMs) || tsMs < since) continue;
        if (opts.role && l.role !== opts.role) continue;
        const src = l.source ?? (l.role.startsWith("magpie:") ? "magpie" : "crane");
        if (wantSource && src !== wantSource) continue;
        out.push(l);
      }
    }
    return out;
  }

  /** Aggregate by role / account / model, plus totals, daily series, provider breakdown, and swap warnings. */
  summary(opts: { since?: Date; role?: string; source?: "all" | "crane" | "magpie" } = {}) {
    type Row = {
      role: string; account: string; model: string; provider: string; source: "crane" | "magpie";
      calls: number; ok: number; failed: number; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number;
      cost: number; costKnown: boolean; avgLatencyMs: number; avgTtftMs: number | null; modelSwapCount: number;
    };
    type SwapWarn = { requestedModel: string; mappedModel?: string; servedModel: string; role: string; account: string; provider: string; count: number; lastSeenAt: string };
    const rows = new Map<string, Row>();
    const ttftByRow = new Map<string, { sum: number; count: number }>();
    const days = new Map<string, { day: string; input: number; output: number; cacheRead: number; cacheWrite: number; calls: number; cost: number }>();
    const providers = new Map<string, { provider: string; calls: number; tokens: number; cost: number }>();
    const swaps = new Map<string, SwapWarn>();
    const totals = { calls: 0, ok: 0, failed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, costKnown: true, craneCalls: 0, magpieCalls: 0, cacheRate: 0, modelSwapCount: 0 };
    let totalLatencySum = 0, totalTtftSum = 0, totalTtftCount = 0;

    for (const l of this.lines(opts)) {
      if (l.test) continue;
      const src: "crane" | "magpie" = l.source ?? (l.role.startsWith("magpie:") ? "magpie" : "crane");
      const k = `${l.role}|${l.account}|${l.model}`;
      const r = rows.get(k) ?? {
        role: l.role, account: l.account, model: l.model, provider: l.provider || "unknown", source: src,
        calls: 0, ok: 0, failed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, costKnown: true, avgLatencyMs: 0, avgTtftMs: null, modelSwapCount: 0,
      };
      const lat = l.latencyMs || 0;
      r.avgLatencyMs = (r.avgLatencyMs * r.calls + lat) / (r.calls + 1);
      totalLatencySum += lat;
      if (typeof l.ttftMs === "number" && Number.isFinite(l.ttftMs) && l.ttftMs >= 0) {
        const ts = ttftByRow.get(k) ?? { sum: 0, count: 0 };
        ts.sum += l.ttftMs; ts.count++;
        ttftByRow.set(k, ts);
        r.avgTtftMs = Math.round(ts.sum / ts.count);
        totalTtftSum += l.ttftMs; totalTtftCount++;
      }
      if (isModelSwitched(l.model, l.servedModel, l.mappedModel)) {
        r.modelSwapCount++;
        totals.modelSwapCount++;
        const served = l.servedModel!.trim();
        const sk = `${l.role}|${l.account}|${l.model}|${served}`;
        const sw = swaps.get(sk) ?? { requestedModel: l.model, ...(l.mappedModel ? { mappedModel: l.mappedModel } : {}), servedModel: served, role: l.role, account: l.account, provider: l.provider || "unknown", count: 0, lastSeenAt: "" };
        sw.count++;
        if (!sw.lastSeenAt || l.ts > sw.lastSeenAt) sw.lastSeenAt = l.ts;
        swaps.set(sk, sw);
      }
      r.calls++;
      totals.calls++;
      if (src === "magpie") totals.magpieCalls++; else totals.craneCalls++;
      if (l.status === "ok") { r.ok++; totals.ok++; } else { r.failed++; totals.failed++; }
      const inp = l.input ?? 0, outp = l.output ?? 0, cr = l.cacheRead ?? 0, cw = l.cacheWrite ?? 0, reas = l.reasoning ?? 0;
      r.input += inp; r.output += outp; r.cacheRead += cr; r.cacheWrite += cw; r.reasoning += reas;
      totals.input += inp; totals.output += outp; totals.cacheRead += cr; totals.cacheWrite += cw; totals.reasoning += reas;
      if (l.cost === null || l.cost === undefined) {
        if (l.status === "ok") { r.costKnown = false; totals.costKnown = false; }
      } else {
        r.cost += l.cost;
        totals.cost += l.cost;
      }
      rows.set(k, r);

      const dk = dayKey(new Date(l.ts));
      const d = days.get(dk) ?? { day: dk, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, cost: 0 };
      d.calls++; d.input += inp; d.output += outp; d.cacheRead += cr; d.cacheWrite += cw; d.cost += l.cost ?? 0;
      days.set(dk, d);

      const pk = l.provider || "unknown";
      const p = providers.get(pk) ?? { provider: pk, calls: 0, tokens: 0, cost: 0 };
      p.calls++; p.tokens += inp + outp; p.cost += l.cost ?? 0;
      providers.set(pk, p);
    }
    const modelSwaps = [...swaps.values()].sort((a, b) => b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt));
    const avgLatencyMs = totals.calls > 0 ? Math.round(totalLatencySum / totals.calls) : 0;
    const avgTtftMs = totalTtftCount > 0 ? Math.round(totalTtftSum / totalTtftCount) : null;
    return {
      currency: this.loadPrices().currency,
      totals: { ...totals, avgLatencyMs, avgTtftMs, cacheRate: cacheRate(totals.cacheRead, totals.input) },
      rows: [...rows.values()].map((r) => ({ ...r, cacheRate: cacheRate(r.cacheRead, r.input) })).sort((a, b) => a.role.localeCompare(b.role) || b.calls - a.calls),
      byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
      byProvider: [...providers.values()].sort((a, b) => b.tokens - a.tokens || b.calls - a.calls),
      modelSwapCount: totals.modelSwapCount,
      modelSwaps,
      modelSwitched: { count: totals.modelSwapCount, warnings: modelSwaps },
    };
  }
}

/** Parse --since: "today", "month", "all", "7d", "24h" or a date. */
export function parseSince(s: string | undefined, now = new Date()): Date | undefined {
  if (!s || s === "all") return undefined;
  if (s === "today") return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (s === "month") return new Date(now.getFullYear(), now.getMonth(), 1);
  const m = s.match(/^(\d+)([dh])$/);
  if (m) return new Date(now.getTime() - Number(m[1]) * (m[2] === "d" ? 86400_000 : 3600_000));
  const d = new Date(s);
  if (isNaN(d.getTime())) throw new Error(`bad --since: ${s}`);
  return d;
}

/** Share of input tokens served from the provider's prompt cache, 0..1 with three decimals; 0 when there was no input. */
export function cacheRate(cacheRead: number, input: number): number {
  if (!(input > 0) || !(cacheRead > 0)) return 0;
  return Math.round(Math.min(1, cacheRead / input) * 1000) / 1000;
}

/**
 * 按实测缓存命中率给模型排序（同等可用时优先命中率高的）。实测里 deepseek / glm / kimi / qwen / mimo 第二次请求
 * 命中 97–99%，minimax-m3.1-flash 只有约 5%。样本太少（输入 < minInput token）的模型不参与排序，排在后面。
 */
export function rankByCache(rows: { model: string; input: number; cacheRead: number }[], minInput = 5_000): string[] {
  const agg = new Map<string, { input: number; cacheRead: number }>();
  for (const r of rows) { const a = agg.get(r.model) ?? { input: 0, cacheRead: 0 }; a.input += r.input || 0; a.cacheRead += r.cacheRead || 0; agg.set(r.model, a); }
  const known = [...agg].filter(([, a]) => a.input >= minInput).sort((x, y) => cacheRate(y[1].cacheRead, y[1].input) - cacheRate(x[1].cacheRead, x[1].input));
  const rest = [...agg].filter(([, a]) => a.input < minInput);
  return [...known, ...rest].map(([m]) => m);
}
