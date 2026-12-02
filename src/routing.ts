import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { QuotaEntry } from "./quota-store.ts";
import type { AffinityMode, GroupRule, RateWindow, RouteGroup, RoutingConfig } from "./types/routing.ts";

/**
 * 路由：会话粘性、路由组与规则、额度感知排序的纯函数部分（思路参考 Magpie 的路由页，未复用代码）。
 *  - 粘性（affinity）：auto / session / turn / off / strict
 *  - 路由组：group/<id>，成员是 provider/model 或另一个组（≤8 层、禁自包含），可带规则把某一轮交给某个成员
 *  - 额度视图：从脱敏的额度快照得到「有没有余量 / 什么时候重置 / 剩多少」，未知就是未知，绝不编造
 */

export const AFFINITY_MODES: AffinityMode[] = ["auto", "session", "turn", "off", "strict"];
/** auto 模式跨轮保持的时长：近似厂商提示缓存的有效期。 */
export const AFFINITY_DEFAULT_MINUTES = 5;
export const GROUP_MAX_DEPTH = 8;
export const GROUP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const EFFORTS = ["low", "medium", "high"];


/** What a rule can look at for one model request. */
export interface RouteContext { tokens?: number; images?: boolean; imageCount?: number; effort?: string; compaction?: boolean; now?: Date }

export const isGroupRef = (s: unknown): s is `group/${string}` => typeof s === "string" && s.startsWith("group/");
export const groupIdOf = (s: string) => s.slice("group/".length);

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutesOf = (s: string) => { const m = HHMM.exec(s)!; return Number(m[1]) * 60 + Number(m[2]); };

function memberError(m: unknown): string | undefined {
  if (typeof m !== "string" || !m.length || m.length > 300 || /[\s\0]/.test(m)) return "group member must be a non-empty string without spaces";
  if (isGroupRef(m)) return GROUP_ID_RE.test(groupIdOf(m)) ? undefined : `bad group reference "${m}"`;
  const i = m.indexOf("/");
  if (i <= 0 || i === m.length - 1) return `group member "${m}" must be provider/model or group/<id>`;
  return undefined;
}

