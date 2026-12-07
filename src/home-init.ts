import { chmodSync, cpSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { keyFingerprint } from "./accounts.ts";
import { writeSecrets } from "./security/secret-store.ts";
import { getPreset } from "./providers/presets.ts";
import { PICK_MODES, type PickMode, type VaultKey, type VaultProvider } from "./vault.ts";
import type { SettingsSnapshot, SettingsValues } from "./settings.ts";

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "p";

const LEGACY_SETTINGS_SIGNATURES = [
  "port", "defaultPersonaId", "permissionMode", "allowedCommands", "defaultCwd", "allowRemote", "maxSteps",
] as const;

const LEGACY_SETTINGS_ALLOWED = new Set<string>([
  "port", "host", "token", "defaultPersonaId", "allowRemote", "defaultCwd",
  "permissionMode", "allowedCommands", "maxSteps", "tls", "lan", "autoOpen",
  "defaultModel", "model", "theme", "language", "locale", "font", "fontSize", "serverName",
]);

function isPlainDataObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  if (Object.hasOwn(value, "__proto__")) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, "value")) return false;
  }
  return true;
}

function parseJsonFileStrict(file: string): { exists: false } | { exists: true; ok: false } | { exists: true; ok: true; value: unknown } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { exists: false };
    return { exists: true, ok: false };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { exists: true, ok: true, value: JSON.parse(text) };
  } catch {
    return { exists: true, ok: false };
  }
}

function normalizeLegacyBaseUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return null;
  return trimmed.replace(/\/+$/, "");
}

function parseLegacyKey(
  rawValue: unknown,
  rawName: unknown,
  rawEnabled: unknown,
  index: number,
): { key: VaultKey; secret: string } | null {
  if (typeof rawValue !== "string") return null;
  const v = rawValue.trim();
  if (v.length < 8 || v.length > 16_384 || /\s/.test(v)) return null;
  if (rawName !== undefined && typeof rawName !== "string") return null;
  if (rawEnabled !== undefined && typeof rawEnabled !== "boolean") return null;
  const name = (typeof rawName === "string" && rawName.trim() ? rawName.trim() : `Key ${index + 1}`).slice(0, 40);
  return {
    secret: v,
    key: {
      id: `k${randomBytes(4).toString("hex")}`,
      name,
      fp: keyFingerprint(v),
      hint: v.slice(-4),
      enabled: typeof rawEnabled === "boolean" ? rawEnabled : true,
      added: Date.now(),
    },
  };
}

/**
 * Migrate pre-v0.10 `providers.json` (which used a bare top-level JSON array `[]` or `[...]`)
 * to the v0.10 `{ version: 1, providers: [...] }` envelope + encrypted `secrets/keys.json`.
 *
 * Fails closed without touching disk if:
 * - `secrets/keys.json` already exists (never risk orphaning existing v0.10 credentials),
 * - `providers.json` is already an object or non-array (valid v1 or corrupt v1),
 * - any element in a non-empty array is malformed.
 */
