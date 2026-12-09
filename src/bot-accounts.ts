import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { PLATFORM_BOT_PRESETS, maskProxyLabel } from "./bots.ts";
import { readSecrets, writeSecrets } from "./security/secret-store.ts";

/**
 * Bot pool: the user's OWN platform accounts (Grok Bot, Antigravity, Muse, Dot, Hark, Hermes, Cue).
 * It is a different thing from the Code pool (AI CLI/API accounts with quota routing):
 * separate file, separate secrets, separate API, and it only accepts platform preset ids.
 * BotArk model: each account signs in through the platform's own login window inside
 * its own persist partition; credentials pasted by hand go to the encrypted secret store;
 * an optional proxy is bound one-account-one-IP and is fail-closed (no direct fallback).
 * This pool is read-only for routing purposes: Crane never rotates or migrates bots between accounts.
 */
export type BotAccountStatus = "pending" | "signed-in" | "expired" | "unknown";
export type BotAccountSource = "login" | "paste" | "botark";

export interface BotAccountQuota {
  label: string;
  remaining?: number;
  limit?: number;
  resetAt?: number;
}

export interface BotAccount {
  id: string;
  platformId: string;
  displayName: string;
  handle?: string;
  partition: string;
  status: BotAccountStatus;
  source: BotAccountSource;
  botIds: string[];
  hasProxy: boolean;
  proxyLabel?: string;
  /** Always true when a proxy is bound: if the proxy fails, the account goes offline instead of using the real IP. */
  proxyFailClosed: boolean;
  /**
   * How this account's shared session reaches the network when it has no bound proxy. Every Bot bound to
   * the account uses this one mode (they share one browsing profile, so per-Bot modes would flip each
   * other's live session). Absent = the global Bot default.
   */
  networkMode?: "system" | "direct";
  quota?: BotAccountQuota;
  externalId?: string;
  createdAt: number;
  updatedAt: number;
  lastCheckedAt?: number;
}

export class BotAccountError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; this.name = "BotAccountError"; }
}

const PLATFORM_IDS = new Set(PLATFORM_BOT_PRESETS.map((p) => p.presetId));
const PASTE_KINDS = new Set(["token", "cookie", "json"]);

export function isBotPlatform(platformId: string): boolean { return PLATFORM_IDS.has(platformId); }

const SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * BotArk partitionForAccount, under Crane's own prefix so Code-pool CLIs never share it.
 * Ids made only of [A-Za-z0-9_-] (every id Crane mints: bacc_<hex>) keep their historic partition.
 * Any other id is encoded injectively as ".<sha256 hex>": "." never occurs in a safe id, so "a.b"
 * and "a_b" can no longer land in the same cookie jar. Mirrored by desktop/tauri/src-tauri/src/bots.rs.
 */
export function partitionForBotAccount(accountId: string): string {
  if (SAFE_ACCOUNT_ID.test(accountId)) return `persist:crane-bot-account-${accountId}`;
  return `persist:crane-bot-account-.${createHash("sha256").update(accountId, "utf8").digest("hex")}`;
}