/** Validate a role's `routing` block. Returns human-readable errors (empty = valid). */
export function validateRouting(r: unknown): string[] {
  const errors: string[] = [];
  if (r === undefined) return errors;
  if (!r || typeof r !== "object" || Array.isArray(r)) return ["routing must be an object"];
  const x = r as Record<string, any>;
  for (const k of Object.keys(x)) if (!["affinity", "affinityMinutes", "groups"].includes(k)) errors.push(`routing.${k} is not supported`);
  if (x.affinity !== undefined && !AFFINITY_MODES.includes(x.affinity)) errors.push(`routing.affinity must be one of ${AFFINITY_MODES.join(", ")}`);
  if (x.affinityMinutes !== undefined && !(typeof x.affinityMinutes === "number" && Number.isFinite(x.affinityMinutes) && x.affinityMinutes > 0 && x.affinityMinutes <= 24 * 60))
    errors.push("routing.affinityMinutes must be a number in (0, 1440]");
  if (x.groups === undefined) return errors;
  if (!x.groups || typeof x.groups !== "object" || Array.isArray(x.groups)) return [...errors, "routing.groups must be an object"];
  const groups = x.groups as Record<string, any>;
  if (Object.keys(groups).length > 64) errors.push("routing.groups has too many entries (max 64)");
  for (const [id, g] of Object.entries(groups)) {
    const at = `routing.groups.${id}`;
    if (!GROUP_ID_RE.test(id)) errors.push(`${at}: group id must be 1-41 lowercase letters, digits, _ or -`);
    if (!g || typeof g !== "object" || Array.isArray(g)) { errors.push(`${at} must be an object`); continue; }
    for (const k of Object.keys(g)) if (!["name", "members", "rules"].includes(k)) errors.push(`${at}.${k} is not supported`);
    if (g.name !== undefined && (typeof g.name !== "string" || g.name.length > 80)) errors.push(`${at}.name must be a string of at most 80 characters`);
    if (!Array.isArray(g.members) || !g.members.length || g.members.length > 32) { errors.push(`${at}.members must list 1-32 members`); continue; }
    const seen = new Set<string>();
    for (const m of g.members) {
      const e = memberError(m);
      if (e) errors.push(`${at}: ${e}`);
      else if (seen.has(m)) errors.push(`${at}: member "${m}" is listed twice`);
      else if (m === `group/${id}`) errors.push(`${at}: a group cannot include itself`);
      else if (isGroupRef(m) && !Object.hasOwn(groups, groupIdOf(m))) errors.push(`${at}: member "${m}" is not a defined group`);
      seen.add(m);
    }
    if (g.rules === undefined) continue;
    if (!Array.isArray(g.rules) || g.rules.length > 32) { errors.push(`${at}.rules must be a list of at most 32 rules`); continue; }
    g.rules.forEach((rule: any, i: number) => {
      const rt = `${at}.rules[${i}]`;
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) { errors.push(`${rt} must be an object`); return; }
      for (const k of Object.keys(rule)) if (!["use", "minTokens", "maxTokens", "images", "effort", "compaction", "hours", "days"].includes(k)) errors.push(`${rt}.${k} is not supported`);
      if (typeof rule.use !== "string" || !g.members.includes(rule.use)) errors.push(`${rt}.use must name one of the group's members`);
      for (const k of ["minTokens", "maxTokens"]) if (rule[k] !== undefined && !(Number.isInteger(rule[k]) && rule[k] >= 0 && rule[k] <= 100_000_000)) errors.push(`${rt}.${k} must be a non-negative integer`);
      for (const k of ["images", "compaction"]) if (rule[k] !== undefined && typeof rule[k] !== "boolean") errors.push(`${rt}.${k} must be a boolean`);
      if (rule.effort !== undefined && !EFFORTS.includes(rule.effort)) errors.push(`${rt}.effort must be low, medium or high`);
      if (rule.hours !== undefined) {
        const parts = typeof rule.hours === "string" ? rule.hours.split("-") : [];
        if (parts.length !== 2 || !parts.every((p: string) => HHMM.test(p)) || parts[0] === parts[1]) errors.push(`${rt}.hours must look like "09:00-18:00"`);
      }
      if (rule.days !== undefined && (!Array.isArray(rule.days) || !rule.days.length || rule.days.some((d: any) => !DAYS.includes(d))))
        errors.push(`${rt}.days must list days such as "mon", "sat"`);
      if (!["minTokens", "maxTokens", "images", "effort", "compaction", "hours", "days"].some((k) => rule[k] !== undefined)) errors.push(`${rt} needs at least one condition`);
    });
  }
  // Cycles and depth (only once every member reference is known to be a defined group).
  if (!errors.length) {
    const depth = (id: string, path: string[]): number => {
      if (path.includes(id)) throw new Error(`routing.groups: ${[...path, id].map((p) => `group/${p}`).join(" → ")} is a loop`);
      if (path.length >= GROUP_MAX_DEPTH) throw new Error(`routing.groups: groups nest more than ${GROUP_MAX_DEPTH} deep (${[...path, id].join(" → ")})`);
      let d = 1;
      for (const m of groups[id].members) if (isGroupRef(m)) d = Math.max(d, 1 + depth(groupIdOf(m), [...path, id]));
      return d;
    };
    try { for (const id of Object.keys(groups)) depth(id, []); } catch (e: any) { errors.push(e.message); }
  }
  return errors;
}

/** Does a rule hold for this request? Every condition the rule names must hold. */
export function ruleMatches(rule: GroupRule, ctx: RouteContext): boolean {
  const now = ctx.now ?? new Date();
  if (rule.minTokens !== undefined && !((ctx.tokens ?? 0) >= rule.minTokens)) return false;
  if (rule.maxTokens !== undefined && !((ctx.tokens ?? 0) < rule.maxTokens)) return false;
  if (rule.images !== undefined && !!ctx.images !== rule.images) return false;
  if (rule.compaction !== undefined && !!ctx.compaction !== rule.compaction) return false;
  if (rule.effort !== undefined) {
    const want = EFFORTS.indexOf(rule.effort), got = EFFORTS.indexOf(String(ctx.effort ?? ""));
    if (got < want) return false;
  }
  if (rule.days !== undefined && !rule.days.includes(DAYS[now.getDay()])) return false;
  if (rule.hours !== undefined) {
    const [a, b] = rule.hours.split("-").map(minutesOf);
    const t = now.getHours() * 60 + now.getMinutes();
    if (!(a < b ? t >= a && t < b : t >= a || t < b)) return false;
  }
  return true;
}

