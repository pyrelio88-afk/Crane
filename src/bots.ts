import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { assertStoreWritable, loadJsonStore, type CorruptStore } from "./store-guard.ts";
import { applyFiling } from "./filing.ts";
import { validBotName, validateBotBudget } from "./bot-fields.ts";
import {
  validateBotComputeHost,
  validateBotRuntimeBinding,
  type BotComputeHost,
  type BotRuntimeBinding,
} from "./bot-compute.ts";
import { readSecrets, writeSecrets } from "./security/secret-store.ts";
import { registerSecret } from "./security/redact.ts";
import type { RoleConfig } from "./types.ts";

export type BotKind = "platform" | "persona" | "api";
export type BotTransport = "webview" | "native";
export type BotAvatarExpression = "calm" | "curious" | "cheery" | "sleepy" | "surprised" | "wink";
export type BotAvatarAccessory = "cap" | "glasses" | "bow" | "feather" | "crane-wing" | "crane-wings" | "crane-wing-left" | "crown" | "crest" | "tail";

export function isBotAvatarExpression(value: unknown): value is BotAvatarExpression {
  return value === "calm" || value === "curious" || value === "cheery" || value === "sleepy" || value === "surprised" || value === "wink";
}

export function isBotAvatarAccessory(value: unknown): value is BotAvatarAccessory {
  return value === "cap" || value === "glasses" || value === "bow" || value === "feather" || value === "crane-wing" || value === "crane-wings"
    || value === "crane-wing-left" || value === "crown" || value === "crest" || value === "tail";
}

export function isBotAvatarAccessoryList(value: unknown): value is BotAvatarAccessory[] {
  return Array.isArray(value) && value.length <= 10 && [...value].every(isBotAvatarAccessory)
    && new Set(value).size === value.length
    && !(value.includes("crane-wings") && (value.includes("crane-wing") || value.includes("crane-wing-left")));
}

export function isBotArchiveTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type BotAvatarOptions = {
  avatarExpression?: BotAvatarExpression | null;
  avatarAccessory?: BotAvatarAccessory | null;
  avatarAccessories?: BotAvatarAccessory[] | null;
};

function validateBotAvatarOptions({ avatarExpression, avatarAccessory, avatarAccessories }: BotAvatarOptions) {
  if (avatarExpression != null && !isBotAvatarExpression(avatarExpression)) {
    throw Object.assign(new Error("invalid Bot avatar expression"), { status: 400 });
  }
  if (avatarAccessory != null && !isBotAvatarAccessory(avatarAccessory)) {
    throw Object.assign(new Error("invalid Bot avatar accessory"), { status: 400 });
  }
  if (avatarAccessories != null && !isBotAvatarAccessoryList(avatarAccessories)) {
    throw Object.assign(new Error("invalid Bot avatar accessories"), { status: 400 });
  }
}

function applyAvatarAccessories(bot: Pick<BotRecord, "avatarAccessory" | "avatarAccessories">, options: BotAvatarOptions) {
  if (options.avatarAccessories === undefined && options.avatarAccessory === undefined) return;
  const accessories = options.avatarAccessories;
  const first = accessories === undefined ? options.avatarAccessory : accessories?.[0];
  if (accessories?.length) bot.avatarAccessories = [...accessories];
  else delete bot.avatarAccessories;
  if (first) bot.avatarAccessory = first;
  else delete bot.avatarAccessory;
}

/**
 * How a web Bot without its own proxy reaches the network. A deliberate, visible choice:
 * - "system": follow the OS proxy settings (e.g. Clash in system-proxy mode). Default.
 * - "direct": never use any proxy.
 * A Bot (or its pool account) with a dedicated proxy always uses that proxy and stays fail-closed.
 */