export function migrateLegacyProviders(home: string): boolean {
  const providersFile = join(home, "providers.json");
  const secretsFile = join(home, "secrets", "keys.json");
  if (existsSync(secretsFile)) return false;

  const parsed = parseJsonFileStrict(providersFile);
  if (!parsed.exists || !parsed.ok || !Array.isArray(parsed.value)) return false;
  const list = parsed.value;
  if (list.length > 256) return false;

  if (list.length === 0) {
    mkdirSync(home, { recursive: true });
    writeJsonAtomic(providersFile, { version: 1, providers: [] });
    return true;
  }

  const providers: VaultProvider[] = [];
  const usedIds = new Set<string>();
  const usedKeyIds = new Set<string>();
  const secretsToSave: Record<string, string> = {};

  for (const item of list) {
    if (!isPlainDataObject(item)) return false;
    const presetName = typeof item.preset === "string" && item.preset.trim() ? item.preset.trim() : undefined;
    if (item.preset !== undefined && item.preset !== null && typeof item.preset !== "string") return false;
    if (presetName && ["magpie", "hark2api", "muse-local", "hark", "muse", "bothub"].includes(presetName)) continue;
    const preset = presetName ? getPreset(presetName) : undefined;
    if (presetName && !preset) return false;

    const rawUrl = typeof item.baseUrl === "string" ? item.baseUrl : preset?.baseUrl;
    if (typeof rawUrl !== "string") return false;
    const baseUrl = normalizeLegacyBaseUrl(rawUrl);
    if (!baseUrl) return false;

    const rawProto = item.protocol ?? item.provider ?? item.type ?? item.apiType ?? preset?.provider ?? "openai";
    const protocol = rawProto === "openai-compatible" || rawProto === "openai-completions" || rawProto === "openai-responses"
      ? "openai"
      : rawProto;
    if (protocol !== "openai" && protocol !== "anthropic") return false;

    if (item.enabled !== undefined && typeof item.enabled !== "boolean") return false;
    if (item.keyOptional !== undefined && typeof item.keyOptional !== "boolean") return false;
    if (item.models !== undefined && (!Array.isArray(item.models) || item.models.some((m) => typeof m !== "string"))) return false;
    if (item.defaultModel !== undefined && item.defaultModel !== null && (typeof item.defaultModel !== "string" || item.defaultModel.length > 256 || item.defaultModel.includes("\0"))) return false;

    const candidateId = typeof item.id === "string" && ID_RE.test(item.id) && !usedIds.has(item.id)
      ? item.id
      : (() => {
          const base = slug(typeof item.name === "string" && item.name.trim() ? item.name : (preset?.id ?? new URL(baseUrl).hostname));
          let next = base;
          let n = 2;
          while (usedIds.has(next)) next = `${base}-${n++}`;
          return next;
        })();
    usedIds.add(candidateId);

    const name = (typeof item.name === "string" && item.name.trim()
      ? item.name.trim()
      : (preset?.label ?? new URL(baseUrl).hostname)).slice(0, 60);
    const mode: PickMode = typeof item.mode === "string" && PICK_MODES.includes(item.mode as PickMode)
      ? (item.mode as PickMode)
      : "rotate";

    const keys: VaultKey[] = [];
    const seenFp = new Set<string>();
    const rawKeyEntries: { value: unknown; name?: unknown; enabled?: unknown }[] = [];
    if (item.apiKey !== undefined && item.apiKey !== null && item.apiKey !== "") {
      rawKeyEntries.push({ value: item.apiKey, name: item.keyName });
    } else if (item.key !== undefined && item.key !== null && item.key !== "") {
      rawKeyEntries.push({ value: item.key, name: item.keyName });
    }
    if (item.keys !== undefined) {
      if (!Array.isArray(item.keys) || item.keys.length > 256) return false;
      for (const k of item.keys) {
        if (typeof k === "string") rawKeyEntries.push({ value: k });
        else if (isPlainDataObject(k)) rawKeyEntries.push({ value: k.key ?? k.apiKey ?? k.value, name: k.name, enabled: k.enabled });
        else return false;
      }
    }
    for (const rk of rawKeyEntries) {
      const parsedKey = parseLegacyKey(rk.value, rk.name, rk.enabled, keys.length);
      if (!parsedKey) return false;
      if (seenFp.has(parsedKey.key.fp)) continue;
      while (usedKeyIds.has(parsedKey.key.id)) parsedKey.key.id = `k${randomBytes(4).toString("hex")}`;
      usedKeyIds.add(parsedKey.key.id);
      seenFp.add(parsedKey.key.fp);
      keys.push(parsedKey.key);
      secretsToSave[parsedKey.key.id] = parsedKey.secret;
    }

    const defaultModel = typeof item.defaultModel === "string" && item.defaultModel.trim() ? item.defaultModel.trim() : undefined;
    providers.push({
      id: candidateId,
      name,
      ...(preset?.id ? { preset: preset.id } : {}),
      protocol,
      baseUrl,
      ...(preset?.region ? { region: preset.region } : {}),
      enabled: typeof item.enabled === "boolean" ? item.enabled : true,
      mode,
      keys,
      models: Array.isArray(item.models) ? (item.models as string[]).slice(0, 500) : [],
      ...(defaultModel ? { defaultModel } : {}),
      ...((item.keyOptional ?? preset?.keyOptional) !== undefined ? { keyOptional: Boolean(item.keyOptional ?? preset?.keyOptional) } : {}),
      ...(preset?.apiKeyAuth ? { apiKeyAuth: preset.apiKeyAuth } : {}),
      ...(preset?.headers ? { headers: preset.headers } : {}),
      added: typeof item.added === "number" && Number.isFinite(item.added) ? item.added : Date.now(),
    });
  }

  mkdirSync(home, { recursive: true });
  if (Object.keys(secretsToSave).length > 0) writeSecrets(secretsFile, secretsToSave);
  writeJsonAtomic(providersFile, { version: 1, providers });
  return true;
}

/**
 * Migrate pre-v0.10 daemon `settings.json` (e.g. `{ port, host, token, defaultPersonaId, permissionMode, allowedCommands, maxSteps }`)
 * to a canonical v0.10 UI `SettingsSnapshot`, preserving any valid UI preferences and scrubbing stale daemon tokens.
 *
 * Never touches valid or corrupted v0.10 snapshots (`revision` / `updated` / `values` present),
 * empty objects, or unrecognized JSON shapes.
 */
