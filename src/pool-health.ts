/**
 * iter-1203 P0-5：凭据健康状态全局共享（参考 Magpie rest_store 与 LiteLLM 按 deployment 记冷却）。
 *
 * 以前休息/禁用/「模型不支持」按「角色 × 槽位」记在 `state/pool-<role>.json`，网关又在内存里按候选集合另记一份：
 * 同一把 Key 在角色 A 被 429 或 401 后，角色 B、网关、Bot 仍会立刻撞上去，还会重复罚它。
 * 现在这些状态按**凭据身份**记一份，存在 `state/pool-health.json`，所有调用方共用：
 *   - API Key：`key:<Key 的 sha256 前 12 位>@<上游地址指纹>`（Key 指纹与 `keyFingerprint` 相同；Key 换了身份就变，旧的禁用自然不再适用，BC-03。
 *     同一串 Key 配在两个不同的上游地址上是两份凭据，互不连坐）
 *   - 插件 OAuth 账号：`plugin:<插件 id>:<handle>`（重新登录得到新 handle，旧标记不再适用，RL1 S-1/S-2）
 *   - 原生 ChatGPT 登录：`chatgpt:<profile id>`
 *   - 无 Key 的本地渠道等：`slot:<渠道>:<槽位 id>`（不会因为都是空 Key 被并到一起）
 * 角色私有的统计（成功次数、首字延迟、最近成功时间）仍记在各角色自己的文件里，驱动 usage/fast/drain 路由。
 *
 * 迁移：角色文件旧格式（version 1）里的休息状态在该角色的池第一次加载时并进共享存储：同一凭据取最晚的
 * cooldownUntil、disabled 取并集、模型标记取最晚到期；之后角色文件写 version 2，其中的共享字段只是展示用快照，加载时不再读回。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { redactLogText } from "./security/redact.ts";
import type { AccountConfig } from "./types.ts";

/** The rest a credential is under, shared by every role, the gateway and bots. */
interface CredHealth {
  cooldownUntil: number;
  restKind?: any;
  restSource?: "quota";
  streak: number;
  fails: number;
  disabled?: { reason: string; at: number; keyFp?: string };
  unsupported: Record<string, number>;
  unsupportedCred?: string;
  lastError?: string;
}

/** Field names of the shared part of a slot's state (the rest of SlotState stays per role). */
export const SHARED_HEALTH_FIELDS = ["cooldownUntil", "restKind", "restSource", "streak", "fails", "disabled", "unsupported", "unsupportedCred", "lastError"] as const;

const freshHealth = (): CredHealth => ({ cooldownUntil: 0, streak: 0, fails: 0, unsupported: {} });

const fp12 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/**
 * Credential identity of a pool slot. `key` is the resolved API key when the caller has it (never stored, only hashed).
 * The identity is what health is shared by: two slots with the same key in two roles (or the gateway) are one credential.
 */
export function credentialIdentity(cfg: AccountConfig, key?: string): string {
  const c = cfg as any;
  const plugin = c.pluginAccount as { id?: unknown; handle?: unknown } | undefined;
  if (typeof plugin?.id === "string" && typeof plugin.handle === "string") return `plugin:${plugin.id}:${plugin.handle}`;
  if (typeof c.chatgptProfile === "string" && c.chatgptProfile) return `chatgpt:${c.chatgptProfile}`;
  const k = key ?? (typeof cfg.apiKey === "string" && cfg.apiKey ? cfg.apiKey : cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined);
  if (k && k !== "not-needed") return `key:${fp12(k)}@${fp12(upstreamOf(cfg)).slice(0, 8)}`;
  return `slot:${c.poolProvider ?? cfg.provider ?? "?"}:${cfg.id}`;
}

/** Identity of a pool key from its stored fingerprint (`VaultKey.fp`, same hash as the key part) and its channel's address. */
function vaultKeyIdentity(fp: string, baseUrl: string): string {
  return `key:${fp}@${fp12(upstreamOf({ baseUrl } as AccountConfig)).slice(0, 8)}`;
}

interface PoolKeysView { id: string; baseUrl: string; keys: Array<{ id: string; fp: string }> }

/**
 * BX-C10: health is shared by key value, so a key deleted and added again (the usual "reset" after fixing the account
 * upstream) would be born disabled. A key the user adds again is a fresh credential they vouch for: its auth disable is
 * lifted. A key no channel holds any more leaves the store (its entry would otherwise never expire).
 */
export function liftChangedPoolKeys(health: HealthStore, before: PoolKeysView[], after: PoolKeysView[]): number {
  const ids = (list: PoolKeysView[]) => {
    const m = new Map<string, string>();
    for (const p of list) for (const k of p.keys ?? []) if (k?.fp) m.set(`${p.id}/${k.id}`, vaultKeyIdentity(k.fp, p.baseUrl));
    return m;
  };
  const was = ids(before), now = ids(after);
  const live = new Set(now.values());
  let n = 0;
  for (const [slot, ident] of was) if (!now.has(slot) && !live.has(ident) && health.peek(ident)) { health.clear(ident); n++; }
  for (const [slot, ident] of now) if (!was.has(slot)) {
    const e = health.peek(ident);
    if (e?.disabled) { e.disabled = undefined; n++; }
  }
  if (n) health.save();
  return n;
}