/** First rule of a group that holds, with its index. */
export function pickRule(group: RouteGroup, ctx: RouteContext): { index: number; rule: GroupRule } | undefined {
  const i = (group.rules ?? []).findIndex((r) => ruleMatches(r, ctx));
  return i >= 0 ? { index: i, rule: group.rules![i] } : undefined;
}

/** Group members in the order they are tried this turn: a matching rule's member first, the rest in failover order. */
export function memberOrder(group: RouteGroup, ctx: RouteContext): { members: string[]; rule?: { index: number; use: string } } {
  const hit = pickRule(group, ctx);
  if (!hit) return { members: [...group.members] };
  return { members: [hit.rule.use, ...group.members.filter((m) => m !== hit.rule.use)], rule: { index: hit.index, use: hit.rule.use } };
}

/**
 * 额度视图（来自脱敏快照）：
 *  known      至少有一个窗口给出了剩余比例
 *  headroom   所有给出比例的窗口都还有剩余
 *  resetsAt   决定性窗口（重置最晚的那个，通常是周窗口）的重置时间
 *  remaining  决定性窗口的剩余百分比
 * 过了重置时间的窗口不再可信（已重置），按未知处理。
 */
export interface QuotaView { known: boolean; headroom?: boolean; resetsAt?: number; remaining?: number }
export function quotaView(entry: QuotaEntry | undefined, now = Date.now()): QuotaView {
  if (!entry || entry.error) return { known: false };
  const wins = entry.windows.filter((w) => !w.unlimited).map((w) => {
    const remaining = typeof w.remaining === "number" ? w.remaining : typeof w.used === "number" ? 100 - w.used : undefined;
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    return { remaining, resetsAt: Number.isFinite(t) ? t : undefined };
  }).filter((w) => w.remaining !== undefined && !(w.resetsAt !== undefined && w.resetsAt <= now)) as { remaining: number; resetsAt?: number }[];
  if (!wins.length) return { known: false };
  const headroom = wins.every((w) => w.remaining > 0);
  const timed = wins.filter((w) => w.resetsAt !== undefined).sort((a, b) => b.resetsAt! - a.resetsAt!);
  const deciding = timed[0] ?? [...wins].sort((a, b) => a.remaining - b.remaining)[0];
  return { known: true, headroom, resetsAt: deciding.resetsAt, remaining: deciding.remaining };
}

/** pace score: remaining % per hour until reset (higher = more to lose at the reset). */
export function paceScore(q: QuotaView, now = Date.now()): number | undefined {
  if (!q.known || !q.headroom || q.remaining === undefined || q.resetsAt === undefined) return undefined;
  return q.remaining / Math.max(1 / 60, (q.resetsAt - now) / 3_600_000);
}

/** One pinned conversation: which slot answered it last, in which turn, when. No identities. */
export interface AffinityEntry { slot: string; turn?: number; at: number }

/**
 * 粘性状态落盘：键是 (会话, 模型别名) 的 sha256 前缀，值只有号池 slot id、轮次、时间。
 * slot id 形如 shared.pk.k1a2b，不含账号身份。
 */
export class AffinityStore {
  file?: string;
  private map = new Map<string, AffinityEntry>();
  constructor(file?: string) {
    this.file = file;
    if (!file || !existsSync(file)) return;
    try {
      const d = JSON.parse(readFileSync(file, "utf8"));
      if (d?.version === 1 && d.entries && typeof d.entries === "object")
        for (const [k, v] of Object.entries<any>(d.entries))
          if (typeof k === "string" && v && typeof v.slot === "string" && typeof v.at === "number") this.map.set(k, { slot: v.slot, at: v.at, ...(typeof v.turn === "number" ? { turn: v.turn } : {}) });
    } catch { /* a cache: unreadable means empty */ }
  }
  static key(session: string, alias?: string) { return createHash("sha256").update(`${session}\0${alias ?? ""}`).digest("hex").slice(0, 24); }
  get(session: string, alias?: string) { return this.map.get(AffinityStore.key(session, alias)); }
  set(session: string, alias: string | undefined, e: AffinityEntry) {
    this.map.set(AffinityStore.key(session, alias), e);
    this.save();
  }
  clear(session: string, alias?: string) { if (this.map.delete(AffinityStore.key(session, alias))) this.save(); }
  /** How many conversations each slot currently holds. */
  counts(): Map<string, number> {
    const out = new Map<string, number>();
    for (const e of this.map.values()) out.set(e.slot, (out.get(e.slot) ?? 0) + 1);
    return out;
  }
  private save() {
    // Keep the newest 500 and nothing older than a week.
    const cutoff = Date.now() - 7 * 24 * 3_600_000;
    const entries = [...this.map.entries()].filter(([, e]) => e.at >= cutoff).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
    this.map = new Map(entries);
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeJsonAtomic(this.file, { version: 1, entries: Object.fromEntries(entries) });
    } catch { /* affinity is an optimisation; never break a turn over it */ }
  }
}

