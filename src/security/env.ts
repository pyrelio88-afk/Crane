/**
 * Scrubbed environment for child processes (bash, browser, hooks).
 * 子进程只拿到白名单里的环境变量；任何看起来像密钥的变量一律剔除，
 * 角色的 API key（apiKeyEnv 指向的变量）绝不会传给 shell。
 */

/** Variables a shell genuinely needs. Everything else is dropped. */
export const ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "COLORTERM",
  "TMPDIR", "TMP", "TEMP", "TZ", "PWD", "EDITOR", "PAGER",
  "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  // Windows essentials
  "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "WINDIR", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "PROGRAMFILES", "ProgramFiles", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
];
const ALLOW_PREFIXES = ["LC_"];

/** Names that must never reach a child process, even if allowlisted or passed through. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION/i;

export interface EnvOptions {
  /** Extra variable names the role explicitly passes through (role.envPassthrough). Secrets are still stripped. */
  passthrough?: string[];
  /** Fixed values to set (e.g. CRANE_ROLE). Secret-looking names are rejected here too. */
  set?: Record<string, string>;
  /** Values that must never appear in the env, whatever their name (the role's resolved API keys). */
  forbidValues?: string[];
}

export function scrubbedEnv(source: NodeJS.ProcessEnv = process.env, opts: EnvOptions = {}, platform: NodeJS.Platform = process.platform): Record<string, string> {
  // Windows env names are case-insensitive (notably Path); emit one spelling per name.
  const name = (k: string) => platform === "win32" ? k.toUpperCase() : k;
  const allow = new Set([...ENV_ALLOWLIST, ...(opts.passthrough ?? [])].map(name));
  const forbid = new Set((opts.forbidValues ?? []).filter((v) => v && v.length >= 6));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (!allow.has(name(k)) && !ALLOW_PREFIXES.some((p) => name(k).startsWith(p))) continue;
    if (SECRET_NAME.test(k)) continue;
    if (forbid.has(v)) continue;
    out[name(k)] = v;
  }
  for (const [k, v] of Object.entries(opts.set ?? {})) {
    if (SECRET_NAME.test(k) || forbid.has(v)) continue;
    out[name(k)] = v;
  }
  return out;
}