/** The upstream a key is valid at, normalised (a key means nothing without it). */
function upstreamOf(cfg: AccountConfig): string {
  const raw = String((cfg as any).baseUrl ?? (cfg as any).preset ?? cfg.provider ?? "").trim().replace(/\/+$/, "");
  try { const u = new URL(raw); return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`; } catch { return raw.toLowerCase(); }
}

function interesting(h: CredHealth, now: number): boolean {
  return h.cooldownUntil > now || !!h.disabled || h.streak > 0 || h.fails > 0 || Object.values(h.unsupported ?? {}).some((t) => t > now);
}

/** One store of credential health. In-memory when `file` is unset (a pool without a state file keeps its own). */
export class HealthStore {
  readonly file?: string;
  private entries = new Map<string, CredHealth>();

  constructor(file?: string) {
    this.file = file;
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      for (const [id, h] of Object.entries((raw?.credentials ?? {}) as Record<string, Partial<CredHealth>>)) {
        if (!h || typeof h !== "object") continue;
        const e = { ...freshHealth(), ...h, unsupported: { ...(h.unsupported ?? {}) } } as CredHealth;
        if (typeof e.lastError === "string") e.lastError = redactLogText(e.lastError);
        if (typeof e.disabled?.reason === "string") e.disabled.reason = redactLogText(e.disabled.reason);
        this.entries.set(id, e);
      }
    } catch { /* unreadable: start clean, the next save rewrites it */ }
  }

  private static shared = new Map<string, HealthStore>();

  /** The process-wide store for a Crane home's state dir (roles, gateway and bots of that home share it). */
  static forStateDir(stateDir: string): HealthStore {
    return HealthStore.at(join(stateDir, "pool-health.json"));
  }

  static at(file: string): HealthStore {
    let s = HealthStore.shared.get(file);
    if (!s) { s = new HealthStore(file); HealthStore.shared.set(file, s); }
    return s;
  }

  /** The live entry of a credential (created ready). Mutations are seen by every slot that shares it. */
  entry(id: string): CredHealth {
    let e = this.entries.get(id);
    if (!e) { e = freshHealth(); this.entries.set(id, e); }
    return e;
  }

  peek(id: string): CredHealth | undefined { return this.entries.get(id); }

  /**
   * BX-C02: when the current rest of a credential began (in memory only; no request outlives the process). Failures of
   * requests that started before this moment belong to the same rate-limit / outage event and must not double the rest.
   */
  private restAt = new Map<string, number>();
  restStartedAt(id: string): number | undefined { return this.restAt.get(id); }
  markRestStart(id: string, at: number): void { this.restAt.set(id, at); }

  /** Back to ready, in place (slots hold the same object). */
  clear(id: string): void {
    const e = this.entries.get(id);
    this.restAt.delete(id);
    if (!e) return;
    for (const k of SHARED_HEALTH_FIELDS) delete (e as any)[k];
    Object.assign(e, freshHealth());
  }

  /** Merge a legacy per-role record into a credential: latest rest wins, disables union, model marks keep the latest end. */
  merge(id: string, old: Partial<CredHealth>): void {
    const e = this.entry(id);
    if ((old.cooldownUntil ?? 0) > e.cooldownUntil) {
      e.cooldownUntil = old.cooldownUntil!;
      e.restKind = old.restKind; e.restSource = old.restSource;
      if (old.lastError) e.lastError = redactLogText(old.lastError);
    }
    e.streak = Math.max(e.streak, old.streak ?? 0);
    e.fails = Math.max(e.fails, old.fails ?? 0);
    if (!e.disabled && old.disabled) e.disabled = { ...old.disabled, reason: redactLogText(String(old.disabled.reason ?? "")) };
    for (const [m, t] of Object.entries(old.unsupported ?? {})) if (typeof t === "number" && t > (e.unsupported[m] ?? 0)) e.unsupported[m] = t;
    if (old.unsupportedCred && !e.unsupportedCred) e.unsupportedCred = old.unsupportedCred;
    if (!e.lastError && old.lastError) e.lastError = redactLogText(old.lastError);
  }

  save(now = Date.now()): void {
    if (!this.file) return;
    const credentials: Record<string, CredHealth> = {};
    for (const [id, e] of this.entries) if (interesting(e, now)) credentials[id] = e;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeJsonAtomic(this.file, { version: 1, note: "credential health shared by roles, gateway and bots (no keys)", updated: new Date(now).toISOString(), credentials });
    } catch { /* state is best effort; the turn goes on */ }
  }
}
