/**
 * How a pool slot's credential rests after a failure and recovers after a success (moved out of accounts.ts; the rules are
 * the classification table documented on `ErrorKind` there). The state written here is the credential's shared health
 * (pool-health.ts), so every role, the gateway and bots see it.
 *
 *  - BX-C02: failures of requests that were already in flight when the credential's current rest of the same kind began are
 *    the same event (N concurrent 429s are one 429): they do not add to the streak or the fail count, nor double the rest.
 *  - BX-C04: "model not supported" marks name the model actually sent upstream (after the channel's modelMap); a success
 *    with that model lifts its mark.
 *  - BX-C11: a 5xx with Retry-After rests at least that long (capped like a 429).
 */
import { pluginCredKey } from "./pool-marks.ts";
import { SHARED_HEALTH_FIELDS, type HealthStore } from "./pool-health.ts";
import { resolveMappedModel } from "./routing.ts";
import type { AccountConfig } from "./types.ts";

const MIN = 60_000;
export const REST = {
  noCreditMs: 30 * MIN,
  rateBaseMs: MIN, rateCapMs: 30 * MIN, retryAfterCapMs: 60 * MIN,
  serverBaseMs: MIN, serverCapMs: 10 * MIN,
  modelUnsupportedMs: 24 * 60 * MIN,
};

interface RestState {
  cooldownUntil: number; restKind?: string; restSource?: "quota"; streak: number; fails: number;
  okCount?: number; ttftMs?: number; lastOkAt?: number; lastError?: string;
  disabled?: { reason: string; at: number; keyFp?: string };
  unsupported: Record<string, number>; unsupportedCred?: string;
}
interface RestSlot { cfg: AccountConfig; st: RestState }
interface Failure { kind: string; status?: number; message: string; retryAfterMs?: number; resetAtMs?: number }

/** LV-R08: the vendor named the moment its quota resets (Zhipu 1308 / 1310 …): rest exactly until then (at most 8 days). */
function resetRestMs(c: { resetAtMs?: number }, now: number): number | undefined {
  return typeof c.resetAtMs === "number" && Number.isFinite(c.resetAtMs) && c.resetAtMs > now ? Math.min(c.resetAtMs - now, 8 * 24 * 60 * MIN) : undefined;
}

/** A usable Retry-After of a failure (ms, clamped to [1 s, REST.retryAfterCapMs]); undefined when none was given. */
function retryMs(c: { retryAfterMs?: number }): number | undefined {
  return typeof c.retryAfterMs === "number" && Number.isFinite(c.retryAfterMs) && c.retryAfterMs > 0
    ? Math.max(1000, Math.min(c.retryAfterMs, REST.retryAfterCapMs)) : undefined;
}

/** The shared-health part of a legacy per-role record (what a version 1 file kept per slot), BX-C09. */
export function pickShared<T extends object>(st: T): Partial<T> {
  const out: Record<string, unknown> = {};
  const src = st as Record<string, unknown>;
  for (const k of SHARED_HEALTH_FIELDS) if (src[k] !== undefined) out[k] = k === "unsupported" ? { ...(src.unsupported as object ?? {}) } : src[k];
  return out as Partial<T>;
}

/**
 * Apply a classified failure to a slot's (shared) state. Returns true if the pool may try another account.
 * `cred` is the shared store and the slot's credential identity; `startedAt` is when the failed request was sent.
 */
