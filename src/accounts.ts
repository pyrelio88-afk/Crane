import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AccountConfig, ModelRequest, ModelReply, Usage } from "./types.ts";
import { HttpError } from "./types.ts";
import { makeProvider } from "./providers/index.ts";
import { requestForSlot, visionCapable } from "./vision.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { isLocalMagpieGateway, MAGPIE_GATEWAY_DISABLED } from "./profiles.ts";
import { redactLogText } from "./security/redact.ts";
import { classifyUpstreamStatus, extractRetryAfterMs, type UpstreamErrorKind } from "./vendor-error.ts";
import { LOCKED_CREDENTIALS } from "./security/secret-store.ts";
import { slotBlockedReason } from "./pool-guard.ts";
import { pluginCredKey, unsupportedUntil } from "./pool-marks.ts";
import {
  AFFINITY_DEFAULT_MINUTES, effectiveRateAt, groupIdOf, isGroupRef, keyAllowsModel, memberOrder,
  modelMapHasMatch, paceScore, resolveMappedModel,
  type AffinityStore, type QuotaView, type RouteContext, type RouteTrace, type TraceCandidate,
} from "./routing.ts";
import type { AffinityMode, RoutingConfig } from "./types/routing.ts";

/** Fingerprint of a key for logs/state: sha256 prefix, never the key itself. */
export const keyFingerprint = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 12);

/** One line per attempt, consumed by the usage ledger. */
export interface AttemptRecord {
  accountId: string; provider: string; preset?: string; keyFp?: string;
  alias?: string; model: string; mappedModel?: string; servedModel?: string; rateMultiplier?: number;
  status: "ok" | ErrorKind; httpStatus?: number; message?: string;
  usage?: Usage; latencyMs: number; ttftMs?: number; session?: string;
  /** BC-15: the request went out and no reply came back; it may have been billed.
   *  QA1 NT-F8: "accepted" = the upstream answered 2xx / streamed output, then the attempt failed (cut stream, total
   *  timeout, head with no data). It ran and may be billed; tokens unknown. */
  outcome?: "uncertain" | "accepted";
}

export interface PoolOptions {
  random?: () => number;
  userHome?: string;
  /** Persist account state (disabled / cooldown / reason) across restarts. */
  stateFile?: string;
  /** Called for every attempt, success or failure (usage ledger). */
  onAttempt?: (r: AttemptRecord) => void;
  /** Called before each request; throw to block it (budgets). */
  beforeRequest?: () => void;
  /** Resolve a native ChatGPT sign-in profile to a fresh access token (refreshing it when needed). */
  resolveChatGPT?: (profile: string) => Promise<string | undefined>;
  /** Execute a Crane-native PluginHost OAuth account slot directly in-process via isolated worker IPC. */
  runPlugin?: (
    pluginId: string,
    handle: string,
    req: ModelRequest,
    onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void,
  ) => Promise<ModelReply>;
  /** Redacted quota view of a pool account (smart / pace routing). Undefined = unknown, never guessed. */
  quota?: (cfg: AccountConfig) => QuotaView | undefined;
  /** Optional unit-price resolver per 1M input tokens (drives "cheap" routing). */
  price?: (cfg: AccountConfig, model: string, now: Date) => number | undefined;
  /** Where session affinity is remembered (state/affinity-<role>.json). */
  affinity?: AffinityStore;
  /** Role-level routing: affinity default and route groups. */
  routing?: RoutingConfig;
}

/**
 * 错误分类（参考 magpie 的休息规则与 new-api 的自动禁用思路，未复用代码）：
 *  bad_request      400/413/422/上下文超长 → 原样返回调用方，不切号、不冷却
 *  model_not_found  404/模型不存在          → 标记 (账号, 模型) 不支持，切下一个
 *  auth             401/403/key 无效        → 禁用该账号并记录原因，切下一个
 *  no_credit        402/余额不足/quota      → 休息 30 分钟，切下一个
 *  rate_limit       429                     → Retry-After（≤1h），否则 60s 起翻倍到 30 分钟
 *  server           5xx/529/网络/超时        → 1 分钟起翻倍到 10 分钟
 *  config           本地缺少 key 环境变量     → 本轮跳过，不记状态
 *  aborted          用户取消                  → 直接抛出
 */
export type ErrorKind = UpstreamErrorKind | "config" | "aborted";

export function classify(err: unknown): { kind: ErrorKind; status?: number; message: string; retryAfterMs?: number } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = redactLogText(rawMessage);
  if ((err as any)?.name === "AbortError" || (err as any)?.aborted) return { kind: "aborted", message };
  if (!(err instanceof HttpError)) return { kind: "server", message };
  const retryAfterMs = err.retryAfterMs ?? extractRetryAfterMs({ text: rawMessage, status: err.status });
  const base = { status: err.status, message, retryAfterMs };
  if ((err as any).config) return { kind: "config", ...base };
  return { kind: classifyUpstreamStatus(err.status, rawMessage), ...base };
}

const MIN = 60_000;
export const REST = {
  noCreditMs: 30 * MIN,
  rateBaseMs: MIN, rateCapMs: 30 * MIN, retryAfterCapMs: 60 * MIN,
  serverBaseMs: MIN, serverCapMs: 10 * MIN,
  modelUnsupportedMs: 24 * 60 * MIN,
};

export interface SlotState {
  cooldownUntil: number;        // epoch ms; 0 = ready
  restKind?: ErrorKind;         // why it is resting
  restSource?: "quota";         // set when the rest came from a quota snapshot, not a failed request
  streak: number;               // consecutive failures of the same kind (drives doubling)
  fails: number;
  okCount?: number;             // successful turns (drives "usage" routing)
  ttftMs?: number;              // last first-token latency (drives "fast" routing)
  disabled?: { reason: string; at: number; keyFp?: string };
  unsupported: Record<string, number>; // model → until (epoch ms)
  unsupportedCred?: string;     // plugin credential (id:handle) the marks were recorded against; others drop them on load
  lastError?: string;
  lastOkAt?: number;
}

interface Slot { cfg: AccountConfig; st: SlotState }

export interface Attempt { accountId: string; model: string; kind?: ErrorKind; status?: number; message?: string }

/** Thrown when a turn cannot be served; carries each try so the UI can show it. */
export class PoolError extends HttpError {
  attempts: Attempt[];
  kind: ErrorKind | "exhausted";
  /** When every account was turned away for rate limits: the soonest moment one of them is ready again (epoch ms). */
  coolUntil?: number;
  constructor(status: number, message: string, attempts: Attempt[], kind: ErrorKind | "exhausted", coolUntil?: number) {
    super(status, message);
    this.attempts = attempts;
    this.kind = kind;
    if (coolUntil) this.coolUntil = coolUntil;
  }
}