/** The pre-round-7b sanitised partition ("a.b" -> "a_b"); only reused when no other account claims it. */
export function legacyPartitionForBotAccount(accountId: string): string {
  return `persist:crane-bot-account-${accountId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

/** A Bot's linked platform accounts (never "pending") and the one its page opens with: the picked external account, or the only one. */
export function linkedBotAccounts(bot: { id: string; presetId?: string; externalAccountId?: string }, accounts: BotAccount[]) {
  const linked = accounts.filter((account) => account.platformId === bot.presetId && account.status !== "pending" && account.botIds.includes(bot.id));
  const preferred = bot.externalAccountId
    ? linked.find((account) => (account.externalId ?? account.id) === bot.externalAccountId)
    : linked.length === 1 ? linked[0] : undefined;
  return { linked, preferred };
}

function normalizeProxy(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new BotAccountError("代理地址格式不对，例：socks5://user:pass@1.2.3.4:1080"); }
  if (!/^(https?|socks5h?|socks4):$/.test(u.protocol)) throw new BotAccountError("只支持 http / https / socks4 / socks5 代理");
  if (!u.hostname || !u.port) throw new BotAccountError("代理地址需要主机和端口");
  return `${u.hostname.toLowerCase()}:${u.port}`; // A9: one endpoint = one IP, whatever scheme names it (socks5 / socks5h / http)
}

export class BotAccountStore {
  readonly file: string;
  readonly secretsFile: string;
  readonly proxyFile: string;
  private accounts = new Map<string, BotAccount>();

  constructor(home: string) {
    const root = resolve(home);
    this.file = join(root, "bot-accounts.json");
    this.secretsFile = join(root, "secrets", "bot-account-credentials.json");
    this.proxyFile = join(root, "secrets", "bot-account-proxies.json");
    this.load();
  }

  private load() {
    this.accounts.clear();
    if (!existsSync(this.file)) return;
    let raw: any;
    try { raw = JSON.parse(readFileSync(this.file, "utf8")); } catch { return; }
    const list: any[] = (Array.isArray(raw?.accounts) ? raw.accounts : [])
      .filter((a: any) => a && typeof a.id === "string" && a.id && isBotPlatform(String(a.platformId)));
    // Migration for ids that needed sanitising: keep the old partition (and its sign-in) only while
    // exactly one account maps to it; colliding accounts move to their own encoded partition.
    const claims = new Map<string, number>();
    for (const a of list) {
      const key = SAFE_ACCOUNT_ID.test(a.id) ? partitionForBotAccount(a.id) : legacyPartitionForBotAccount(a.id);
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
    for (const a of list) {
      let partition = partitionForBotAccount(a.id);
      let moved = false;
      if (!SAFE_ACCOUNT_ID.test(a.id)) {
        const legacy = legacyPartitionForBotAccount(a.id);
        if (claims.get(legacy) === 1 && (a.partition === legacy || a.partition === undefined)) partition = legacy;
        else moved = a.partition === legacy || a.partition === undefined;
      } else if ((claims.get(partition) ?? 0) > 1) {
        // Its jar may hold a colliding account's old session: ask for a fresh sign-in check.
        moved = true;
      }
      this.accounts.set(a.id, {
        ...a,
        botIds: Array.isArray(a.botIds) ? a.botIds.filter((x: unknown) => typeof x === "string") : [],
        partition,
        // A moved account starts in an empty partition: it must be signed in again.
        ...(moved && a.status === "signed-in" ? { status: "unknown" } : {}),
        ...(a.source === "botark" && a.status === "signed-in" && !a.lastCheckedAt ? { status: "unknown" } : {}),
        hasProxy: Boolean(a.hasProxy),
        proxyFailClosed: true,
      });
    }
  }

  private save() {
    writeJsonAtomic(this.file, { version: 1, accounts: [...this.accounts.values()] });
  }

  list(): BotAccount[] {
    return [...this.accounts.values()].sort((a, b) => a.platformId.localeCompare(b.platformId) || a.createdAt - b.createdAt);
  }

  get(id: string): BotAccount | undefined { return this.accounts.get(id); }

  summary() {
    const list = this.list().filter((a) => a.status !== "pending");
    return {
      totalAccounts: list.length,
      signedIn: list.filter((a) => a.status === "signed-in").length,
      withProxy: list.filter((a) => a.hasProxy).length,
      platforms: [...new Set(list.map((a) => a.platformId))],
    };
  }

  /** Step 1 of a platform login: reserve an id + isolated partition, nothing is shown in the pool until signed in. */
  beginLogin(input: { platformId: string; accountId?: string; botId?: string; proxyUrl?: string }) {
    const platformId = String(input.platformId ?? "");
    if (!isBotPlatform(platformId)) throw new BotAccountError(`不是 Bot 平台：${platformId || "(空)"}。AI CLI/API 账号请在 Code 模式的算力舱里添加`);
    const preset = PLATFORM_BOT_PRESETS.find((p) => p.presetId === platformId)!;
    if (input.accountId) {
      const account = this.require(input.accountId);
      if (account.platformId !== platformId) throw new BotAccountError("账号与登录平台不匹配", 409);
      return { account, loginUrl: preset.url, partition: account.partition };
    }
    const id = `bacc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = Date.now();
    const rec: BotAccount = {
      id, platformId, displayName: preset.name, partition: partitionForBotAccount(id), status: "pending", source: "login",
      botIds: input.botId ? [input.botId] : [], hasProxy: false, proxyFailClosed: true, createdAt: now, updatedAt: now,
    };
    this.accounts.set(id, rec);
    // A9: a refused proxy (bad URL, or already bound to another account) must not leave this reservation behind.
    if (input.proxyUrl?.trim()) try { this.bindProxy(id, input.proxyUrl); } catch (e) { this.accounts.delete(id); throw e; }
    this.save();
    return { account: rec, loginUrl: preset.url, partition: rec.partition };
  }

  /**
   * What the desktop shell needs to open (or import a session into) this account's sign-in surface.
   * The partition always comes from here, derived from the account id, never from the renderer.
   */
  loginSession(id: string) {
    const rec = this.require(id);
    const preset = PLATFORM_BOT_PRESETS.find((p) => p.presetId === rec.platformId)!;
    return { accountId: rec.id, partition: rec.partition, loginUrl: preset.url, platformName: preset.name, hasProxy: rec.hasProxy, ...(rec.networkMode ? { networkMode: rec.networkMode } : {}) };
  }

  /** The login window reported a live session (or the user pasted credentials). */
  completeLogin(id: string, info: { displayName?: string; handle?: string } = {}) {
    const rec = this.require(id);
    rec.status = "signed-in";
    if (info.displayName?.trim()) rec.displayName = info.displayName.trim().slice(0, 80);
    if (info.handle?.trim()) rec.handle = info.handle.trim().slice(0, 120);
    rec.updatedAt = rec.lastCheckedAt = Date.now();
    this.save();
    return rec;
  }

  /** Cancelled or failed login: drop the half-made account and its secrets (BotArk usePlatformLogin.discard). */
  cancelLogin(id: string) {
    const rec = this.accounts.get(id);
    if (!rec || rec.status !== "pending") return false;
    this.remove(id);
    return true;
  }

  /** Paste token / cookie / JSON (BotArk paste-import). The value lives only in the encrypted secret store. */
  importCredential(id: string, kind: string, value: string) {
    const rec = this.require(id);
    if (!PASTE_KINDS.has(kind)) throw new BotAccountError("只支持 token / cookie / json");
    const v = String(value ?? "").trim();
    if (!v) throw new BotAccountError("凭据为空");
    if (kind === "json") { try { JSON.parse(v); } catch { throw new BotAccountError("JSON 格式不对"); } }
    let sec: Record<string, string> = {};
    try { sec = readSecrets(this.secretsFile); } catch {}
    sec[id] = JSON.stringify({ kind, value: v });
    writeSecrets(this.secretsFile, sec);
    rec.source = rec.source === "botark" ? "botark" : "paste";
    return this.completeLogin(id);
  }

  hasCredential(id: string): boolean {
    try { return Boolean(readSecrets(this.secretsFile)[id]); } catch { return false; }
  }

  /** One account, one IP: the same upstream host:port can never be bound to two accounts. */
  bindProxy(id: string, rawUrl: string) {
    const rec = this.require(id);
    const key = normalizeProxy(rawUrl);
    let sec: Record<string, string> = {};
    try { sec = readSecrets(this.proxyFile); } catch {}
    for (const [other, url] of Object.entries(sec)) {
      if (other === id || !this.accounts.has(other)) continue;
      let otherKey = "";
      try { otherKey = normalizeProxy(url); } catch {}
      if (otherKey === key) throw new BotAccountError("这个代理 IP 已绑定给另一个账号（一号一 IP）", 409);
    }
    sec[id] = rawUrl.trim();
    writeSecrets(this.proxyFile, sec);
    rec.hasProxy = true;
    rec.proxyLabel = maskProxyLabel(rawUrl.trim());
    rec.proxyFailClosed = true;
    rec.updatedAt = Date.now();
    this.save();
    return rec;
  }

  /** Account-level network mode (null = follow the global default). A bound proxy still wins. */
  setNetworkMode(id: string, mode: unknown) {
    const rec = this.require(id);
    if (mode === null || mode === undefined || mode === "default") delete rec.networkMode;
    else if (mode === "system" || mode === "direct") rec.networkMode = mode;
    else throw new BotAccountError("network mode must be system, direct or null");
    rec.updatedAt = Date.now();
    this.save();
    return rec;
  }

  getProxyUrl(id: string): string | null {
    try { return readSecrets(this.proxyFile)[id] ?? null; } catch { return null; }
  }

  /** Read-only health/quota report from the desktop probe. Never changes which account a bot uses. */
  reportStatus(id: string, patch: { status?: BotAccountStatus; quota?: BotAccountQuota | null }) {
    const rec = this.require(id);
    if (patch.status && ["signed-in", "expired", "unknown"].includes(patch.status)) rec.status = patch.status;
    if (patch.quota === null) delete rec.quota;
    else if (patch.quota && typeof patch.quota.label === "string") rec.quota = { ...patch.quota, label: patch.quota.label.slice(0, 60) };
    rec.lastCheckedAt = rec.updatedAt = Date.now();
    this.save();
    return rec;
  }

  attachBot(id: string, botId: string) {
    const rec = this.require(id);
    if (!rec.botIds.includes(botId)) rec.botIds.push(botId);
    rec.updatedAt = Date.now();
    this.save();
    return rec;
  }

  /** BotArk discovery imports metadata. Sign-in is verified in Crane's own partition. */
  importDiscovered(found: Array<{ id: string; platformId: string; presetId?: string; displayName: string; handle?: string; status?: string; partitionExists?: boolean }>, botIdsByExternal: Map<string, string[]> = new Map()) {
    let added = 0;
    let updated = 0;
    let skipped = 0;
    for (const f of found) {
      const platformId = isBotPlatform(f.presetId ?? "") ? f.presetId! : f.platformId;
      if (!isBotPlatform(platformId)) {
        skipped++;
        continue;
      }
      const botIds = botIdsByExternal.get(f.id) ?? [];
      const existing = [...this.accounts.values()].find((a) => a.source === "botark" && a.externalId === f.id && a.platformId === platformId);
      if (existing) {
        const addedIds = botIds.filter((id) => !existing.botIds.includes(id));
        if (!addedIds.length) {
          skipped++;
          continue;
        }
        existing.botIds = [...new Set([...existing.botIds, ...addedIds])];
        existing.updatedAt = Date.now();
        updated++;
        continue;
      }
      const id = `bacc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const now = Date.now();
      this.accounts.set(id, {
        id, platformId, displayName: f.displayName || platformId, ...(f.handle ? { handle: f.handle } : {}),
        partition: partitionForBotAccount(id), status: "unknown", source: "botark", externalId: f.id,
        botIds: [...new Set(botIds)], hasProxy: false, proxyFailClosed: true, createdAt: now, updatedAt: now,
      });
      added++;
    }
    if (added || updated) this.save();
    return { added, updated, skipped };
  }

  remove(id: string) {
    if (!this.accounts.delete(id)) return false;
    for (const file of [this.secretsFile, this.proxyFile]) {
      try {
        const sec = readSecrets(file);
        if (id in sec) { delete sec[id]; writeSecrets(file, sec); }
      } catch {}
    }
    this.save();
    return true;
  }

  private require(id: string): BotAccount {
    const rec = this.accounts.get(id);
    if (!rec) throw new BotAccountError("没有这个 Bot 账号", 404);
    return rec;
  }
}

/**
 * Fail-closed proxy decision for a Bot view / login window. A configured proxy that cannot be acquired means:
 * do not load the page at all, never fall back to the real IP. The Tauri shell is stricter still: it refuses every
 * proxied Bot page (desktop/tauri/src-tauri/src/bots.rs) because the system WebView cannot answer proxy auth.
 */
export function decideMountProxy(input: { proxyConfigured: boolean; acquired?: { proxyServerUri?: string } | null; error?: unknown }):
  { action: "direct" } | { action: "proxy"; proxyServerUri: string } | { action: "block"; reason: string } {
  if (!input.proxyConfigured) return { action: "direct" };
  if (input.acquired?.proxyServerUri && !input.error) return { action: "proxy", proxyServerUri: input.acquired.proxyServerUri };
  return { action: "block", reason: "代理不可用，已断开（不会用本机真实 IP 连接）" };
}