/** One account the router looked at for a request, and what became of it. */
export interface TraceCandidate {
  slot: string;
  provider?: string;
  model?: string;
  label?: string;
  via?: string;                   // group member that brought it in
  state: "chosen" | "failed" | "skipped" | "untried";
  code: string;                   // machine-readable reason (rendered bilingually by the UI)
  until?: number;                 // cooling / unsupported until (epoch ms)
  detail?: string;                // short redacted text (error class, quota numbers)
}
/** Decision trace of one model request (one `pool.complete`). Stored as a `routing` session event. */
export interface RouteTrace {
  at: number;
  alias?: string;
  group?: string;
  mode?: string;                  // provider routing mode(s) used
  affinity: { mode: AffinityMode; outcome: "kept" | "new" | "broken" | "off" | "strict_failed" | "skipped"; slot?: string; reason?: string };
  rule?: { group: string; index: number; use: string };
  compaction?: boolean;
  tokens?: number;
  candidates: TraceCandidate[];
  chosen?: string;
  outcome: "ok" | "error";
  error?: string;
}


export function validateRateWindows(windows: unknown): string[] {
  const errors: string[] = [];
  if (windows === undefined) return errors;
  if (!Array.isArray(windows) || windows.length > 24) return ["rateWindows must be a list of at most 24 entries"];
  windows.forEach((w: any, i: number) => {
    const at = `rateWindows[${i}]`;
    if (!w || typeof w !== "object" || Array.isArray(w)) { errors.push(`${at} must be an object`); return; }
    for (const k of Object.keys(w)) if (!["hours", "days", "rate", "label"].includes(k)) errors.push(`${at}.${k} is not supported`);
    const parts = typeof w.hours === "string" ? w.hours.split("-") : [];
    if (parts.length !== 2 || !parts.every((p: string) => HHMM.test(p)) || parts[0] === parts[1]) errors.push(`${at}.hours must look like "00:30-08:30"`);
    if (w.days !== undefined && (!Array.isArray(w.days) || !w.days.length || w.days.some((d: any) => !DAYS.includes(d))))
      errors.push(`${at}.days must list valid weekday abbreviations (sun..sat)`);
    if (typeof w.rate !== "number" || !Number.isFinite(w.rate) || w.rate < 0 || w.rate > 20)
      errors.push(`${at}.rate must be a finite number in [0, 20]`);
    if (w.label !== undefined && (typeof w.label !== "string" || w.label.length > 40))
      errors.push(`${at}.label must be a string of at most 40 characters`);
  });
  return errors;
}

export function effectiveRateAt(windows: RateWindow[] | undefined, now = new Date()): { rate: number; label?: string } {
  if (!windows?.length) return { rate: 1 };
  const day = DAYS[now.getDay()];
  const t = now.getHours() * 60 + now.getMinutes();
  for (const w of windows) {
    if (w.days?.length && !w.days.includes(day)) continue;
    const parts = String(w.hours || "").split("-");
    if (parts.length !== 2 || !HHMM.test(parts[0]) || !HHMM.test(parts[1])) continue;
    const a = minutesOf(parts[0]), b = minutesOf(parts[1]);
    const hit = a < b ? t >= a && t < b : t >= a || t < b;
    if (hit) return { rate: w.rate, ...(w.label ? { label: w.label } : {}) };
  }
  return { rate: 1 };
}