/** A failed turn's error line. "all accounts failed (tried …)" already lists every try, so only other pool errors get the list appended. */
export function turnErrorText(e: any): string {
  const detail = e instanceof PoolError && e.kind !== "exhausted" && e.attempts.length > 1 ? ` [${e.attempts.map((a) => `${a.accountId}:${a.kind}`).join(", ")}]` : "";
  return `${e?.message ?? e}${detail}`;
}

/** The composer's "冷却到 14:05": only when every attempt was a rate limit, the soonest cooldown among the tried slots. */
export function coolUntilOf(attempts: { kind?: string }[], slots: { st: { cooldownUntil: number } }[], now = Date.now()): number | undefined {
  if (!attempts.length || attempts.some((a) => a.kind !== "rate_limit")) return undefined;
  const t = slots.map((s) => s.st.cooldownUntil).filter((u) => u > now);
  return t.length ? Math.min(...t) : undefined;
}

export interface CompleteHooks {
  /** Role-level model alias (e.g. "strong"). Only accounts that serve it are used — no silent downgrade. */
  model?: string;
  execution?: import("./execution-selection.ts").PoolExecutionSelection;
  /** Session id, carried into usage records. */
  session?: string;
  onPick?: (accountId: string, model: string) => void;
  /** Called on each streamed delta. After the first one the pool never fails over. */
  onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void;
  onAttemptFailed?: (a: Attempt) => void;
  /** Turn number in the session (affinity "turn" / "auto" keep within a turn). */
  turn?: number;
  /** What group rules can look at (estimated tokens, images, effort, compaction). */
  context?: RouteContext;
  /** Override the affinity mode for this request (compaction uses "off"). */
  affinity?: AffinityMode;
  /** Receives the decision trace of this request, success or failure. */
  onTrace?: (t: RouteTrace) => void;
}

/** A slot and the model id it is asked for (a group member may pick another model than the role alias). */
interface Cand { slot: Slot; model: string; via?: string }
/** Why a slot cannot take a request right now. */
type Unusable = { code: "not_served" | "disabled_auth" | "model_unsupported" | "expired" | "key_model_filtered" | "too_many_images" | "gateway_disabled"; until?: number; detail?: string };

/**
 * A role's account pool.
 * - `priority`: strict tiers, lower is tried first (default 0).
 * - `weight`: weighted-random share inside a tier (default 1).
 * Legacy configs (no account sets `priority`) keep v0.1 behaviour: higher `weight` is tried first.
 * Keys are always the user's own API keys — never a web-subscription login.
 */
export class AccountPool {
  slots: Slot[];
  private legacy: boolean;
  private rand: () => number;
  opts: PoolOptions;

  constructor(accounts: AccountConfig[], opts: PoolOptions = {}) {
    this.slots = accounts.map((cfg) => ({ cfg, st: { cooldownUntil: 0, streak: 0, fails: 0, unsupported: {} } }));
    this.legacy = !accounts.some((a) => a.priority !== undefined || a.poolMode !== undefined);
    this.rand = opts.random ?? Math.random;
    this.opts = opts;
    this.loadState();
  }

  /** Model id this account uses for a role-level alias; undefined = it does not serve it. */
  static modelFor(cfg: AccountConfig, alias?: string): string | undefined {
    if (!alias) return cfg.model ?? (cfg.models ? Object.values(cfg.models)[0] : undefined);
    if (cfg.poolModels?.includes(alias)) return alias;
    return cfg.models?.[alias] ?? (cfg.model === alias ? alias : undefined) ?? (modelMapHasMatch(alias, cfg.modelMap) ? alias : undefined);
  }

  /** Known model IDs and aliases that this pool can route. Wildcard mappings also accept typed IDs. */
  availableModels(now = Date.now()): string[] {
    const models = new Set<string>();
    for (const slot of this.slots) {
      const { model, models: aliases, poolModels, modelMap } = slot.cfg;
      for (const id of [model, ...Object.keys(aliases ?? {}), ...(poolModels ?? []), ...Object.keys(modelMap ?? {})]) {
        if (id && !id.includes("*") && !this.unusable(slot, AccountPool.modelFor(slot.cfg, id), now)) models.add(id);
      }
    }
    for (const id of Object.keys(this.opts.routing?.groups ?? {})) {
      const ref = `group/${id}`;
      if (this.servingSlots(ref).some(({ slot, model }) => !this.unusable(slot, model, now))) models.add(ref);
    }
    return [...models];
  }

  private currentFp(cfg: AccountConfig): string | undefined {
    try { return keyFingerprint(this.resolveKey(cfg)); } catch { return undefined; }
  }

  private loadState() {
    const f = this.opts.stateFile;
    if (!f || !existsSync(f)) return;
    let saved: Record<string, SlotState> = {};
    try { saved = JSON.parse(readFileSync(f, "utf8")).accounts ?? {}; } catch { return; }
    for (const slot of this.slots) {
      const st = saved[slot.cfg.id];
      if (!st) continue;
      slot.st = { cooldownUntil: 0, streak: 0, fails: 0, unsupported: {}, ...(st as Partial<SlotState>) };
      if (typeof slot.st.lastError === "string") slot.st.lastError = redactLogText(slot.st.lastError);
      if (typeof slot.st.disabled?.reason === "string") slot.st.disabled.reason = redactLogText(slot.st.disabled.reason);
      // Older builds stored a negative ttft (an epoch subtracted twice); treat it as unmeasured.
      if (typeof slot.st.ttftMs === "number" && !(slot.st.ttftMs >= 0)) slot.st.ttftMs = undefined;
      // A disabled account comes back automatically when its key changes.
      const fp = this.currentFp(slot.cfg);
      if (slot.st.disabled?.keyFp && fp && fp !== slot.st.disabled.keyFp) slot.st.disabled = undefined;
      // Model marks recorded against other plugin credentials (a new handle after sign-in/import) do not apply.
      if (slot.st.unsupportedCred && slot.st.unsupportedCred !== pluginCredKey(slot.cfg)) { slot.st.unsupported = {}; slot.st.unsupportedCred = undefined; }
    }
  }

  saveState() {
    const f = this.opts.stateFile;
    if (!f) return;
    mkdirSync(dirname(f), { recursive: true });
    const accounts: Record<string, SlotState> = {};
    for (const s of this.slots) accounts[s.cfg.id] = s.st;
    writeJsonAtomic(f, { version: 1, updated: new Date().toISOString(), accounts });
  }

