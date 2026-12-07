import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, normalize, resolve } from "node:path";
import { SECRET_NAME } from "../security/env.ts";

/**
 * A9: CLI profile isolation. Every provider instance (one CLI account) owns its own config dir
 * (CLAUDE_CONFIG_DIR / CODEX_HOME / GEMINI_CLI_HOME / COPILOT_HOME / antigravity --gemini-dir).
 * Two instances on one dir would share one login, i.e. two "accounts" silently become one.
 * Pure path helpers (L0); provider-instances.ts calls them before anything is created on disk.
 */
export function expandHomePath(p: string, userHome: string): string {
  return p.replace(/^~(?=$|[\\/])/, () => userHome);
}

export function normFsPath(p: string, userHome: string): string {
  const r = resolve(expandHomePath(p, userHome));
  return process.platform === "win32" ? r.replace(/^\\\\\?\\/, "").toLowerCase() : r;
}

/** Where provisionCliProfile (profiles.ts) will put this instance's dir; undefined when it gets none. */
export function plannedProfileDir(o: { home: string; cliKind?: string; instanceId: string; profileDir?: string; userHome: string }): string | undefined {
  const raw = o.profileDir?.trim();
  if (!o.cliKind) return raw ? resolve(expandHomePath(raw, o.userHome)) : undefined;
  const root = resolve(o.home, "profiles", o.cliKind);
  if (!raw) return resolve(root, o.instanceId);
  const expanded = expandHomePath(raw, o.userHome);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
}

/** Throws (status 409) when `candidate` is already the config dir of another instance. */
export function assertProfileDirFree(candidate: string | undefined, instances: Iterable<{ id: string; profileDir?: string }>, selfId: string, userHome: string): void {
  if (!candidate) return;
  const want = normFsPath(candidate, userHome);
  for (const other of instances) {
    if (other.id === selfId || !other.profileDir) continue;
    if (normFsPath(other.profileDir, userHome) === want) {
      throw Object.assign(new Error(`profileDir is already used by instance "${other.id}"; each account needs its own config dir`), { status: 409 });
    }
  }
}

/** Keys of a Claude Code settings.json that select or carry a credential (they would override the profile's own login). */
const CLAUDE_CREDENTIAL_KEYS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper"];

/**
 * A9: a shared CLI config file that would carry the primary account's credentials into an isolated profile.
 * Today only Claude Code's settings.json can (its `env` and helper keys are applied before the profile login).
 * Unreadable or non-JSON files count as credential-bearing: when unsure, do not share.
 */
export function sharedFileCarriesCredentials(kind: string, fileName: string, path: string): boolean {
  if (kind !== "claude-code" || fileName !== "settings.json") return false;
  let data: any;
  try { data = JSON.parse(readFileSync(path, "utf8")); } catch (e: any) { return e?.code !== "ENOENT"; }
  if (!data || typeof data !== "object") return false;
  if (CLAUDE_CREDENTIAL_KEYS.some((k) => k in data)) return true;
  const env = data.env && typeof data.env === "object" ? Object.keys(data.env) : [];
  return env.some((k) => SECRET_NAME.test(k));
}

/** Moved from profiles.ts (A9, line ratchet): do two paths name the same link target (case-insensitive, Windows \\?\\ prefix ignored)? */
function normalizeLinkTarget(p: string): string {
  return normalize(p).replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "").toLowerCase();
}

export function sameTargetPath(a: string, b: string): boolean {
  try {
    return normalizeLinkTarget(realpathSync(a)) === normalizeLinkTarget(realpathSync(b));
  } catch {
    return normalizeLinkTarget(a) === normalizeLinkTarget(b);
  }
}
