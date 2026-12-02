/**
 * Gateway /v1/* candidate order (RL1 修复复审 R-1). The gateway calls upstreams itself instead of going through
 * AccountPool.run, so the pool's fail-closed rules must be applied here too: a slot whose 1:1 proxy is configured
 * but unreadable on this machine is skipped as a config failure and never receives a request (pool-guard.ts).
 */
import { keyFingerprint } from "../accounts.ts";
import { pluginCredKey, unsupportedUntil } from "../pool-marks.ts";
import { slotBlockedReason } from "../pool-guard.ts";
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

/** Lift a gateway disable that no longer applies: its credentials changed, or it is older than the TTL (BC-03). */
function liftStaleDisable(st: SlotHealth | undefined, cfg: AccountConfig, now: number): void {
  const d = st?.disabled;
  if (!st || !d) return;
  const changed = d.keyFp !== undefined && d.keyFp !== gatewayCredId(cfg);
  if (changed || now - (d.at ?? 0) >= GATEWAY_DISABLE_TTL_MS) st.disabled = undefined;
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
  for (const c of candidates) liftStaleDisable(health(c.cfg.id), c.cfg, now);
  // Same "model not supported" judgement as AccountPool.unusable (BC-12): a 24 h mark keeps the slot out for that model.
  const usable = candidates.filter((c) => !health(c.cfg.id)?.disabled && !unsupportedUntil(health(c.cfg.id), c.model, now));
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