  /** Clear disabled/cooldown/unsupported state (all accounts or one). */
  reset(accountId?: string) {
    for (const s of this.slots) if (!accountId || s.cfg.id === accountId) s.st = { cooldownUntil: 0, streak: 0, fails: 0, unsupported: {} };
    this.saveState();
  }

  /** Drop "model not supported" marks of the matching accounts (their credentials changed). Returns how many slots changed. */
  clearUnsupported(match: (cfg: AccountConfig) => boolean): number {
    let n = 0;
    for (const s of this.slots) if (match(s.cfg) && Object.keys(s.st.unsupported).length) { s.st.unsupported = {}; s.st.unsupportedCred = undefined; n++; }
    if (n) this.saveState();
    return n;
  }

  resolveKey(cfg: AccountConfig): string {
    if (cfg.apiKey) return cfg.apiKey;
    if (cfg.apiKeyEnv) {
      const v = process.env[cfg.apiKeyEnv];
      if (!v) throw Object.assign(new HttpError(401, `env ${cfg.apiKeyEnv} is not set for account ${cfg.id}`), { config: true });
      return v;
    }
    // Key exists in the pool but this machine cannot decrypt it: skip as config, never rest or mark the account.
    if ((cfg as any).credentialLocked) throw Object.assign(new HttpError(401, `account ${cfg.id}: ${LOCKED_CREDENTIALS}`), { config: true });
    if (cfg.keyOptional) return "not-needed";
    throw Object.assign(new HttpError(401, `account ${cfg.id} has no apiKey or apiKeyEnv`), { config: true });
  }

  private tierOf(s: Slot): number {
    return this.legacy ? -(s.cfg.weight ?? 1) : s.cfg.priority ?? 0;
  }

  /** Weighted random permutation (Efraimidis–Spirakis): key = u^(1/w), larger first. */
  private weighted(list: Slot[]): Slot[] {
    return list
      .map((s) => ({ s, k: Math.pow(this.rand(), 1 / Math.max(1e-6, this.legacy ? 1 : s.cfg.weight ?? 1)) }))
      .sort((a, b) => b.k - a.k)
      .map((x) => x.s);
  }

  /** Every slot (and model) an alias or route group may reach, whatever its state (context-window sizing). */
  servingSlots(alias?: string): { slot: Slot; model: string }[] {
    if (!isGroupRef(alias)) return this.slots.filter((s) => AccountPool.modelFor(s.cfg, alias) !== undefined).map((s) => ({ slot: s, model: AccountPool.modelFor(s.cfg, alias)! }));
    const out: { slot: Slot; model: string }[] = [];
    const walk = (id: string, depth: number) => {
      const g = this.opts.routing?.groups?.[id];
      if (!g || depth > 8) return;
      for (const m of g.members) {
        if (isGroupRef(m)) { walk(groupIdOf(m), depth + 1); continue; }
        const cut = m.indexOf("/"), prov = m.slice(0, cut), model = m.slice(cut + 1);
        for (const s of this.slots) if ((s.cfg.poolProvider ?? s.cfg.id) === prov && (s.cfg.model === model || s.cfg.poolModels?.includes(model) || Object.values(s.cfg.models ?? {}).includes(model) || modelMapHasMatch(model, s.cfg.modelMap))) out.push({ slot: s, model });
      }
    };
    walk(groupIdOf(alias), 0);
    return out;
  }

  /** Is this slot usable for `model` at all (ignoring a temporary rest)? */
  private unusable(s: Slot, model: string | undefined, now: number, ctx?: RouteContext): Unusable | undefined {
    if (model === undefined) return { code: "not_served" };
    if (isLocalMagpieGateway(s.cfg.baseUrl, this.opts.userHome)) return { code: "gateway_disabled", detail: MAGPIE_GATEWAY_DISABLED };
    if (s.st.disabled) return { code: "disabled_auth", detail: redactLogText(s.st.disabled.reason).slice(0, 120) };
    if (s.cfg.expiresAt) {
      const exp = Date.parse(s.cfg.expiresAt);
      if (Number.isFinite(exp) && exp <= now) return { code: "expired", until: exp };
    }
    if (s.cfg.keyModels?.length && !keyAllowsModel(model, s.cfg.keyModels)) return { code: "key_model_filtered" };
    if (s.cfg.maxImages !== undefined) {
      const imgs = ctx?.imageCount ?? (ctx?.images ? 1 : 0);
      if (imgs > s.cfg.maxImages) return { code: "too_many_images", detail: `${imgs} > max ${s.cfg.maxImages}` };
    }
    const u = unsupportedUntil(s.st, model, now); // shared with the gateway's candidate order (BC-12)
    if (u) return { code: "model_unsupported", until: u };
    return undefined;
  }

  /** Ready slots by tier then the provider's routing mode; resting ones are returned separately (soonest first). */
  private rank(list: Slot[], now: number, alias?: string): { ready: Slot[]; resting: Slot[] } {
    const ready = list.filter((s) => s.st.cooldownUntil <= now);
    const resting = list.filter((s) => s.st.cooldownUntil > now).sort((a, b) => a.st.cooldownUntil - b.st.cooldownUntil);
    const tiers = [...new Set(ready.map((s) => this.tierOf(s)))].sort((a, b) => a - b);
    return { ready: tiers.flatMap((t) => this.arrange(ready.filter((s) => this.tierOf(s) === t), now, alias)), resting };
  }

  /** Order in which accounts are tried: ready ones by tier then weight; resting ones last (soonest first). Disabled/unsupported are dropped. */
  order(alias?: string, now = Date.now()): Slot[] {
    const usable = this.slots.filter((s) => !this.unusable(s, AccountPool.modelFor(s.cfg, alias), now));
    const { ready, resting } = this.rank(usable, now, alias);
    return [...ready, ...resting];
  }