export type BotNetworkMode = "system" | "direct";
export type BotEffectiveNetwork = BotNetworkMode | "proxy";
export const DEFAULT_BOT_NETWORK_MODE: BotNetworkMode = "system";
export function isBotNetworkMode(value: unknown): value is BotNetworkMode {
  return value === "system" || value === "direct";
}
/** Page permissions a user can grant per Bot and per origin. Everything else stays denied. */
export type BotWebPermission = "microphone" | "camera" | "notifications";
export const BOT_WEB_PERMISSIONS: readonly BotWebPermission[] = ["microphone", "camera", "notifications"];
export interface BotWebPermissionGrant {
  origin: string;
  permission: BotWebPermission;
  grantedAt: number;
}
/** Canonical http(s) origin, or null. */
export function webPermissionOrigin(raw: unknown): string | null {
  try {
    const url = new URL(String(raw ?? ""));
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url.origin;
  } catch { return null; }
}
function sanitizeGrants(raw: unknown): BotWebPermissionGrant[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: BotWebPermissionGrant[] = [];
  for (const entry of raw) {
    const origin = webPermissionOrigin(entry?.origin);
    const permission = entry?.permission;
    if (!origin || !BOT_WEB_PERMISSIONS.includes(permission)) continue;
    const key = `${origin} ${permission}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ origin, permission, grantedAt: Number.isFinite(entry?.grantedAt) ? Number(entry.grantedAt) : 0 });
  }
  return out.length ? out.slice(0, 64) : undefined;
}

export interface PlatformBotPreset {
  presetId: string;
  name: string;
  url: string;
  transport: BotTransport;
  description: string;
  accentColor: string;
}

export const PLATFORM_BOT_PRESETS: PlatformBotPreset[] = [
  { presetId: "grok", name: "Grok Bot", url: "https://grok.com", transport: "webview", description: "xAI Grok Web 工作台", accentColor: "#111827" },
  { presetId: "dot", name: "ChatGPT Dot", url: "https://chatgpt.com", transport: "webview", description: "ChatGPT 隔离多号沙箱", accentColor: "#10a37f" },
  { presetId: "antigravity-web", name: "Antigravity", url: "https://antigravity.google.com", transport: "webview", description: "Google Antigravity 网页账号", accentColor: "#d9381e" },
  { presetId: "muse", name: "Meta Muse", url: "https://muse.ai", transport: "webview", description: "Muse 多账号独立容器", accentColor: "#7c3aed" },
  { presetId: "hark", name: "Hark", url: "https://app.hark.com", transport: "webview", description: "Hark AI 工作区对话面板", accentColor: "#2563eb" },
  { presetId: "cue", name: "Cue", url: "https://cue.im", transport: "webview", description: "Cue 快速问答容器", accentColor: "#0d9488" },
  { presetId: "hermes", name: "Hermes", url: "http://127.0.0.1:8642", transport: "native", description: "Hermes Agent（自动探测 ~/.hermes 与本地网关）", accentColor: "#d97706" },
];

const LEGACY_DEFAULT_URLS: Record<string, Set<string>> = {
  hark: new Set(["https://hark.ai"]),
  cue: new Set(["https://cue.chat"]),
  hermes: new Set(["http://127.0.0.1:8787"]),
};

export interface BotRecord {
  id: string;
  kind: BotKind;
  presetId?: string;
  name: string;
  description?: string;
  transport: BotTransport;
  /** Mapped legacy RoleConfig id when kind === "persona" or native Hermes/API role. */
  roleId?: string;
  /** Optional Crane portrait, BotArk spec ("botark:squircle:yellow"), mineral seal, or data URI. */
  avatar?: string;
  /** Bot face shape id, including legacy aliases. */
  avatarShape?: string;
  /** BotArk dynamic character color (one of 11 colors). */
  avatarColor?: string;
  avatarExpression?: BotAvatarExpression;
  avatarAccessory?: BotAvatarAccessory;
  avatarAccessories?: BotAvatarAccessory[];
  /** Optional account handle / email label (e.g. migrated from BotArk). */
  accountHandle?: string;
  /** Whether to inject a Persona/Role Card when chatting natively (default true if roleId/personaRoleId set). */
  injectPersona?: boolean;
  /** Optional Role Card ID to inject into Bot conversations. */
  personaRoleId?: string;
  /** Source marker when migrated from an external workspace (e.g. "botark"). */
  migratedFrom?: string;
  externalId?: string;
  externalAccountId?: string;
  botArkNotes?: string;
  group?: string;
  order?: number;
  lastActivity?: string;
  lastActivityAt?: number;
  url?: string;
  partition: string;
  pinned?: boolean;
  /** R2a (ADR-0007): the project this Bot's main conversation is filed under; absent = 「最近」. Only the id is stored. */
  projectId?: string;
  archivedAt?: number;
  hasProxy?: boolean;
  proxyLabel?: string;
  /** Network for a web Bot without a dedicated proxy. Absent = follow the global default. */
  networkMode?: BotNetworkMode;
  /** Per-origin microphone / camera / notification grants the user chose "always allow" for. */
  webPermissions?: BotWebPermissionGrant[];
  mcpOverrides?: Record<string, { enabled: boolean }>;
  vaultMountIds?: string[];
  computeHost?: BotComputeHost;
  runtimeBinding?: BotRuntimeBinding;
  hasBotApiKey?: boolean;
  /** RB2 BL-03 (optional): the Bot's own spend limits, checked before each bot-api request (same shape as a role budget). */
  budget?: RoleConfig["budget"];
  hermesDetected?: { configDir: string; apiBase?: string } | null;
  /** Optional derived sub-sessions (e.g. via `@bot` in Code), populated from `bot-sessions/sessions.json`. */
  derivedSessions?: BotSessionRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface BotSessionRecord {
  id: string;
  botId: string;
  title: string;
  scope: string;
  derivedFromThreadId?: string;
  derivedFromThreadTitle?: string;
  lastActivity?: string;
  lastActivityAt?: number;
  /** R2a (ADR-0007): optional project the conversation is filed under (id only); absent = 「最近」. */
  projectId?: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

export function detectLocalHermes(userHome: string = homedir()): { configDir: string; apiBase?: string } | null {
  const dir = join(userHome, ".hermes");
  if (!existsSync(dir)) return null;
  let apiBase: string | undefined;
  for (const cand of ["config.json", "settings.json"]) {
    const p = join(dir, cand);
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8"));
      if (typeof raw?.apiBase === "string") apiBase = raw.apiBase;
      else if (typeof raw?.gatewayUrl === "string") apiBase = raw.gatewayUrl;
    } catch {}
  }
  return { configDir: dir, ...(apiBase ? { apiBase } : {}) };
}

type StoredBotRecord = BotRecord & { botArkSourceDirectory?: string };

export class BotRegistry {
  home: string;
  userHome: string;
  file: string;
  sessionsDir: string;
  sessionsIndexFile: string;
  proxySecretsFile: string;
  private bots = new Map<string, StoredBotRecord>();
  private corrupt?: CorruptStore;
  private derivedSessions = new Map<string, BotSessionRecord[]>();
  private defaultNetworkMode: BotNetworkMode = DEFAULT_BOT_NETWORK_MODE;
  onRemoved: ((id: string) => void)[] = []; // called after a Bot is deleted: the Hermes connection drops its turn, connection and key

  constructor(home: string, opts: { userHome?: string } = {}) {
    this.home = resolve(home);
    this.userHome = resolve(opts.userHome ?? homedir());
    this.file = join(this.home, "bots.json");
    this.sessionsDir = join(this.home, "bot-sessions");
    this.sessionsIndexFile = join(this.sessionsDir, "sessions.json");
    this.proxySecretsFile = join(this.home, "secrets", "bot-proxies.json");
    this.load();
  }

  private load() {
    this.bots.clear();
    this.derivedSessions.clear();
    if (!existsSync(this.file)) {
      this.loadDerivedSessions();
      return;
    }
    let migrated = false;
    const loaded = loadJsonStore(this.file); // BC-10: unreadable → backed up, saves refused (not "0 Bots" overwritten)
    if (loaded.state !== "ok") {
      if (loaded.state === "corrupt") this.corrupt = loaded.corrupt;
      this.loadDerivedSessions();
      return;
    }
    try {
      const raw = loaded.value as any;
      const list: any[] = Array.isArray(raw?.bots) ? raw.bots : Array.isArray(raw) ? raw : [];
      // Files written before round 7b have no network block: Bots without a proxy follow the system proxy.
      if (isBotNetworkMode(raw?.network?.defaultMode)) this.defaultNetworkMode = raw.network.defaultMode;
      for (const b of list) {
        if (!b || typeof b.id !== "string" || typeof b.name !== "string") continue;
        let url = b.url;
        if (typeof b.presetId === "string" && typeof url === "string") {
          const norm = url.trim().replace(/\/+$/, "");
          const legacySet = LEGACY_DEFAULT_URLS[b.presetId];
          const nextPreset = PLATFORM_BOT_PRESETS.find((p) => p.presetId === b.presetId);
          if (legacySet?.has(norm) && nextPreset?.url) {
            url = nextPreset.url;
            migrated = true;
          }
        }
        const { networkMode: storedMode, webPermissions: storedGrants, avatarExpression, avatarAccessory, avatarAccessories, archivedAt, ...rest } = b;
        const grants = sanitizeGrants(storedGrants);
        const bot: StoredBotRecord = {
          ...rest,
          ...(isBotNetworkMode(storedMode) ? { networkMode: storedMode } : {}),
          ...(grants ? { webPermissions: grants } : {}),
          ...(isBotAvatarExpression(avatarExpression) ? { avatarExpression } : {}),
          ...(isBotArchiveTime(archivedAt) ? { archivedAt } : {}),
          url,
          // A Bot's own web partition is always derived from its id: a hand-edited or imported
          // value must never let two Bots share cookies/storage.
          partition: `persist:crane-bot-${b.id}`,
        };
        applyAvatarAccessories(bot, {
          ...(isBotAvatarAccessory(avatarAccessory) ? { avatarAccessory } : {}),
          ...(isBotAvatarAccessoryList(avatarAccessories) ? { avatarAccessories } : {}),
        });
        this.bots.set(b.id, bot);
      }
      if (migrated) this.save();
    } catch {}
    this.loadDerivedSessions();
  }

  private loadDerivedSessions() {
    this.derivedSessions.clear();
    if (!existsSync(this.sessionsIndexFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.sessionsIndexFile, "utf8"));
      const map = raw?.sessions && typeof raw.sessions === "object" ? raw.sessions : raw;
      if (!map || typeof map !== "object") return;
      for (const [botId, items] of Object.entries(map)) {
        if (!Array.isArray(items)) continue;
        const valid: BotSessionRecord[] = [];
        for (const item of items) {
          if (!item || typeof item.id !== "string" || typeof item.scope !== "string" || typeof item.title !== "string") continue;
          valid.push({
            id: item.id,
            botId: typeof item.botId === "string" ? item.botId : botId,
            title: item.title,
            scope: item.scope,
            ...(typeof item.derivedFromThreadId === "string" ? { derivedFromThreadId: item.derivedFromThreadId } : {}),
            ...(typeof item.derivedFromThreadTitle === "string" ? { derivedFromThreadTitle: item.derivedFromThreadTitle } : {}),
            ...(typeof item.lastActivity === "string" ? { lastActivity: item.lastActivity } : {}),
            ...(typeof item.lastActivityAt === "number" ? { lastActivityAt: item.lastActivityAt } : {}),
            ...(typeof item.projectId === "string" && item.projectId ? { projectId: item.projectId } : {}),
            ...(item.pinned === true ? { pinned: true } : {}),
            createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
            updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
          });
        }
        if (valid.length) this.derivedSessions.set(botId, valid);
      }
    } catch {}
  }

  private saveDerivedSessions() {
    mkdirSync(this.sessionsDir, { recursive: true });
    const sessions: Record<string, BotSessionRecord[]> = {};
    for (const [botId, list] of this.derivedSessions.entries()) {
      if (list.length) sessions[botId] = list;
    }
    writeJsonAtomic(this.sessionsIndexFile, { version: 1, sessions });
  }

  private save() {
    assertStoreWritable(this.corrupt);
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, { version: 1, network: { defaultMode: this.defaultNetworkMode }, bots: [...this.bots.values()] });
  }

  getDefaultNetworkMode(): BotNetworkMode { return this.defaultNetworkMode; }

  setDefaultNetworkMode(mode: unknown): BotNetworkMode {
    if (!isBotNetworkMode(mode)) throw Object.assign(new Error("network mode must be system or direct"), { status: 400 });
    if (this.defaultNetworkMode !== mode) {
      assertStoreWritable(this.corrupt); // RB1 S-1
      this.defaultNetworkMode = mode;
      this.save();
    }
    return mode;
  }

  /** What this Bot's own web session actually uses (a pool account's proxy is resolved by the caller). */
  effectiveNetwork(bot: Pick<BotRecord, "hasProxy" | "networkMode">): BotEffectiveNetwork {
    if (bot.hasProxy) return "proxy";
    return bot.networkMode ?? this.defaultNetworkMode;
  }

  listWebPermissions(id: string): BotWebPermissionGrant[] {
    return structuredClone(this.bots.get(id)?.webPermissions ?? []);
  }

  hasWebPermission(id: string, origin: string, permission: BotWebPermission): boolean {
    const canonical = webPermissionOrigin(origin);
    return Boolean(canonical && this.bots.get(id)?.webPermissions?.some((g) => g.origin === canonical && g.permission === permission));
  }

  /** "Always allow for this Bot": only ever called after the user chose it in the permission prompt. */
  grantWebPermission(id: string, origin: unknown, permission: unknown): BotWebPermissionGrant[] {
    const cur = this.bots.get(id);
    if (!cur) throw Object.assign(new Error(`No such bot: ${id}`), { status: 404 });
    const canonical = webPermissionOrigin(origin);
    if (!canonical) throw Object.assign(new Error("invalid origin"), { status: 400 });
    if (!BOT_WEB_PERMISSIONS.includes(permission as BotWebPermission)) throw Object.assign(new Error("unsupported permission"), { status: 400 });
    const grants = cur.webPermissions ?? [];
    if (!grants.some((g) => g.origin === canonical && g.permission === permission)) {
      assertStoreWritable(this.corrupt); // RB1 S-1
      cur.webPermissions = [...grants, { origin: canonical, permission: permission as BotWebPermission, grantedAt: Date.now() }].slice(-64);
      cur.updatedAt = Date.now();
      this.save();
    }
    return this.listWebPermissions(id);
  }

  /** Revoke one grant, every grant of an origin, or (no origin) all of this Bot's grants. */
  revokeWebPermission(id: string, origin?: unknown, permission?: unknown): BotWebPermissionGrant[] {
    const cur = this.bots.get(id);
    if (!cur) throw Object.assign(new Error(`No such bot: ${id}`), { status: 404 });
    const canonical = origin === undefined || origin === null || origin === "" ? null : webPermissionOrigin(origin);
    if (origin && !canonical) throw Object.assign(new Error("invalid origin"), { status: 400 });
    const before = cur.webPermissions ?? [];
    const after = before.filter((g) => canonical !== null && (g.origin !== canonical || (permission !== undefined && permission !== null && g.permission !== permission)));
    if (after.length !== before.length) {
      assertStoreWritable(this.corrupt); // RB1 S-1
      if (after.length) cur.webPermissions = after;
      else delete cur.webPermissions;
      cur.updatedAt = Date.now();
      this.save();
    }
    return this.listWebPermissions(id);
  }

  /**
   * Merge all Crane Roles (`roles.d/*.json`) 1:1 as first-class Persona Bots
   * so there is zero separate "角色" UI entity anywhere.
   */
  syncFromRoles(roles: RoleConfig[]): BotRecord[] {
    let changed = false;
    for (const r of roles) {
      const existing = [...this.bots.values()].find((b) => b.roleId === r.id);
      if (!existing) {
        assertStoreWritable(this.corrupt); // RB1 S-1
        const now = Date.now();
        this.bots.set(r.id, {
          id: r.id,
          kind: "persona",
          name: r.name || r.id,
          description: r.description || r.persona.slice(0, 120),
          transport: "native",
          roleId: r.id,
          avatar: r.avatar,
          partition: `persist:crane-bot-${r.id}`,
          pinned: Boolean(r.favorite || r.lead),
          createdAt: now,
          updatedAt: now,
        });
        changed = true;
      } else if (existing.name !== (r.name || r.id) || existing.avatar !== r.avatar) {
        assertStoreWritable(this.corrupt); // RB1 S-1
        existing.name = r.name || r.id;
        existing.avatar = r.avatar ?? existing.avatar;
        existing.description = r.description || existing.description;
        changed = true;
      }
    }
    if (changed) this.save();
    return this.list();
  }

  list(): BotRecord[] {
    const hermesInfo = detectLocalHermes(this.userHome);
    return [...this.bots.values()]
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
        || (a.order ?? Infinity) - (b.order ?? Infinity)
        || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.name.localeCompare(b.name))
      .map((bot) => this.publicBot(bot, hermesInfo));
  }

  get(id: string): BotRecord | undefined {
    const bot = this.bots.get(id);
    if (bot) return this.publicBot(bot, bot.presetId === "hermes" ? detectLocalHermes(this.userHome) : null);
    return undefined;
  }

  private publicBot(bot: StoredBotRecord, hermesInfo: ReturnType<typeof detectLocalHermes>): BotRecord {
    const { botArkSourceDirectory: _sourceDirectory, ...copy } = structuredClone(bot);
    if (copy.presetId === "hermes") copy.hermesDetected = hermesInfo;
    const derived = this.listSessions(bot.id);
    if (derived.length) copy.derivedSessions = derived;
    return copy;
  }

  listSessions(botId: string): BotSessionRecord[] {
    return [...(this.derivedSessions.get(botId) ?? [])]
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .map((s) => ({ ...s }));
  }

  getSession(botId: string, sessionId: string): BotSessionRecord | undefined {
    const found = this.derivedSessions.get(botId)?.find((s) => s.id === sessionId);
    return found ? { ...found } : undefined;
  }

  createSession(
    botId: string,
    input: { title?: string; derivedFromThreadId?: string; derivedFromThreadTitle?: string } = {},
  ): BotSessionRecord {
    if (!this.bots.has(botId)) throw Object.assign(new Error(`No such bot: ${botId}`), { status: 404 });
    const id = `sub-${randomUUID().slice(0, 8)}`;
    const scope = `session:${id}`;
    const now = Date.now();
    const rawTitle = typeof input.title === "string" ? input.title.trim().slice(0, 120) : "";
    const rec: BotSessionRecord = {
      id,
      botId,
      title: rawTitle || "派生会话",
      scope,
      ...(typeof input.derivedFromThreadId === "string" && input.derivedFromThreadId.trim()
        ? { derivedFromThreadId: input.derivedFromThreadId.trim() }
        : {}),
      ...(typeof input.derivedFromThreadTitle === "string" && input.derivedFromThreadTitle.trim()
        ? { derivedFromThreadTitle: input.derivedFromThreadTitle.trim().slice(0, 120) }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    const prev = this.derivedSessions.get(botId) ?? [];
    this.derivedSessions.set(botId, [rec, ...prev]);
    this.saveDerivedSessions();
    return { ...rec };
  }

  renameSession(botId: string, sessionId: string, title: string): BotSessionRecord {
    if (!this.bots.has(botId)) throw Object.assign(new Error(`No such bot: ${botId}`), { status: 404 });
    const list = this.derivedSessions.get(botId);
    const rec = list?.find((s) => s.id === sessionId);
    if (!rec) throw Object.assign(new Error(`No such bot session: ${sessionId}`), { status: 404 });
    const clean = title.trim().slice(0, 120);
    if (!clean) throw Object.assign(new Error("title required"), { status: 400 });
    rec.title = clean;
    rec.updatedAt = Date.now();
    this.saveDerivedSessions();
    return { ...rec };
  }

  /** R2a: file a derived conversation under a project (`null` = back to 「最近」) and/or pin it. Optional fields only. */
  updateSession(botId: string, sessionId: string, patch: { projectId?: string | null; pinned?: boolean }): BotSessionRecord {
    const rec = this.derivedSessions.get(botId)?.find((s) => s.id === sessionId);
    if (!rec) throw Object.assign(new Error(`No such bot session: ${sessionId}`), { status: 404 });
    applyFiling(rec, patch);
    this.saveDerivedSessions();
    return { ...rec };
  }

  deleteSession(botId: string, sessionId: string): boolean {
    const list = this.derivedSessions.get(botId);
    if (!list?.length) return false;
    const idx = list.findIndex((s) => s.id === sessionId);
    if (idx < 0) return false;
    const [removed] = list.splice(idx, 1);
    if (!list.length) this.derivedSessions.delete(botId);
    this.saveDerivedSessions();
    try { rmSync(this.sessionFile(botId, removed.scope), { force: true }); } catch {}
    return true;
  }

  getBotArkSourceDirectory(id: string): string | undefined {
    return this.bots.get(id)?.botArkSourceDirectory;
  }

  setBotArkSourceDirectory(id: string, directory: string): void {
    const bot = this.bots.get(id);
    if (!bot || bot.migratedFrom !== "botark" || bot.botArkSourceDirectory === directory) return;
    assertStoreWritable(this.corrupt); // RB1 S-1
    bot.botArkSourceDirectory = directory;
    this.save();
  }

  /** Dedicated isolated memory directory `<home>/bot-memory/<botId>/`, never shared with Code roles. */
  memoryDir(botId: string): string {
    if (!/^[a-zA-Z0-9][\w.-]{0,127}$/.test(botId) || botId.includes("..") || botId.includes("/") || botId.includes("\\")) {
      throw Object.assign(new Error("invalid Bot id"), { status: 400 });
    }
    const base = resolve(this.home, "bot-memory");
    const target = resolve(base, botId);
    const rel = relative(base, target);
    if (!rel || rel.startsWith("..") || rel.includes("..")) {
      throw Object.assign(new Error("invalid Bot memory path"), { status: 400 });
    }
    return target;
  }

  create(input: {
    id?: string;
    kind?: BotKind;
    presetId?: string;
    name?: string;
    description?: string;
    transport?: BotTransport;
    roleId?: string;
    avatar?: string;
    avatarShape?: string;
    avatarColor?: string;
    accountHandle?: string;
    injectPersona?: boolean;
    personaRoleId?: string;
    migratedFrom?: string;
    externalId?: string;
    externalAccountId?: string;
    botArkNotes?: string;
    group?: string;
    url?: string;
    pinned?: boolean;
    proxyUrl?: string;
    networkMode?: BotNetworkMode | null;
    computeHost?: BotComputeHost;
    runtimeBinding?: BotRuntimeBinding;
    hasBotApiKey?: boolean;
    archivedAt?: number;
  } & BotAvatarOptions): BotRecord {
    validateBotAvatarOptions(input);
    const preset = input.presetId ? PLATFORM_BOT_PRESETS.find((p) => p.presetId === input.presetId) : undefined;
    const id = (typeof input.id === "string" ? input.id.trim() : input.id == null ? "" : "\0non-string") || `${preset?.presetId || "bot"}-${randomUUID().slice(0, 6)}`; // non-string id → 400 below
    if (!/^[a-zA-Z0-9][\w.-]{0,127}$/.test(id)) throw Object.assign(new Error("invalid Bot id"), { status: 400 });
    // "account-*" would alias the persist:crane-bot-account-* partitions of the Bot account pool.
    if (/^account-/i.test(id)) throw Object.assign(new Error("invalid Bot id"), { status: 400 });
    if (this.bots.has(id)) throw Object.assign(new Error(`Bot already exists: ${id}`), { status: 409 });
    assertStoreWritable(this.corrupt); // refuse before changing anything: a 503 leaves no ghost in memory or on disk (RB1 S-1)
    const now = Date.now();
    const hermesInfo = (preset?.presetId || input.presetId) === "hermes" ? detectLocalHermes(this.userHome) : null;
    const computeHost = input.computeHost !== undefined ? validateBotComputeHost(input.computeHost) : undefined;
    const runtimeBinding = input.runtimeBinding !== undefined ? validateBotRuntimeBinding(input.runtimeBinding) : undefined;

    const rec: BotRecord = {
      id,
      kind: input.kind ?? (preset ? "platform" : input.roleId ? "persona" : "platform"),
      ...(preset?.presetId || input.presetId ? { presetId: preset?.presetId || input.presetId } : {}),
      name: input.name?.trim() || preset?.name || id,
      description: input.description?.trim() || preset?.description,
      transport: input.transport ?? preset?.transport ?? "webview",
      ...(input.roleId ? { roleId: input.roleId } : {}),
      ...(input.avatar ? { avatar: input.avatar } : {}),
      ...(input.avatarShape ? { avatarShape: input.avatarShape } : {}),
      ...(input.avatarColor ? { avatarColor: input.avatarColor } : {}),
      ...(input.avatarExpression ? { avatarExpression: input.avatarExpression } : {}),
      ...(input.accountHandle ? { accountHandle: input.accountHandle } : {}),
      ...(typeof input.injectPersona === "boolean" ? { injectPersona: input.injectPersona } : {}),
      ...(input.personaRoleId ? { personaRoleId: input.personaRoleId } : {}),
      ...(input.migratedFrom ? { migratedFrom: input.migratedFrom } : {}),
      ...(input.externalId ? { externalId: input.externalId } : {}),
      ...(input.externalAccountId ? { externalAccountId: input.externalAccountId } : {}),
      ...(input.botArkNotes ? { botArkNotes: input.botArkNotes } : {}),
      ...(input.group?.trim() ? { group: input.group.trim().slice(0, 64) } : {}),
      ...(computeHost ? { computeHost } : {}),
      ...(runtimeBinding ? { runtimeBinding } : {}),
      ...(typeof input.hasBotApiKey === "boolean" ? { hasBotApiKey: input.hasBotApiKey } : {}),
      ...(isBotNetworkMode(input.networkMode) ? { networkMode: input.networkMode } : {}),
      url: input.url?.trim() || hermesInfo?.apiBase || preset?.url,
      partition: `persist:crane-bot-${id}`,
      pinned: Boolean(input.pinned),
      ...(isBotArchiveTime(input.archivedAt) ? { archivedAt: input.archivedAt } : {}),
      createdAt: now,
      updatedAt: now,
    };
    applyAvatarAccessories(rec, input);

    if (input.proxyUrl?.trim()) {
      this.setProxyUrl(id, input.proxyUrl.trim());
      rec.hasProxy = true;
      rec.proxyLabel = maskProxyLabel(input.proxyUrl.trim());
    }

    this.bots.set(id, rec);
    this.save();
    return this.get(id)!;
  }

  /** A user rename (sidebar, inspector): not empty, not too long, not another Bot's name. Imports keep using update. */
  checkName(id: string, raw: unknown): string {
    const cur = this.bots.get(id);
    if (!cur) throw Object.assign(new Error(`No such bot: ${id}`), { status: 404 });
    return validBotName(raw, cur.name, [...this.bots.values()].filter((bot) => bot.id !== id));
  }

  update(
    id: string,
    patch: Partial<
      Pick<
        BotRecord,
        | "name"
        | "url"
        | "pinned"
        | "description"
        | "transport"
        | "mcpOverrides"
        | "vaultMountIds"
        | "avatar"
        | "avatarShape"
        | "avatarColor"
        | "accountHandle"
        | "injectPersona"
        | "personaRoleId"
        | "externalId"
        | "externalAccountId"
        | "botArkNotes"
        | "group"
        | "order"
        | "computeHost"
        | "runtimeBinding"
        | "hasBotApiKey"
        | "budget"
      >
    > & BotAvatarOptions & { proxyUrl?: string | null; avatar?: string | null; personaRoleId?: string | null; networkMode?: BotNetworkMode | "default" | null; archived?: boolean; projectId?: string | null },
  ): BotRecord {
    const cur = this.bots.get(id);
    if (!cur) throw Object.assign(new Error(`No such bot: ${id}`), { status: 404 });
    validateBotAvatarOptions(patch);
    if (patch.archived !== undefined && typeof patch.archived !== "boolean") {
      throw Object.assign(new Error("archived must be a boolean"), { status: 400 });
    }
    assertStoreWritable(this.corrupt); // RB1 S-1
    // RB2 review N-5: validated before any field of this update is applied, so a 400 leaves the record as it was.
    const budget = patch.budget !== undefined ? validateBotBudget(patch.budget) : undefined;
    if (typeof patch.name === "string" && patch.name.trim()) cur.name = patch.name.trim();
    if (typeof patch.url === "string") cur.url = patch.url.trim() || undefined;
    if (typeof patch.description === "string") cur.description = patch.description.trim();
    if (typeof patch.pinned === "boolean") cur.pinned = patch.pinned;
    if (patch.projectId !== undefined) applyFiling(cur, { projectId: patch.projectId });
    if (patch.transport === "webview" || patch.transport === "native") cur.transport = patch.transport;
    if (typeof patch.group === "string") cur.group = patch.group.trim().slice(0, 64) || undefined;
    if (typeof patch.order === "number" && Number.isSafeInteger(patch.order)) cur.order = patch.order;
    if (typeof patch.externalId === "string") cur.externalId = patch.externalId;
    if (typeof patch.externalAccountId === "string") cur.externalAccountId = patch.externalAccountId || undefined;
    if (typeof patch.botArkNotes === "string") cur.botArkNotes = patch.botArkNotes || undefined;
    if (patch.avatar !== undefined) cur.avatar = patch.avatar ? String(patch.avatar) : undefined;
    if (typeof patch.avatarShape === "string") cur.avatarShape = patch.avatarShape || undefined;
    if (typeof patch.avatarColor === "string") cur.avatarColor = patch.avatarColor || undefined;
    if (typeof patch.accountHandle === "string") cur.accountHandle = patch.accountHandle.trim() || undefined;
    if (typeof patch.injectPersona === "boolean") cur.injectPersona = patch.injectPersona;
    if (patch.personaRoleId !== undefined) cur.personaRoleId = patch.personaRoleId ? String(patch.personaRoleId) : undefined;
    if (patch.mcpOverrides && typeof patch.mcpOverrides === "object") cur.mcpOverrides = patch.mcpOverrides;
    if (Array.isArray(patch.vaultMountIds)) cur.vaultMountIds = patch.vaultMountIds.map(String);
    if (patch.computeHost !== undefined) cur.computeHost = validateBotComputeHost(patch.computeHost);
    if (patch.runtimeBinding !== undefined) cur.runtimeBinding = validateBotRuntimeBinding(patch.runtimeBinding);
    if (typeof patch.hasBotApiKey === "boolean") cur.hasBotApiKey = patch.hasBotApiKey;
    if (patch.budget !== undefined) cur.budget = budget;
    if (patch.networkMode !== undefined) {
      if (patch.networkMode === null || patch.networkMode === "default") delete cur.networkMode;
      else if (isBotNetworkMode(patch.networkMode)) cur.networkMode = patch.networkMode;
      else throw Object.assign(new Error("network mode must be system, direct or default"), { status: 400 });
    }

    if (patch.proxyUrl !== undefined) {
      if (patch.proxyUrl === null || !patch.proxyUrl.trim()) {
        this.clearProxyUrl(id);
        cur.hasProxy = false;
        cur.proxyLabel = undefined;
      } else {
        this.setProxyUrl(id, patch.proxyUrl.trim());
        cur.hasProxy = true;
        cur.proxyLabel = maskProxyLabel(patch.proxyUrl.trim());
      }
    }
    if (patch.avatarExpression === null) delete cur.avatarExpression;
    else if (patch.avatarExpression !== undefined) cur.avatarExpression = patch.avatarExpression;
    applyAvatarAccessories(cur, patch);
    if (patch.archived === true) cur.archivedAt ??= Date.now();
    if (patch.archived === false) delete cur.archivedAt;
    cur.updatedAt = Date.now();
    this.save();
    return this.get(id)!;
  }

  remove(id: string): boolean {
    assertStoreWritable(this.corrupt); // RB1 S-1
    this.clearProxyUrl(id); const ok = this.bots.delete(id);
    const derived = this.derivedSessions.get(id);
    if (derived?.length) {
      for (const rec of derived) {
        try { rmSync(this.sessionFile(id, rec.scope), { force: true }); } catch {}
      }
      this.derivedSessions.delete(id);
      this.saveDerivedSessions();
    }
    if (ok) { this.save(); for (const fn of this.onRemoved) try { fn(id); } catch { /* the Bot is gone either way */ } }
    return ok;
  }

  reorder(ids: string[]) {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some((id) => !this.bots.has(id))) {
      throw Object.assign(new Error("invalid Bot order"), { status: 400 });
    }
    assertStoreWritable(this.corrupt); // RB1 S-1
    const order = [...ids, ...this.list().map((bot) => bot.id).filter((id) => !ids.includes(id))];
    order.forEach((id, index) => { this.bots.get(id)!.order = index; });
    this.save();
  }

  setProxyUrl(botId: string, proxyUrl: string) {
    let sec: Record<string, string> = {};
    try { sec = readSecrets(this.proxySecretsFile); } catch {}
    sec[botId] = proxyUrl; registerProxyPassword(proxyUrl);
    writeSecrets(this.proxySecretsFile, sec);
  }

  clearProxyUrl(botId: string) {
    let sec: Record<string, string> = {};
    try { sec = readSecrets(this.proxySecretsFile); } catch {}
    if (botId in sec) {
      delete sec[botId];
      writeSecrets(this.proxySecretsFile, sec);
    }
  }

  getProxyUrl(botId: string): string | undefined {
    try {
      const sec = readSecrets(this.proxySecretsFile); registerProxyPassword(sec[botId]);
      return sec[botId] || undefined;
    } catch {
      return undefined;
    }
  }

  private sessionFile(botId: string, scope?: string): string {
    const safe = botId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const suffix = scope ? `--${createHash("sha256").update(scope).digest("hex").slice(0, 24)}` : "";
    return join(this.sessionsDir, `${safe}${suffix}.json`);
  }

  getMessages(botId: string, scope?: string): Array<{ id: number | string; type: "user" | "assistant" | "error"; text: string; ts: number; roleCardId?: string | null; origin?: "botark"; status?: "cancelled" | "limit" }> {
    const fp = this.sessionFile(botId, scope);
    if (!existsSync(fp)) return [];
    try {
      const raw = JSON.parse(readFileSync(fp, "utf8"));
      return Array.isArray(raw?.messages) ? raw.messages : [];
    } catch {
      return [];
    }
  }

  appendMessages(
    botId: string,
    items: Array<{ id?: number | string; type: "user" | "assistant" | "error"; text: string; ts?: number; roleCardId?: string | null; origin?: "botark"; status?: "cancelled" | "limit" }>,
    scope?: string,
  ) {
    if (!items.length) return 0;
    mkdirSync(this.sessionsDir, { recursive: true });
    const prev = this.getMessages(botId, scope);
    const existing = new Map<string, typeof prev[number] | undefined>(prev.map((item) => [String(item.id), item]));
    let migratedOrigin = false;
    const additions = items.filter((item) => {
      if (item.id === undefined) return true;
      const id = String(item.id);
      if (!existing.has(id)) {
        existing.set(id, undefined);
        return true;
      }
      const previous = existing.get(id);
      if (previous && item.origin === "botark" && !previous.origin && previous.type === item.type && previous.text === item.text) {
        previous.origin = item.origin;
        migratedOrigin = true;
      }
      return false;
    });
    if (!additions.length && !migratedOrigin) return 0;
    const now = Date.now();
    const next = [
      ...prev,
      ...additions.map((it, idx) => ({
        id: it.id ?? randomUUID(),
        type: it.type,
        text: it.text,
        ts: it.ts ?? now + idx,
        ...(it.roleCardId !== undefined ? { roleCardId: it.roleCardId } : {}),
        ...(it.origin ? { origin: it.origin } : {}),
        ...(it.status === "cancelled" || it.status === "limit" ? { status: it.status } : {}),
      })),
    ].sort((a, b) => a.ts - b.ts);
    writeJsonAtomic(this.sessionFile(botId, scope), { version: 1, botId, messages: next });
    const bot = this.bots.get(botId);
    const latest = next.at(-1);
    if (bot && latest && additions.length) {
      if (!scope) {
        assertStoreWritable(this.corrupt); // RB1 S-1
        bot.lastActivity = latest.text.slice(0, 100);
        bot.lastActivityAt = latest.ts;
        this.save();
      } else {
        const rec = this.derivedSessions.get(botId)?.find((item) => item.scope === scope);
        if (rec) {
          rec.lastActivity = latest.text.slice(0, 100);
          rec.lastActivityAt = latest.ts;
          rec.updatedAt = latest.ts;
          this.saveDerivedSessions();
        }
      }
    }
    return additions.length;
  }

  clearMessages(botId: string, scope?: string) {
    mkdirSync(this.sessionsDir, { recursive: true });
    writeJsonAtomic(this.sessionFile(botId, scope), { version: 1, botId, messages: [] });
    if (!scope) {
      const bot = this.bots.get(botId);
      if (bot) {
        assertStoreWritable(this.corrupt); // RB1 S-1
        delete bot.lastActivity;
        delete bot.lastActivityAt;
        this.save();
      }
    } else {
      const rec = this.derivedSessions.get(botId)?.find((item) => item.scope === scope);
      if (rec) {
        delete rec.lastActivity;
        delete rec.lastActivityAt;
        rec.updatedAt = Date.now();
        this.saveDerivedSessions();
      }
    }
  }
}

export function maskProxyLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol.replace(":", "")}://${u.hostname}:${u.port || "?"}`;
  } catch {
    return "custom-proxy";
  }
}