export function migrateLegacySettings(home: string): boolean {
  const settingsFile = join(home, "settings.json");
  const parsed = parseJsonFileStrict(settingsFile);
  if (!parsed.exists || !parsed.ok || !isPlainDataObject(parsed.value)) return false;
  const raw = parsed.value;

  if (Object.hasOwn(raw, "revision") || Object.hasOwn(raw, "updated") || Object.hasOwn(raw, "values")) return false;
  const keys = Object.keys(raw);
  if (keys.length === 0) return false;
  if (!LEGACY_SETTINGS_SIGNATURES.some((k) => Object.hasOwn(raw, k))) return false;
  if (keys.some((k) => !LEGACY_SETTINGS_ALLOWED.has(k))) return false;

  if (Object.hasOwn(raw, "port") && !(typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535)) return false;
  if (Object.hasOwn(raw, "host") && typeof raw.host !== "string") return false;
  if (Object.hasOwn(raw, "allowRemote") && typeof raw.allowRemote !== "boolean") return false;
  if (Object.hasOwn(raw, "defaultCwd") && raw.defaultCwd !== null && typeof raw.defaultCwd !== "string") return false;
  if (Object.hasOwn(raw, "defaultPersonaId") && raw.defaultPersonaId !== null && typeof raw.defaultPersonaId !== "string") return false;
  if (Object.hasOwn(raw, "permissionMode") && typeof raw.permissionMode !== "string") return false;
  if (Object.hasOwn(raw, "allowedCommands") && (!Array.isArray(raw.allowedCommands) || raw.allowedCommands.some((x) => typeof x !== "string"))) return false;
  if (Object.hasOwn(raw, "maxSteps") && !(typeof raw.maxSteps === "number" && Number.isInteger(raw.maxSteps) && raw.maxSteps >= 1)) return false;

  const langCandidate = raw.language ?? raw.locale;
  const language: SettingsValues["language"] = langCandidate === "zh-CN" || langCandidate === "en"
    ? langCandidate
    : typeof langCandidate === "string" && /^en(?:[-_]|$)/i.test(langCandidate.trim())
      ? "en"
      : "zh-CN";
  const values: SettingsValues = {
    theme: raw.theme === "system" || raw.theme === "light" || raw.theme === "dark" ? raw.theme : "system",
    language,
    font: raw.font === "system" || raw.font === "sans" || raw.font === "serif" || raw.font === "mono" || raw.font === "dyslexic" ? raw.font : "system",
    fontSize: typeof raw.fontSize === "number" && Number.isInteger(raw.fontSize) && raw.fontSize >= 12 && raw.fontSize <= 20 ? raw.fontSize : 15,
    serverName: typeof raw.serverName === "string" && raw.serverName.trim().length >= 1 && raw.serverName.trim().length <= 60
      ? raw.serverName.trim()
      : "我的 Crane",
  };

  const snapshot: SettingsSnapshot = {
    revision: 1,
    updated: Date.now(),
    values,
  };
  mkdirSync(home, { recursive: true });
  writeJsonAtomic(settingsFile, snapshot);
  return true;
}

export function migrateLegacyHome(home: string): { providersMigrated: boolean; settingsMigrated: boolean } {
  const providersMigrated = migrateLegacyProviders(home);
  const settingsMigrated = migrateLegacySettings(home);
  return { providersMigrated, settingsMigrated };
}

export function prepareHome(
  home: string,
  rolesDir = join(home, "roles.d"),
  examplesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "roles"),
): { marker: string; createdRoles: boolean; providersMigrated: boolean; settingsMigrated: boolean } {
  const { providersMigrated, settingsMigrated } = migrateLegacyHome(home);
  const marker = join(home, ".initialized");
  mkdirSync(rolesDir, { recursive: true });
  let createdRoles = false;
  const fresh = !existsSync(marker) && readdirSync(rolesDir).length === 0;
  if (fresh) {
    cpSync(examplesDir, rolesDir, { recursive: true });
    createdRoles = true;
  } else {
    // Ship new first-party roles to existing installs without overwriting local edits or reviving a role
    // the user deliberately archived. This is a one-time additive migration for the video director.
    const source = join(examplesDir, "video-director.json"), target = join(rolesDir, "video-director.json");
    if (existsSync(source) && !existsSync(target)) {
      let hasRole = false;
      for (const file of readdirSync(rolesDir).filter((name) => name.endsWith(".json"))) {
        try { if (JSON.parse(readFileSync(join(rolesDir, file), "utf8")).id === "video-director") hasRole = true; } catch {}
      }
      const deletedDir = join(rolesDir, ".deleted"), deletedStat = lstatSync(deletedDir, { throwIfNoEntry: false });
      if (deletedStat?.isDirectory() && !deletedStat.isSymbolicLink()) for (const file of readdirSync(deletedDir).filter((name) => name.endsWith(".json"))) {
        try { if (JSON.parse(readFileSync(join(deletedDir, file), "utf8")).id === "video-director") hasRole = true; } catch {}
      }
      if (!hasRole) { copyFileSync(source, target); chmodSync(target, 0o600); }
    }
  }
  return { marker, createdRoles, providersMigrated, settingsMigrated };
}

export function finalizeHome(marker: string): void {
  if (!existsSync(marker)) writeFileSync(marker, "initialized\n", { mode: 0o600 });
}