  /**
   * 号池内的排序（对应号池面板里的路由方式）：
   *  rotate   权重随机（默认，分摊请求）
   *  order    保持列表顺序（前一个不可用才用下一个）
   *  usage    最少使用：成功回合最少的先用，把负载摊开
   *  fast     速度优先：上次首字最快的先用，没测过的排在已知的后面
   *  drain    用完再换：最近一次成功的先用（粘住它直到它冷却/失败）；从没成功过的保持列表顺序。
   *  smart    智能：额度快照显示有余量的账号里，决定性窗口最先重置的先用（重置前把它用掉）。
   *  pace     到期前用完：剩余% ÷ 距重置小时数，最高的先用。
   *  weight   权重均衡：按 okCount / weight 最小者先用（确定性加权均衡，Magpie Weight）。
   *  cheap    低价优先：结合时段费率倍率 (rateWindows) 与价格表，有效费率/价格最低的先用（free/discount first）。
   *  expiring 临期优先：最快到期 (expiresAt) 或额度最快重置的先用，无到期时间的排在后面。
   */
  private arrange(list: Slot[], now = Date.now(), alias?: string): Slot[] {
    const groups = new Map<string, Slot[]>();
    for (const s of list) {
      const m = (s.cfg as any).poolMode ?? "rotate";
      const key = ["rotate", "order", "usage", "fast", "drain", "smart", "pace", "weight", "cheap", "expiring"].includes(m) ? m : "rotate";
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(s);
    }
    const out: Slot[] = [];
    for (const [mode, group] of groups) {
      if (mode === "order") out.push(...group);
      else if (mode === "usage") out.push(...[...group].sort((a, b) => (a.st.okCount ?? 0) - (b.st.okCount ?? 0)));
      else if (mode === "fast") out.push(...[...group].sort((a, b) => (a.st.ttftMs ?? Infinity) - (b.st.ttftMs ?? Infinity)));
      else if (mode === "drain") out.push(...[...group].sort((a, b) => (b.st.lastOkAt ?? -Infinity) - (a.st.lastOkAt ?? -Infinity) || 0));
      else if (mode === "weight") {
        out.push(...[...group].sort((a, b) => {
          const wa = Math.max(1, a.cfg.weight ?? 1), wb = Math.max(1, b.cfg.weight ?? 1);
          const ra = (a.st.okCount ?? 0) / wa, rb = (b.st.okCount ?? 0) / wb;
          return ra !== rb ? ra - rb : wb - wa;
        }));
      } else if (mode === "cheap") {
        const at = new Date(now);
        const priced: { s: Slot; score: number }[] = [];
        const discount: { s: Slot; rate: number }[] = [];
        const neutral: Slot[] = [];
        const peak: { s: Slot; rate: number }[] = [];
        for (const s of group) {
          const rawModel = AccountPool.modelFor(s.cfg, alias) ?? s.cfg.model;
          const mapped = resolveMappedModel(rawModel, s.cfg.modelMap);
          const base = this.opts.price?.(s.cfg, mapped, at) ?? this.opts.price?.(s.cfg, rawModel, at);
          const { rate } = effectiveRateAt(s.cfg.rateWindows, at);
          if (base !== undefined) priced.push({ s, score: base * rate });
          else if (rate < 1) discount.push({ s, rate });
          else if (rate > 1) peak.push({ s, rate });
          else neutral.push(s);
        }
        priced.sort((a, b) => a.score - b.score);
        discount.sort((a, b) => a.rate - b.rate);
        peak.sort((a, b) => a.rate - b.rate);
        out.push(...priced.map((x) => x.s), ...discount.map((x) => x.s), ...neutral, ...peak.map((x) => x.s));
      } else if (mode === "expiring") {
        const exp: { s: Slot; at: number }[] = [], perpetual: Slot[] = [];
        for (const s of group) {
          const kExp = s.cfg.expiresAt ? Date.parse(s.cfg.expiresAt) : NaN;
          const q = this.quotaOf(s.cfg);
          const qExp = q.known && q.headroom !== false && q.resetsAt !== undefined && q.resetsAt > now ? q.resetsAt : NaN;
          const candidates = [kExp, qExp].filter((t) => Number.isFinite(t) && t > now);
          if (!candidates.length) perpetual.push(s);
          else exp.push({ s, at: Math.min(...candidates) });
        }
        exp.sort((a, b) => a.at - b.at);
        out.push(...exp.map((x) => x.s), ...perpetual);
      }
      else if (mode === "smart" || mode === "pace") out.push(...this.byQuota(group, mode, now));
      else out.push(...this.weighted(group));
    }
    return out;
  }

  /** Quota view of a slot; anything the snapshot does not say is unknown. */
  quotaOf(cfg: AccountConfig): QuotaView {
    try { return this.opts.quota?.(cfg) ?? { known: false }; } catch { return { known: false }; }
  }

  private byQuota(group: Slot[], mode: "smart" | "pace", now: number): Slot[] {
    const known: { s: Slot; k: number }[] = [], unknown: Slot[] = [], spent: Slot[] = [];
    for (const s of group) {
      const q = this.quotaOf(s.cfg);
      if (q.known && q.headroom === false) { spent.push(s); continue; }
      const k = mode === "smart" ? (q.known && q.resetsAt !== undefined ? q.resetsAt : undefined) : paceScore(q, now);
      if (k === undefined) unknown.push(s); else known.push({ s, k });
    }
    // Stable sorts: equal keys keep the list order.
    known.sort((a, b) => (mode === "smart" ? a.k - b.k : b.k - a.k));
    return [...known.map((x) => x.s), ...unknown, ...spent];
  }

  status() {
    const now = Date.now();
    return this.slots.map((s) => ({
      id: s.cfg.id, model: s.cfg.model, models: s.cfg.models, provider: s.cfg.provider, preset: s.cfg.preset,
      poolProvider: (s.cfg as any).poolProvider, poolKey: (s.cfg as any).poolKey, keyLabel: (s.cfg as any).keyLabel,
      poolAccount: (s.cfg as any).poolAccount, accountLabel: (s.cfg as any).accountLabel, accountPlan: (s.cfg as any).accountPlan,
      poolMode: (s.cfg as any).poolMode, okCount: s.st.okCount ?? 0, ttftMs: s.st.ttftMs,
      vision: visionCapable(s.cfg, s.cfg.models?.main || s.cfg.models?.strong || s.cfg.model),
      priority: s.cfg.priority ?? 0, weight: s.cfg.weight ?? 1,
      ready: !s.st.disabled && s.st.cooldownUntil <= now && !isLocalMagpieGateway(s.cfg.baseUrl, this.opts.userHome),
      cooldownMs: Math.max(0, s.st.cooldownUntil - now),
      restKind: s.st.cooldownUntil > now ? s.st.restKind : undefined,
      restSource: s.st.cooldownUntil > now ? s.st.restSource : undefined,
      disabled: s.st.disabled?.reason,
      unsupported: Object.entries(s.st.unsupported).filter(([, t]) => t > now).map(([m]) => m),
      fails: s.st.fails, lastError: s.st.lastError, lastOkAt: s.st.lastOkAt,
    }));
  }

