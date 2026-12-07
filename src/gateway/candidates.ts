/**
 * Gateway /v1/* candidate order (RL1 修复复审 R-1). The gateway calls upstreams itself instead of going through
 * AccountPool.run, so the pool's fail-closed rules must be applied here too: a slot whose 1:1 proxy is configured
 * but unreadable on this machine is skipped as a config failure and never receives a request (pool-guard.ts).
 */
import { keyFingerprint } from "../accounts.ts";
import { pluginCredKey, unsupportedUntil } from "../pool-marks.ts";
import { slotBlockedReason } from "../pool-guard.ts";
import { resolveMappedModel } from "../routing.ts";
import { credentialIdentity } from "../pool-health.ts";
import type { AccountConfig } from "../types.ts";

/**
 * RB1 / BC-03：网关共享号池没有状态文件，401/403 禁用原本会一直持续到 Core 重启。
 * 禁用记录带凭证身份（Key 指纹或插件 `id:handle`），身份变了就解除；即便没变，过了这段时间也再试一次。
 */
export const GATEWAY_DISABLE_TTL_MS = 30 * 60_000;

interface SlotHealth {
  disabled?: { at?: number; keyFp?: string };
  cooldownUntil: number;
  unsupported?: Record<string, number>;
}

/** Credential identity of a gateway slot, recorded with a disable (BC-03): the plugin `id:handle`, else the key fingerprint. */
export function gatewayCredId(cfg: AccountConfig): string | undefined {
  return pluginCredKey(cfg) ?? (cfg.apiKey ? keyFingerprint(cfg.apiKey) : undefined);
}

/**
 * Is a disable still in force for the gateway (BC-03)? Credentials changed: lifted for good. Older than the TTL: the gateway tries
 * the slot again without clearing the shared record (iter-1203 P0-5: roles keep it disabled until a success or a reset proves otherwise).
 */
function disabledNow(st: SlotHealth | undefined, cfg: AccountConfig, now: number): boolean {
  const d = st?.disabled;
  if (!st || !d) return false;
  if (d.keyFp !== undefined && d.keyFp !== gatewayCredId(cfg) && d.keyFp !== legacyFp(cfg)) { st.disabled = undefined; return false; }
  return now - (d.at ?? 0) < GATEWAY_DISABLE_TTL_MS;
}

/** A role pool records a plugin slot's disable with the fingerprint of its handle; the gateway with `id:handle`. Both name the same credential. */
function legacyFp(cfg: AccountConfig): string | undefined {
  const h = (cfg as { pluginAccount?: { handle?: unknown } }).pluginAccount?.handle;
  return typeof h === "string" ? keyFingerprint(h) : undefined;
}

/** Does a provider explicitly declare this bare model id (its list, its default, or a modelMap key incl. `*`)? BC-02 */
export function providerServes(p: { defaultModel?: string; models: string[]; modelMap?: Record<string, string> }, model: string): boolean {
  return p.defaultModel === model
    || p.models.includes(model)
    || (!!p.modelMap && Object.keys(p.modelMap).some((k) => k === model || k === "*"));
}

interface GatewayCandidate {
  cfg: AccountConfig;
  model: string;
}

/**
 * Ready slots first, then cooling ones by soonest recovery; disabled slots and slots marked unsupported for the model are left out.
 * `blocked` lists the usable slots refused before any request, each with the reason to record and report.
 */
export function orderGatewayCandidates<C extends GatewayCandidate>(
  candidates: C[],
  health: (id: string) => SlotHealth | undefined,
  now: number,
): { ordered: C[]; blocked: Array<{ candidate: C; reason: string }> } {
  // Same "model not supported" judgement as AccountPool.unusable (BC-12): a 24 h mark keeps the slot out for that model.
  // BX-C04: marks name the upstream model (after the channel's modelMap), the same as AccountPool.penalize records them.
  const usable = candidates.filter((c) => !disabledNow(health(c.cfg.id), c.cfg, now) && !unsupportedUntil(health(c.cfg.id), resolveMappedModel(c.model, c.cfg.modelMap), now));
  const blocked: Array<{ candidate: C; reason: string }> = [];
  const open: C[] = [];
  for (const c of usable) {
    const reason = slotBlockedReason(c.cfg);
    if (reason) blocked.push({ candidate: c, reason });
    else open.push(c);
  }
  const cooldown = (c: C) => health(c.cfg.id)?.cooldownUntil ?? 0;
  const ready = open.filter((c) => cooldown(c) <= now);
  const resting = open.filter((c) => cooldown(c) > now).sort((a, b) => cooldown(a) - cooldown(b));
  return { ordered: [...ready, ...resting], blocked };
}

/** The 503 when nothing is left to try; when every usable slot was refused, its reason and code say why (RL1 R-1). */
export function noUsableCandidateError(model: string, blocked: Array<{ reason: string }>): Error {
  if (blocked.length) return Object.assign(new Error(blocked[0].reason), { status: 503, code: "proxy_unavailable" });
  return Object.assign(new Error(`All accounts for "${model}" are unavailable or cooling`), { status: 503 });
}

/** How many candidate-set pools the gateway keeps (BX-C03). Pools only carry views of the shared health store, so dropping one loses nothing. */
const GATEWAY_POOL_CACHE_MAX = 64;

/**
 * The gateway's pool for a candidate set (BX-C03). The cache key carries each slot's credential identity (key + upstream),
 * so a channel whose base URL or key changed gets a pool bound to its new credential's health — the entry roles and bots
 * use — instead of the one first built. A hit takes the current channel settings (modelMap, autoDisableAfter, proxy…).
 */
export function cachedGatewayPool<P extends { slots: Array<{ cfg: AccountConfig }> }>(cache: Map<string, P>, candidates: GatewayCandidate[], make: () => P): P {
  const key = candidates.map((c) => `${c.cfg.id}@${credentialIdentity(c.cfg)}`).join("|");
  let pool = cache.get(key);
  if (pool) {
    const fresh = new Map(candidates.map((c) => [c.cfg.id, c.cfg]));
    for (const slot of pool.slots) { const f = fresh.get(slot.cfg.id); if (f) slot.cfg = f; }
    cache.delete(key); // most recently used last
  } else pool = make();
  cache.set(key, pool);
  while (cache.size > GATEWAY_POOL_CACHE_MAX) cache.delete(cache.keys().next().value!);
  return pool;
}