// ---------------------------------------------------------------------------
// Workspace Vault (Strict realpath allowlist rejecting secrets & traversal)
// ---------------------------------------------------------------------------

export interface VaultMount {
  id: string;
  label: string;
  rootPath: string;
  addedAt: number;
}

const SENSITIVE_NAME_RE = /^(\.env(\..+)?|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|credentials\.json)$/i;
const BLOCKED_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".crane", ".git"]);
const VAULT_MIME: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export function isSensitiveVaultRelPath(rel: string): boolean {
  const segs = rel.split(/[\\/]/).filter(Boolean);
  for (const seg of segs) {
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  const base = segs.at(-1) ?? "";
  return SENSITIVE_NAME_RE.test(base);
}

export class WorkspaceVault {
  home: string;
  file: string;
  private mounts = new Map<string, VaultMount>();

  constructor(home: string) {
    this.home = resolve(home);
    this.file = join(this.home, "vault-mounts.json");
    this.load();
  }

  private load() {
    this.mounts.clear();
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      for (const m of Array.isArray(raw?.mounts) ? raw.mounts : []) {
        if (m && typeof m.id === "string" && typeof m.rootPath === "string") {
          this.mounts.set(m.id, m);
        }
      }
    } catch {}
  }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, { version: 1, mounts: [...this.mounts.values()] });
  }

  listMounts(): VaultMount[] {
    return [...this.mounts.values()].map((m) => structuredClone(m));
  }

  addMount(rootPath: string, label?: string): VaultMount {
    const resolved = resolve(rootPath.trim());
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw Object.assign(new Error(`Vault root directory does not exist: ${rootPath}`), { status: 400 });
    }
    const real = realpathSync(resolved);
    const id = `vlt-${randomUUID().slice(0, 8)}`;
    const rec: VaultMount = { id, label: label?.trim() || basename(real), rootPath: real, addedAt: Date.now() };
    this.mounts.set(id, rec);
    this.save();
    return structuredClone(rec);
  }

  removeMount(id: string): boolean {
    const ok = this.mounts.delete(id);
    if (ok) this.save();
    return ok;
  }

  resolveSafePath(mountId: string, relPath = "."): { mount: VaultMount; fullPath: string; rel: string } {
    const mount = this.mounts.get(mountId);
    if (!mount) throw Object.assign(new Error(`No such vault mount: ${mountId}`), { status: 404 });
    const rootReal = realpathSync(mount.rootPath);
    const candidate = resolve(rootReal, relPath || ".");
    const relCheck = relative(rootReal, candidate);
    if (relCheck.startsWith("..") || relCheck === ".." || candidate.startsWith("..") || (!relCheck.startsWith(".") && relCheck.includes(":" + sep))) {
      throw Object.assign(new Error("Path escapes vault root"), { status: 403 });
    }
    const fullReal = existsSync(candidate) ? realpathSync(candidate) : candidate;
    const relFromRoot = relative(rootReal, fullReal);
    if (relFromRoot.startsWith("..")) {
      throw Object.assign(new Error("Symlink target escapes vault root"), { status: 403 });
    }
    if (isSensitiveVaultRelPath(relFromRoot)) {
      throw Object.assign(new Error(`Access denied for sensitive path: ${relFromRoot}`), { status: 403 });
    }
    return { mount, fullPath: fullReal, rel: relFromRoot.replace(/\\/g, "/") };
  }

  listEntries(mountId: string, subDir = ".") {
    const { fullPath } = this.resolveSafePath(mountId, subDir);
    if (!statSync(fullPath).isDirectory()) throw Object.assign(new Error("Not a directory"), { status: 400 });
    const out: Array<{ name: string; rel: string; dir: boolean; size: number }> = [];
    const { mount } = { mount: this.mounts.get(mountId)! };
    const rootReal = realpathSync(mount.rootPath);
    for (const ent of readdirSync(fullPath, { withFileTypes: true })) {
      const child = join(fullPath, ent.name);
      let realChild: string;
      try { realChild = realpathSync(child); } catch { continue; }
      const rel = relative(rootReal, realChild).replace(/\\/g, "/");
      if (rel.startsWith("..") || isSensitiveVaultRelPath(rel)) continue;
      const st = statSync(realChild);
      out.push({ name: ent.name, rel, dir: ent.isDirectory(), size: st.size });
    }
    return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }

  readFile(mountId: string, relPath: string, opts: { maxBytes?: number } = {}) {
    const { fullPath, rel } = this.resolveSafePath(mountId, relPath);
    const st = statSync(fullPath);
    if (!st.isFile()) throw Object.assign(new Error("Not a file"), { status: 400 });
    const maxBytes = opts.maxBytes ?? 5_000_000;
    if (st.size > maxBytes) throw Object.assign(new Error(`File exceeds ${maxBytes} bytes limit`), { status: 413 });
    const ext = extname(fullPath).toLowerCase();
    const mime = VAULT_MIME[ext] ?? "application/octet-stream";
    const buf = readFileSync(fullPath);
    const isText = mime.startsWith("text/") || mime.startsWith("application/json");
    return {
      rel,
      mime,
      size: st.size,
      ...(isText ? { text: buf.toString("utf8") } : { base64: buf.toString("base64") }),
    };
  }

  /**
   * Expand `@file:<relPath>` and `@folder:<relPath>` references against allowlisted Vault mounts.
   * Respects all realpath, symlink, and sensitive-path (`.env`, `.ssh`, `*.pem`) guards.
   */
  expandVaultMentions(text: string, allowedMountIds?: string[]): { expandedText: string; resolved: string[] } {
    if (!text || (!text.includes("@file:") && !text.includes("@folder:"))) {
      return { expandedText: text, resolved: [] };
    }
    const allMounts = this.listMounts();
    const activeMounts = allowedMountIds === undefined
      ? allMounts
      : allMounts.filter((m) => allowedMountIds.includes(m.id));
    if (!activeMounts.length) return { expandedText: text, resolved: [] };

    const blocks: string[] = [];
    const resolved: string[] = [];
    const seen = new Set<string>();
    const re = /@(file|folder):([^\s,，;；)"'`<>]+)/g;

    for (const match of text.matchAll(re)) {
      const kind = match[1];
      const relTarget = match[2].trim();
      const key = `${kind}:${relTarget}`;
      if (!relTarget || seen.has(key)) continue;
      seen.add(key);

      for (const mount of activeMounts) {
        try {
          if (kind === "file") {
            const file = this.readFile(mount.id, relTarget, { maxBytes: 120_000 });
            if ("text" in file && typeof file.text === "string") {
              blocks.push(`--- [Vault 文件: ${mount.label}/${file.rel}] ---\n${file.text.slice(0, 40_000)}`);
              resolved.push(`${mount.label}/${file.rel}`);
              break;
            }
          } else {
            const entries = this.listEntries(mount.id, relTarget);
            const listing = entries
              .slice(0, 120)
              .map((e) => `${e.dir ? "[DIR] " : "      "}${e.rel} (${e.size}B)`)
              .join("\n");
            blocks.push(`--- [Vault 目录: ${mount.label}/${relTarget}] ---\n${listing || "(空目录)"}`);
            resolved.push(`${mount.label}/${relTarget}/`);
            break;
          }
        } catch {
          // Try next mount or ignore disallowed/missing path
        }
      }
    }

    if (!blocks.length) return { expandedText: text, resolved: [] };
    return {
      expandedText: `${text}\n\n[Workspace Vault 引用上下文]\n${blocks.join("\n\n")}`,
      resolved,
    };
  }
}

/** NT-SEC-01: a proxy URL's password is redacted like any key. */
const registerProxyPassword = (raw?: string) => { try { registerSecret(decodeURIComponent(new URL(raw ?? "").password), "bot-proxy"); } catch { /* not a URL */ } };