  /**
   * Rest the slots of one pool account until a quota window resets (opt-in, from a snapshot).
   * Never shortens an existing rest, never touches disabled slots. Returns how many slots changed.
   */
  restForQuota(poolProvider: string, poolAccount: string, until: number, now = Date.now()): number {
    let n = 0;
    for (const s of this.slots) {
      const c = s.cfg as any;
      if (c.poolProvider !== poolProvider || c.poolAccount !== poolAccount || s.st.disabled || until <= now || s.st.cooldownUntil >= until) continue;
      s.st.cooldownUntil = until; s.st.restKind = "no_credit"; s.st.restSource = "quota";
      s.st.lastError = "no_credit: 额度快照显示窗口已用完，休息到重置时间";
      n++;
    }
    if (n) this.saveState();
    return n;
  }

  /** Apply a classified failure to an account's state. Returns true if the pool may try another account. */
  penalize(slot: Slot, model: string, c: ReturnType<typeof classify>, keyFp?: string): boolean {
    const st = slot.st;
    const now = Date.now();
    st.lastError = `${c.kind}: ${c.message.slice(0, 200)}`;
    switch (c.kind) {
      case "bad_request": return false;       // the request itself is wrong: no rest, no failover
      case "aborted": return false;
      case "config": return true;              // missing key locally: skip without recording state
      case "region_blocked": return true;      // geo/region refusal: rotate without disabling key or sleeping
      case "model_not_found":
        st.unsupported[model] = now + REST.modelUnsupportedMs;
        st.unsupportedCred = pluginCredKey(slot.cfg);
        return true;
      case "auth":
        st.disabled = { reason: `auth ${c.status ?? ""}: ${c.message.slice(0, 160)}`.trim(), at: now, keyFp };
        st.fails++;
        return true;
    }
    st.fails++;
    st.streak = st.restKind === c.kind ? st.streak + 1 : 1;
    st.restKind = c.kind;
    st.restSource = undefined;
    let ms: number;
    if (c.kind === "no_credit") ms = REST.noCreditMs;
    else if (c.kind === "rate_limit") {
      const retry = typeof c.retryAfterMs === "number" && Number.isFinite(c.retryAfterMs) && c.retryAfterMs > 0
        ? Math.max(1000, Math.min(c.retryAfterMs, REST.retryAfterCapMs)) : undefined;
      ms = retry ?? Math.min(REST.rateCapMs, REST.rateBaseMs * 2 ** (st.streak - 1));
    } else ms = Math.min(REST.serverCapMs, REST.serverBaseMs * 2 ** (st.streak - 1));
    st.cooldownUntil = now + ms;
    if (slot.cfg.autoDisableAfter && st.streak >= slot.cfg.autoDisableAfter) {
      st.disabled = { reason: `auto_disabled after ${st.streak} consecutive ${c.kind} failures`, at: now, keyFp };
    }
    return true;
  }

  succeed(slot: Slot, ttftMs?: number) {
    const clean = !slot.st.cooldownUntil && !slot.st.streak && !slot.st.fails;
    slot.st.okCount = (slot.st.okCount ?? 0) + 1;
    if (ttftMs !== undefined && Number.isFinite(ttftMs) && ttftMs >= 0) slot.st.ttftMs = Math.round(ttftMs);
    slot.st.lastOkAt = Date.now();
    if (clean) return;
    slot.st.cooldownUntil = 0;
    slot.st.streak = 0;
    slot.st.restKind = undefined;
    slot.st.restSource = undefined;
    slot.st.fails = 0;
    slot.st.lastOkAt = Date.now();
  }

  private labelOf(cfg: AccountConfig): string | undefined {
    const l = (cfg as any).accountLabel ?? (cfg as any).keyLabel;
    return typeof l === "string" && l ? redactLogText(l).slice(0, 40) : undefined;
  }

  static providerOf(cfg: AccountConfig): string {
    return cfg.poolProvider ?? cfg.preset ?? cfg.provider;
  }

  static executionAccountId(cfg: AccountConfig): string {
    return cfg.poolAccount ?? cfg.poolKey ?? cfg.id;
  }

  executionAccounts(providerId: string, accountId?: string): Slot[] {
    return this.slots.filter(({ cfg }) => AccountPool.providerOf(cfg) === providerId && (!accountId || AccountPool.executionAccountId(cfg) === accountId));
  }

  executionOptions() {
    return this.slots.map(({ cfg, st }) => ({
      providerId: AccountPool.providerOf(cfg),
      accountId: AccountPool.executionAccountId(cfg),
      label: this.labelOf(cfg) ?? cfg.id,
      models: [...new Set([cfg.model, ...Object.keys(cfg.models ?? {}), ...(cfg.poolModels ?? []), ...Object.keys(cfg.modelMap ?? {})])]
        .filter((model): model is string => Boolean(model && !model.includes("*") && !model.startsWith("group/"))),
      state: st.disabled ? "paused" : st.cooldownUntil > Date.now() ? "cooldown" : "ready",
      cooldownUntil: st.cooldownUntil || undefined,
    }));
  }

  private traceEntry(c: { slot: Slot; model?: string; via?: string }, state: TraceCandidate["state"], code: string, extra: Partial<TraceCandidate> = {}): TraceCandidate {
    const cfg = c.slot.cfg as any;
    return { slot: cfg.id, provider: cfg.poolProvider ?? cfg.provider, model: c.model, label: this.labelOf(cfg), ...(c.via ? { via: c.via } : {}), state, code, ...extra };
  }

  /** Candidates for a plain alias: usable slots in routing order, plus what was skipped and why. */
  private plainCandidates(alias: string | undefined, now: number, skipped: TraceCandidate[], ctx?: RouteContext, slots = this.slots): { ready: Cand[]; resting: Cand[] } {
    const usable: Slot[] = [];
    for (const s of slots) {
      const model = AccountPool.modelFor(s.cfg, alias);
      const u = this.unusable(s, model, now, ctx);
      if (u) { if (u.code !== "not_served") skipped.push(this.traceEntry({ slot: s, model }, "skipped", u.code, { until: u.until, detail: u.detail })); }
      else usable.push(s);
    }
    const { ready, resting } = this.rank(usable, now, alias);
    const cand = (s: Slot): Cand => ({ slot: s, model: AccountPool.modelFor(s.cfg, alias)! });
    return { ready: ready.map(cand), resting: resting.map(cand) };
  }