/** Validate per-provider model alias map (New API / One API style). */
export function validateModelMap(map: unknown): string[] {
  const errors: string[] = [];
  if (map === undefined) return errors;
  if (!map || typeof map !== "object" || Array.isArray(map)) return ["modelMap must be an object"];
  const entries = Object.entries(map as Record<string, unknown>);
  if (entries.length > 128) errors.push("modelMap has too many entries (max 128)");
  for (const [k, v] of entries) {
    if (!k || k.length > 256 || /[\s\0]/.test(k)) errors.push(`modelMap key "${k}" must be a non-empty string without spaces`);
    if (typeof v !== "string" || !v || v.length > 256 || /[\s\0]/.test(v)) errors.push(`modelMap value for "${k}" must be a non-empty string without spaces`);
  }
  return errors;
}

/** Literal wildcard match (`*` matches 0+ chars without regex backtracking). */
function matchGlob(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === value;
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i === 0) {
      if (!value.startsWith(part)) return false;
      pos = part.length;
    } else if (i === parts.length - 1) {
      return value.length - pos >= part.length && value.endsWith(part);
    } else {
      const idx = value.indexOf(part, pos);
      if (idx < 0) return false;
      pos = idx + part.length;
    }
  }
  return true;
}

/** True if `requested` matches any exact key or wildcard pattern in `map`. */
export function modelMapHasMatch(requested: string, map?: Record<string, string>): boolean {
  if (!map) return false;
  if (Object.hasOwn(map, requested)) return true;
  return Object.keys(map).some((k) => k.includes("*") && matchGlob(k, requested));
}

/** Map a logical model name to its upstream model id via `modelMap`. */
export function resolveMappedModel(requested: string, map?: Record<string, string>): string {
  if (!map) return requested;
  if (Object.hasOwn(map, requested)) return map[requested];
  for (const [pattern, target] of Object.entries(map)) {
    if (!pattern.includes("*")) continue;
    if (pattern.endsWith("*") && !pattern.slice(0, -1).includes("*")) {
      const prefix = pattern.slice(0, -1);
      if (requested.startsWith(prefix)) {
        const suffix = requested.slice(prefix.length);
        return target.endsWith("*") ? target.slice(0, -1) + suffix : target;
      }
    } else if (matchGlob(pattern, requested)) {
      return target;
    }
  }
  return requested;
}

/** Per-key allow/exclude model glob check (Magpie / New API pattern; `!pattern` excludes). */
export function keyAllowsModel(requested: string, patterns?: string[]): boolean {
  if (!patterns?.length) return true;
  const positives: string[] = [];
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p.startsWith("!")) {
      if (matchGlob(p.slice(1), requested)) return false;
    } else {
      positives.push(p);
    }
  }
  if (!positives.length) return true;
  return positives.some((p) => matchGlob(p, requested));
}

/** BotHub-inspired 1-to-1 proxy pool validation and redaction. */
export function validateProxyList(proxies: unknown): string[] {
  const errors: string[] = [];
  if (proxies === undefined) return errors;
  if (!Array.isArray(proxies) || proxies.length > 200) return ["proxies must be a list of at most 200 URLs"];
  for (let i = 0; i < proxies.length; i++) {
    const raw = proxies[i];
    if (typeof raw !== "string" || !raw.trim() || /[\s\0]/.test(raw.trim())) {
      errors.push(`proxies[${i}] must be a non-empty URL without whitespace`);
      continue;
    }
    let u: URL;
    try { u = new URL(raw.trim()); } catch { errors.push(`proxies[${i}] is not a valid URL`); continue; }
    if (!["http:", "https:", "socks5:"].includes(u.protocol) || !u.hostname) {
      errors.push(`proxies[${i}] must use http://, https://, or socks5://`);
    }
  }
  return errors;
}