export function applyFailure(slot: RestSlot, model: string, c: Failure, cred: { health: HealthStore; ident: string }, keyFp?: string, startedAt?: number): boolean {
  const st = slot.st;
  const now = Date.now();
  st.lastError = `${c.kind}: ${c.message.slice(0, 200)}`;
  switch (c.kind) {
    case "bad_request": return false;       // the request itself is wrong: no rest, no failover
    case "aborted": return false;
    case "config": return true;              // missing key locally: skip without recording state
    case "region_blocked": return true;      // geo/region refusal: rotate without disabling key or sleeping
    case "model_not_found":
      // BX-C04: the health is shared by every channel using this key at this upstream; another channel may map the same
      // alias to a model that exists, so the mark names the upstream model, not the alias.
      st.unsupported[resolveMappedModel(model, slot.cfg.modelMap)] = now + REST.modelUnsupportedMs;
      st.unsupportedCred = pluginCredKey(slot.cfg);
      return true;
    case "auth":
      st.disabled = { reason: `auth ${c.status ?? ""}: ${c.message.slice(0, 160)}`.trim(), at: now, keyFp };
      st.fails++;
      return true;
  }
  const retry = resetRestMs(c, now) ?? retryMs(c);
  const restAt = cred.health.restStartedAt(cred.ident);
  if (startedAt !== undefined && restAt !== undefined && restAt >= startedAt && st.restKind === c.kind && st.cooldownUntil > now) {
    // BX-C02: same event as the rest already recorded (this request was in flight when it began): no extra streak or fail.
    if (retry && now + retry > st.cooldownUntil) st.cooldownUntil = now + retry; // an explicit, longer Retry-After still holds
    return true;
  }
  st.fails++;
  st.streak = st.restKind === c.kind ? st.streak + 1 : 1;
  st.restKind = c.kind;
  st.restSource = undefined;
  let ms: number;
  if (c.kind === "no_credit") ms = REST.noCreditMs;
  else if (c.kind === "rate_limit") ms = retry ?? Math.min(REST.rateCapMs, REST.rateBaseMs * 2 ** (st.streak - 1));
  // BX-C11: a 5xx (503/529 overloaded, maintenance) that says how long to wait is honoured too.
  else ms = Math.max(Math.min(REST.serverCapMs, REST.serverBaseMs * 2 ** (st.streak - 1)), retry ?? 0);
  st.cooldownUntil = now + ms;
  cred.health.markRestStart(cred.ident, now);
  if (slot.cfg.autoDisableAfter && st.streak >= slot.cfg.autoDisableAfter) {
    st.disabled = { reason: `auto_disabled after ${st.streak} consecutive ${c.kind} failures`, at: now, keyFp };
  }
  return true;
}

/** The slot just answered (`model`: the alias or member model it was asked for). */
export function applySuccess(slot: RestSlot, ttftMs?: number, model?: string): void {
  const st = slot.st;
  if (st.disabled) st.disabled = undefined; // it just answered: the credential works (shared with every caller)
  if (model !== undefined) {
    // BX-C04: it just served this upstream model, so a "not supported" mark for it is stale.
    const served = resolveMappedModel(model, slot.cfg.modelMap);
    if (st.unsupported?.[served]) { const u = { ...st.unsupported }; delete u[served]; st.unsupported = u; }
  }
  const clean = !st.cooldownUntil && !st.streak && !st.fails;
  st.okCount = (st.okCount ?? 0) + 1;
  if (ttftMs !== undefined && Number.isFinite(ttftMs) && ttftMs >= 0) st.ttftMs = Math.round(ttftMs);
  st.lastOkAt = Date.now();
  if (clean) return;
  st.cooldownUntil = 0;
  st.streak = 0;
  st.restKind = undefined;
  st.restSource = undefined;
  st.fails = 0;
}

/** LV-C06: why a pinned execution cannot be asked right now, in the user's language, with when it is ready again. */
export function coolingText(until: number, st: { restKind?: string; restSource?: string }, now = Date.now()): string {
  const left = Math.max(1, Math.round((until - now) / 1000));
  const wait = left < 90 ? `${left} 秒` : left < 5_400 ? `${Math.round(left / 60)} 分钟` : left < 172_800 ? `${(left / 3600).toFixed(1).replace(/\.0$/, "")} 小时` : `${Math.round(left / 86_400)} 天`;
  const why = st.restSource === "quota" || st.restKind === "no_credit" ? "额度用完" : st.restKind === "rate_limit" ? "被上游限流" : "上游刚失败过";
  return `所选渠道正在冷却（${why}），约 ${wait}后恢复；可稍后重试，或在会话里改选其他渠道 / 自动路由`;
}