  /** Candidates for group/<id>: members in rule-then-failover order, each routed by its own provider mode; nested groups recurse. */
  private groupCandidates(id: string, ctx: RouteContext, now: number, trace: RouteTrace, skipped: TraceCandidate[], path: string[] = []): { ready: Cand[]; resting: Cand[] } {
    const g = this.opts.routing?.groups?.[id];
    if (!g) throw new PoolError(400, `route group "group/${id}" is not defined for this role`, [], "bad_request");
    if (path.includes(id) || path.length >= 8) return { ready: [], resting: [] }; // validated on load; defensive
    const { members, rule } = memberOrder(g, ctx);
    if (rule && !trace.rule) trace.rule = { group: id, index: rule.index, use: rule.use };
    const ready: Cand[] = [], resting: Cand[] = [];
    for (const m of members) {
      if (isGroupRef(m)) {
        const inner = this.groupCandidates(groupIdOf(m), ctx, now, trace, skipped, [...path, id]);
        ready.push(...inner.ready); resting.push(...inner.resting);
        continue;
      }
      const cut = m.indexOf("/");
      const prov = m.slice(0, cut), model = m.slice(cut + 1);
      const own = this.slots.filter((s) => ((s.cfg as any).poolProvider ?? s.cfg.id) === prov);
      if (!own.length) { skipped.push({ slot: m, provider: prov, model, via: m, state: "skipped", code: "not_bound" }); continue; }
      const serving = own.filter((s) => s.cfg.model === model || s.cfg.poolModels?.includes(model) || Object.values(s.cfg.models ?? {}).includes(model) || modelMapHasMatch(model, s.cfg.modelMap));
      if (!serving.length) { skipped.push({ slot: m, provider: prov, model, via: m, state: "skipped", code: "not_served" }); continue; }
      const usable = serving.filter((s) => {
        const u = this.unusable(s, model, now, ctx);
        if (u) skipped.push(this.traceEntry({ slot: s, model, via: m }, "skipped", u.code, { until: u.until, detail: u.detail }));
        return !u;
      });
      const r = this.rank(usable, now, model);
      ready.push(...r.ready.map((s) => ({ slot: s, model, via: m })));
      resting.push(...r.resting.map((s) => ({ slot: s, model, via: m })));
    }
    return { ready, resting };
  }

  /** Run one model turn, failing over across the pool — but only before any output was delivered. */
  async complete(req: Omit<ModelRequest, "model">, hooksOrPick?: CompleteHooks | ((accountId: string, model: string) => void)): Promise<ModelReply> {
    req = { ...req, tools: stableTools(req.tools) };
    const hooks: CompleteHooks = typeof hooksOrPick === "function" ? { onPick: hooksOrPick } : hooksOrPick ?? {};
    const alias = hooks.execution?.model ?? hooks.model;
    const now = Date.now();
    const ctx: RouteContext = { ...(hooks.context ?? {}) };
    const routing = this.opts.routing ?? {};
    const trace: RouteTrace = {
      at: now, alias, ...(ctx.compaction ? { compaction: true } : {}), ...(ctx.tokens !== undefined ? { tokens: ctx.tokens } : {}),
      affinity: { mode: hooks.affinity ?? routing.affinity ?? "auto", outcome: "off" }, candidates: [], outcome: "error",
    };
    const finish = (t: RouteTrace) => { try { hooks.onTrace?.(t); } catch { /* never break a turn */ } };
    try {
      const reply = await this.run(req, hooks, alias, ctx, now, trace);
      trace.outcome = "ok";
      return reply;
    } catch (e: any) {
      trace.outcome = "error";
      trace.error = redactLogText(String(e?.message ?? e)).slice(0, 300);
      throw e;
    } finally {
      if (trace.candidates.length > 60) trace.candidates = trace.candidates.slice(0, 60);
      finish(trace);
    }
  }