export function redactProxyUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    const auth = u.username || u.password ? "***@" : "";
    const host = u.hostname.includes(":") ? `[${u.hostname}]` : u.hostname;
    return `${u.protocol}//${auth}${host}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "<proxy>";
  }
}

/**
 * Sticky 1-to-1 proxy pool assignment (BotHub planPoolAssignment pattern):
 * Never shares one proxy across multiple active slots; preserves valid existing bindings;
 * leaves excess slots unassigned when pool size < slot count.
 */
export function planProxyPoolAssignment(
  proxies: string[],
  slotIds: string[],
  existing: Record<string, string> = {},
): { assigned: Record<string, string>; unassigned: string[] } {
  const uniqueProxies = [...new Set(proxies.map((p) => p.trim()).filter(Boolean))];
  const proxySet = new Set(uniqueProxies);
  const usedProxies = new Set<string>();
  const assigned: Record<string, string> = {};
  const remaining: string[] = [];

  for (const id of slotIds) {
    const prev = existing[id];
    if (prev && proxySet.has(prev) && !usedProxies.has(prev)) {
      assigned[id] = prev;
      usedProxies.add(prev);
    } else {
      remaining.push(id);
    }
  }
  const freeProxies = uniqueProxies.filter((p) => !usedProxies.has(p));
  const unassigned: string[] = [];
  for (const id of remaining) {
    const next = freeProxies.shift();
    if (next) assigned[id] = next;
    else unassigned.push(id);
  }
  return { assigned, unassigned };
}

export interface BatchKeyItem { key: string; name?: string; weight?: number; note?: string; expiresAt?: string }

const KNOWN_KEY_PREFIX = /^(?:sk-|rk-|ak-|ai[-_]|crk_|gsk_|xai-|hf_|eyJ[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{16,})/i;
const looksLikeSecret = (s: string) => s.length >= 8 && !/\s/.test(s);

/**
 * Multi-format batch credential parser (BotHub + New-API style):
 * Ignores blank/#// lines, supports `Name | sk-... | weight=3 | expires=... | note=...`,
 * `Name----sk-...`, CSV/tab `Name,sk-...`, or bare keys. Never echoes raw keys in errors.
 */
export function parseBatchCredentials(raw: string): { items: BatchKeyItem[]; invalidLines: number } {
  const items: BatchKeyItem[] = [];
  let invalidLines = 0;
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    let parts: string[];
    if (trimmed.includes("|")) parts = trimmed.split("|").map((x) => x.trim());
    else if (trimmed.includes("----")) parts = trimmed.split("----").map((x) => x.trim());
    else if (trimmed.includes("\t")) parts = trimmed.split("\t").map((x) => x.trim());
    else if (trimmed.includes(",")) parts = trimmed.split(",").map((x) => x.trim());
    else if (trimmed.includes(";")) parts = trimmed.split(";").map((x) => x.trim());
    else parts = [trimmed];

    const nonEmpty = parts.filter(Boolean);
    if (!nonEmpty.length) continue;

    // Parse optional trailing key=value metadata tokens (weight=, expires=, note=)
    let weight: number | undefined;
    let expiresAt: string | undefined;
    let note: string | undefined;
    const mainTokens: string[] = [];
    for (const tok of nonEmpty) {
      let m: RegExpExecArray | null;
      if ((m = /^weight\s*=\s*(\d{1,3})$/i.exec(tok))) {
        const w = Number(m[1]);
        if (w >= 1 && w <= 100) weight = w;
      } else if ((m = /^expires?\s*=\s*(.+)$/i.exec(tok))) {
        const d = Date.parse(m[1].trim());
        if (Number.isFinite(d)) expiresAt = new Date(d).toISOString();
      } else if ((m = /^note\s*=\s*(.+)$/i.exec(tok))) {
        note = m[1].trim().slice(0, 120);
      } else {
        mainTokens.push(tok);
      }
    }

    if (mainTokens.length === 1) {
      if (looksLikeSecret(mainTokens[0])) items.push({ key: mainTokens[0], weight, expiresAt, note });
      else invalidLines++;
      continue;
    }
    if (mainTokens.length >= 2) {
      const firstIsKey = KNOWN_KEY_PREFIX.test(mainTokens[0]) || (!KNOWN_KEY_PREFIX.test(mainTokens[1]) && !/\s/.test(mainTokens[0]) && /\s/.test(mainTokens[1]));
      const key = firstIsKey ? mainTokens[0] : mainTokens[1];
      const name = firstIsKey ? mainTokens[1] : mainTokens[0];
      const extraNote = note ?? (mainTokens[2] ? mainTokens.slice(2).join(" · ").slice(0, 120) : undefined);
      if (looksLikeSecret(key)) items.push({ key, name: name.slice(0, 40), weight, expiresAt, note: extraNote });
      else invalidLines++;
      continue;
    }
    invalidLines++;
  }
  return { items, invalidLines };
}

export interface ParsedProviderImport {
  name?: string;
  preset?: string;
  baseUrl?: string;
  protocol?: "openai" | "anthropic";
  defaultModel?: string;
  models?: string[];
  mode?: string;
  key?: string;
  keyName?: string;
  useFirst?: boolean;
  noStandIn?: boolean;
  maxImages?: number;
  modelMap?: Record<string, string>;
  rateWindows?: RateWindow[];
}

/**
 * Parse a `magpie://import?...` or `crane://import-provider?...` URI into validated provider config.
 * Supports query params as well as base64url JSON `data=` payloads used by Magpie share links.
 */
export function parseProviderImportUri(uri: string): ParsedProviderImport {
  if (typeof uri !== "string" || !uri.trim() || uri.length > 32_768)
    throw Object.assign(new Error("import URI must be a non-empty string"), { status: 400 });
  let u: URL;
  try { u = new URL(uri.trim()); } catch { throw Object.assign(new Error("invalid import URI"), { status: 400 }); }
  if (!["magpie:", "crane:"].includes(u.protocol))
    throw Object.assign(new Error("import URI must use magpie:// or crane://"), { status: 400 });
  const target = `${u.hostname}${u.pathname}`.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!["import", "import-provider", "provider"].includes(target))
    throw Object.assign(new Error("unsupported import URI action (expected import)"), { status: 400 });

  let payload: Record<string, any> = {};
  const rawData = u.searchParams.get("data");
  if (rawData) {
    try {
      const b64 = rawData.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) payload = decoded;
    } catch {
      throw Object.assign(new Error("import URI data payload must be valid base64 JSON"), { status: 400 });
    }
  }
  const param = (k: string, ...aliases: string[]) => {
    for (const key of [k, ...aliases]) {
      const v = u.searchParams.get(key);
      if (v !== null && v !== "") return v;
      if (payload[key] !== undefined && payload[key] !== null) return payload[key];
    }
    return undefined;
  };
  const parseJson = (v: unknown, label: string) => {
    if (typeof v !== "string") return v;
    try { return JSON.parse(v); } catch { throw Object.assign(new Error(`invalid JSON in ${label}`), { status: 400 }); }
  };
  const parseBool = (v: unknown) => v === true || v === "true" || v === "1" ? true : v === false || v === "false" || v === "0" ? false : undefined;

  const rawProto = param("protocol", "api", "type");
  const protocol = rawProto === "anthropic" ? "anthropic" : rawProto === "openai" || rawProto === "openai-completions" || rawProto === "openai-responses" ? "openai" : undefined;
  const rawModels = param("models");
  let models: string[] | undefined;
  if (Array.isArray(rawModels)) models = rawModels.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
  else if (typeof rawModels === "string") {
    models = rawModels.trim().startsWith("[") ? parseJson(rawModels, "models") : rawModels.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const modelMap = parseJson(param("modelMap", "model_map"), "modelMap");
  const rateWindows = parseJson(param("rateWindows", "rate_windows"), "rateWindows");
  const maxImagesRaw = param("maxImages", "max_images");
  const maxImages = maxImagesRaw !== undefined ? Number(maxImagesRaw) : undefined;

  return {
    ...(param("name") ? { name: String(param("name")).slice(0, 60) } : {}),
    ...(param("preset") ? { preset: String(param("preset")) } : {}),
    ...(param("baseUrl", "base_url", "url") ? { baseUrl: String(param("baseUrl", "base_url", "url")) } : {}),
    ...(protocol ? { protocol } : {}),
    ...(param("defaultModel", "model") ? { defaultModel: String(param("defaultModel", "model")) } : {}),
    ...(models?.length ? { models } : {}),
    ...(param("mode") ? { mode: String(param("mode")) } : {}),
    ...(param("key", "apiKey", "api_key") ? { key: String(param("key", "apiKey", "api_key")) } : {}),
    ...(param("keyName", "key_name") ? { keyName: String(param("keyName", "key_name")) } : {}),
    ...(parseBool(param("useFirst", "use_first")) !== undefined ? { useFirst: parseBool(param("useFirst", "use_first")) } : {}),
    ...(parseBool(param("noStandIn", "no_stand_in")) !== undefined ? { noStandIn: parseBool(param("noStandIn", "no_stand_in")) } : {}),
    ...(maxImages !== undefined && Number.isInteger(maxImages) && maxImages >= 0 && maxImages <= 64 ? { maxImages } : {}),
    ...(modelMap ? { modelMap } : {}),
    ...(rateWindows ? { rateWindows } : {}),
  };
}