  private async run(req: Omit<ModelRequest, "model">, hooks: CompleteHooks, alias: string | undefined, ctx: RouteContext, now: number, trace: RouteTrace): Promise<ModelReply> {
    const attempts: Attempt[] = [];
    const skipped: TraceCandidate[] = [];
    let ready: Cand[], resting: Cand[];
    const selection = hooks.execution;
    if (selection) {
      const slots = this.executionAccounts(selection.providerId, selection.accountId).filter((s) => AccountPool.modelFor(s.cfg, alias));
      if (!slots.length) throw new PoolError(400, "selected account or provider does not serve the selected model", [], "bad_request");
      const firstModel = resolveMappedModel(AccountPool.modelFor(slots[0].cfg, alias)!, slots[0].cfg.modelMap);
      ({ ready, resting } = this.plainCandidates(alias, now, skipped, ctx,
        slots.filter((s) => resolveMappedModel(AccountPool.modelFor(s.cfg, alias)!, s.cfg.modelMap) === firstModel)));
    } else if (isGroupRef(alias)) {
      trace.group = groupIdOf(alias);
      ({ ready, resting } = this.groupCandidates(groupIdOf(alias), ctx, now, trace, skipped));
    } else {
      if (alias && !this.slots.some((s) => AccountPool.modelFor(s.cfg, alias)))
        throw new PoolError(400, `no account in this role serves model "${alias}" (Crane never substitutes another model silently)`, [], "bad_request");
      ({ ready, resting } = this.plainCandidates(alias, now, skipped, ctx));
    }
    // A slot reachable through two group members is asked once, at its first place.
    const seen = new Set<string>();
    let order = [...ready, ...(selection ? [] : resting.sort((a, b) => a.slot.st.cooldownUntil - b.slot.st.cooldownUntil))]
      .filter((c) => { const k = `${selection ? AccountPool.executionAccountId(c.slot.cfg) : c.slot.cfg.id}\0${c.model}`; if (seen.has(k)) return false; seen.add(k); return true; });
    const restingIds = new Set(resting.map((c) => c.slot.cfg.id));
    trace.mode = [...new Set(order.map((c) => (c.slot.cfg as any).poolMode ?? "rotate"))].join("+") || undefined;

    // ── Session affinity ──
    const aff = this.opts.affinity;
    const session = hooks.session;
    const affinityAlias = selection ? `execution:${selection.providerId}:${selection.accountId ?? "*"}:${alias}` : alias;
    let mode: AffinityMode = trace.affinity.mode;
    let strictPin: Cand | undefined;
    const prior = aff && session && mode !== "off" ? aff.get(session, affinityAlias) : undefined;
    if (prior) {
      const pinnedSlot = this.slots.find((s) => s.cfg.id === prior.slot);
      // A provider can set its own affinity; it wins for the conversation it holds.
      const own = (pinnedSlot?.cfg as any)?.poolAffinity as AffinityMode | undefined;
      if (own && !hooks.affinity) { mode = own; trace.affinity.mode = own; }
      const minutes = (this.opts.routing?.affinityMinutes ?? AFFINITY_DEFAULT_MINUTES) * 60_000;
      const sameTurn = hooks.turn !== undefined && prior.turn === hooks.turn;
      const keep = mode === "session" || mode === "strict" || (mode === "turn" && sameTurn) || (mode === "auto" && (sameTurn || now - prior.at < minutes));
      if (mode === "off") trace.affinity = { mode, outcome: "off" };
      else if (!keep) trace.affinity = { mode, outcome: "new", slot: prior.slot, reason: mode === "turn" ? "new_turn" : "cache_expired" };
      else {
        const i = order.findIndex((c) => c.slot.cfg.id === prior.slot);
        const hit = i >= 0 ? order[i] : undefined;
        const skip = skipped.find((x) => x.slot === prior.slot);
        const why = !pinnedSlot ? "gone" : skip ? skip.code : !hit ? "not_in_route" : restingIds.has(prior.slot) ? (pinnedSlot.st.restSource === "quota" ? "no_quota" : "cooling") : undefined;
        if (hit && !why) {
          order = [hit, ...order.slice(0, i), ...order.slice(i + 1)];
          trace.affinity = { mode, outcome: "kept", slot: prior.slot, reason: sameTurn ? "same_turn" : mode === "auto" ? "cache_warm" : mode };
          if (mode === "strict") strictPin = hit;
        } else if (mode === "strict") {
          trace.affinity = { mode, outcome: "strict_failed", slot: prior.slot, reason: why };
          for (const x of skipped) trace.candidates.push(x);
          if (hit) trace.candidates.push(this.traceEntry(hit, "skipped", why!, { until: hit.slot.st.cooldownUntil }));
          throw new PoolError(503, `strict affinity: the account this conversation is pinned to cannot answer now (${why}${hit ? `, until ${new Date(hit.slot.st.cooldownUntil).toISOString()}` : ""}); Crane does not switch accounts in strict mode`, [], "exhausted");
        } else trace.affinity = { mode, outcome: "broken", slot: prior.slot, reason: why };
      }
    } else if (mode !== "off") trace.affinity = { mode, outcome: session && aff ? "new" : "skipped" };

    trace.candidates.push(...skipped);
    if (!order.length) {
      if (selection && resting.length) throw new PoolError(429, "selected account is cooling down", [], "rate_limit",
        Math.min(...resting.map((candidate) => candidate.slot.st.cooldownUntil)));
      throw new PoolError(503, `no usable account${alias ? ` for "${alias}"` : ""}: every account is disabled or does not serve this model`, [], "exhausted");
    }
    let lastErr: unknown;
    let index = 0;
    const uncertainKeys = new Set<string>(); // BC-15: keys whose request may have run upstream this call
    const untried = () => { for (const c of order.slice(index)) trace.candidates.push(this.traceEntry(c, "untried", restingIds.has(c.slot.cfg.id) ? (c.slot.st.restSource === "quota" ? "no_quota" : "cooling") : "standby", restingIds.has(c.slot.cfg.id) ? { until: c.slot.st.cooldownUntil } : {})); };
    for (; index < order.length; index++) {
      const { slot, model, via } = order[index];
      const wasResting = restingIds.has(slot.cfg.id);
      const fail = (a: Attempt, code: string) => {
        attempts.push(a); hooks.onAttemptFailed?.(a);
        trace.candidates.push(this.traceEntry({ slot, model, via }, "failed", code, { detail: a.message ? redactLogText(a.message).slice(0, 160) : undefined, ...(wasResting ? { until: slot.st.cooldownUntil } : {}) }));
      };
      let key: string;
      let cfg = slot.cfg;
      const chatgpt = (slot.cfg as any).chatgptProfile as string | undefined;
      const pluginAcc = (slot.cfg as any).pluginAccount as { id: string; handle: string } | undefined;
      // Its 1:1 proxy is configured but cannot be read here: never fall back to a direct connection (RL1 N-9, pool-guard.ts).
      const blocked = slotBlockedReason(slot.cfg);
      if (blocked) {
        fail({ accountId: slot.cfg.id, model, kind: "config", message: blocked }, "proxy_unavailable");
        lastErr = new HttpError(401, blocked);
        if (strictPin) { index++; break; } continue;
      }
      if (chatgpt) {
        // 原生「用 ChatGPT 登录」：访问令牌在这一刻取（必要时刷新），从不落进日志或状态。
        let token: string | undefined, why = "ChatGPT 未登录或登录已失效，请重新登录";
        try { token = await this.opts.resolveChatGPT?.(chatgpt); } catch (e: any) { token = undefined; if (e?.message) why = redactLogText(String(e.message)).slice(0, 160); }
        if (!token) {
          fail({ accountId: slot.cfg.id, model, kind: "config", message: why }, "not_signed_in");
          lastErr = new HttpError(401, why);
          if (strictPin) { index++; break; } continue;
        }
        cfg = { ...cfg, apiKey: token };
      }
      if (pluginAcc && !this.opts.runPlugin) {
        fail({ accountId: slot.cfg.id, model, kind: "config", message: "插件宿主未挂载" }, "no_plugin_host");
        lastErr = new HttpError(500, "插件宿主未挂载");
        if (strictPin) { index++; break; } continue;
      }
      try { key = pluginAcc ? pluginAcc.handle : chatgpt ? cfg.apiKey! : this.resolveKey(slot.cfg); }
      catch (e) {
        fail({ accountId: slot.cfg.id, model, kind: "config", message: (e as Error).message }, "no_key");
        lastErr = e; if (strictPin) { index++; break; } continue;
      }
      const keyFp = keyFingerprint(key);
      if (uncertainKeys.has(keyFp)) {
        // BC-15: same key as a request that may still be running upstream: another channel of it would stack 429s and bills.
        trace.candidates.push(this.traceEntry({ slot, model, via }, "skipped", "same_key_uncertain"));
        continue;
      }
      this.opts.beforeRequest?.();
      const t0 = Date.now();
      let ttft: number | undefined;
      let delivered = false;
      const rateMultiplier = effectiveRateAt(cfg.rateWindows, new Date(t0)).rate;
      const upstreamModel = resolveMappedModel(model, cfg.modelMap);
      const mappedModel = upstreamModel !== model ? upstreamModel : undefined;
      const record = (r: Partial<AttemptRecord>) => {
        try {
          this.opts.onAttempt?.({
            accountId: slot.cfg.id, provider: slot.cfg.provider, preset: slot.cfg.preset, keyFp, alias, model,
            ...(mappedModel ? { mappedModel } : {}),
            ...(rateMultiplier !== 1 ? { rateMultiplier } : {}),
            latencyMs: Date.now() - t0, ttftMs: ttft, status: "ok", session: hooks.session, ...r,
          });
        } catch { /* the ledger must never break a turn */ }
      };
      try {
        hooks.onPick?.(slot.cfg.id, model);
        const onSlotDelta = (d: { type: "text" | "reasoning"; text: string }) => {
          if (!delivered) { delivered = true; ttft = Date.now() - t0; }
          hooks.onDelta?.(d);
        };
        const slotReq = { ...requestForSlot(req, visionCapable(cfg, upstreamModel)), model: upstreamModel };
        const reply = pluginAcc
          ? await this.opts.runPlugin!(pluginAcc.id, pluginAcc.handle, slotReq, onSlotDelta)
          : await makeProvider(cfg, key).complete(slotReq, onSlotDelta);
        const ttftMs = reply.ttftMs ?? ttft;
        record({ status: "ok", usage: reply.usage, servedModel: reply.servedModel, ttftMs });
        this.succeed(slot, ttftMs); // ttft is already a duration (ms since t0)
        this.saveState();
        trace.chosen = slot.cfg.id;
        const code = trace.affinity.outcome === "kept" && trace.affinity.slot === slot.cfg.id ? "affinity_kept"
          : trace.rule && index === 0 ? "rule_matched" : index === 0 ? "first_in_route" : "failover";
        trace.candidates.push(this.traceEntry({ slot, model, via }, "chosen", code));
        index++; untried();
        if (aff && session && trace.affinity.mode !== "off" && !hooks.context?.compaction) aff.set(session, affinityAlias, { slot: slot.cfg.id, turn: hooks.turn, at: Date.now() });
        return reply;
      } catch (e) {
        lastErr = e;
        const c = classify(e);
        const uncertain = e instanceof HttpError && e.uncertain === true && !req.signal?.aborted;
        if (uncertain) uncertainKeys.add(keyFp);
        const accepted = !uncertain && !req.signal?.aborted && ((e instanceof HttpError && e.accepted === true) || delivered); // QA1 NT-F8
        record({ status: c.kind, httpStatus: c.status, message: c.message.slice(0, 300), ...(uncertain ? { outcome: "uncertain" as const } : accepted ? { outcome: "accepted" as const } : {}) });
        if (c.kind === "aborted" || req.signal?.aborted) { trace.candidates.push(this.traceEntry({ slot, model, via }, "failed", "aborted")); index++; untried(); throw e; }
        const mayFailover = this.penalize(slot, model, c, keyFp);
        if (c.kind !== "bad_request" && c.kind !== "config") this.saveState();
        const a = { accountId: slot.cfg.id, model, kind: c.kind, status: c.status, message: c.message };
        attempts.push(a); hooks.onAttemptFailed?.(a);
        trace.candidates.push(this.traceEntry({ slot, model, via }, "failed", `failed_${c.kind}`, {
          detail: `${c.status ?? ""} ${c.message}`.trim().slice(0, 160), ...(slot.st.cooldownUntil > Date.now() ? { until: slot.st.cooldownUntil } : {}),
        }));
        if (!mayFailover) { index++; untried(); throw new PoolError(c.status ?? 400, c.message, attempts, c.kind); }
        if (delivered) { index++; untried(); throw new PoolError(c.status ?? 502, `stream broke after output started (no failover): ${c.message}`, attempts, c.kind); }
        if (e instanceof HttpError && e.accepted) {
          // 2xx received, then the reply was lost or corrupt: the upstream may have run it. Never re-send elsewhere.
          index++; untried();
          const pe = new PoolError(c.status ?? 502, `upstream accepted the request but the reply was lost or corrupt; not re-sent to another account (no double delivery): ${c.message}`, attempts, c.kind);
          pe.accepted = true;
          throw pe;
        }
        if (selection && (selection.accountId || (![401, 402, 403, 404, 429].includes(c.status ?? 0) && c.kind !== "region_blocked"))) {
          index++; untried(); throw new PoolError(c.status ?? 502, c.message, attempts, c.kind);
        }
        if (strictPin) { index++; untried(); trace.affinity.outcome = "strict_failed"; throw new PoolError(c.status ?? 502, `strict affinity: pinned account failed (${c.kind}) and Crane does not switch accounts in strict mode: ${c.message}`, attempts, c.kind); }
      }
    }
    untried();
    if (strictPin) trace.affinity.outcome = "strict_failed";
    const msg = redactLogText(lastErr instanceof Error ? lastErr.message : String(lastErr));
    const exhausted = new PoolError(
      lastErr instanceof HttpError ? lastErr.status : 502,
      `all accounts failed (tried ${attempts.map((a) => `${a.accountId}:${a.kind}`).join(", ")})${uncertainKeys.size ? "; a request that got no reply may still have run and been billed upstream" : ""}: ${msg}`,
      attempts, "exhausted", coolUntilOf(attempts, order.map((c) => c.slot)),
    );
    if (uncertainKeys.size) exhausted.uncertain = true;
    throw exhausted;
  }
}

/**
 * tools in one fixed order (by name) so the request prefix is byte-identical from step to step and between turns.
 * Provider prompt caches match on the exact prefix; tools assembled from MCP servers or skills can arrive in a different
 * order each time and silently miss the cache. Duplicate names keep their first definition.
 */
export function stableTools<T extends { name: string }>(tools: T[] | undefined): T[] {
  const seen = new Set<string>();
  return [...(tools ?? [])].filter((t) => t && typeof t.name === "string" && !seen.has(t.name) && (seen.add(t.name), true))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ("parameters" in t ? { ...t, parameters: sortKeys((t as { parameters?: unknown }).parameters) } : t))
    // descriptions with Windows line ends or trailing spaces (MCP servers, skill files) normalise to the same bytes
    .map((t) => (typeof (t as { description?: unknown }).description === "string" ? { ...t, description: tidyText((t as unknown as { description: string }).description) } : t));
}

/** object keys in a fixed order at every depth (arrays keep their order), so a schema built in a different key
 *  order (MCP servers, skills) still serialises to the same bytes and the cached prefix holds. */
export function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]));
}

/** Line ends to \n, trailing spaces off every line, no leading or trailing blank lines. Meaning unchanged, bytes stable. */
export function tidyText(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "");
}
