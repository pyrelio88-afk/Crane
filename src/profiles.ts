import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { sameTargetPath, sharedFileCarriesCredentials } from "./fs/profile-dir.ts";
import { isMagpieLoopbackGateway, PRESETS } from "./providers/presets.ts";
import { resolveAntigravityBinary } from "./runtimes/catalog.ts";

export { resolveAntigravityBinary };

export type CliKind = "claude-code" | "codex" | "antigravity" | "gemini" | "copilot";

export interface LinkItemResult {
  name: string;
  kind: "dir" | "file";
  status: "linked" | "already_linked" | "copied" | "skipped_missing" | "skipped_exists" | "skipped_credential" | "error";
  mode?: "junction" | "symlink" | "hardlink" | "copy";
  source: string;
  target: string;
  error?: string;
}

export interface SyncClaudeMcpResult {
  merged: number;
  added: string[];
  updated: string[];
  preservedFields: string[];
  skipped?: boolean;
}

export interface SyncCodexMcpResult {
  merged: number;
  sections: string[];
  skipped?: boolean;
}

export interface LinkSharedConfigResult {
  agent: CliKind;
  primaryDir?: string;
  profileDir: string;
  items: LinkItemResult[];
  claudeMcp?: SyncClaudeMcpResult;
  codexMcp?: SyncCodexMcpResult;
}

export interface ProvisionCliProfileOptions {
  home: string;
  agent: string;
  instanceId: string;
  profileDir?: string;
  userHome?: string;
  sharedFromPrimary?: boolean;
  syncMcp?: boolean;
}

export interface ProvisionCliProfileResult {
  agent: CliKind;
  instanceId: string;
  profileDir: string;
  env: Record<string, string>;
  args: string[];
  linked?: LinkSharedConfigResult;
}

export interface DiscoveredT3AntigravityInstance {
  id: string;
  displayName: string;
  enabled: boolean;
  authMethod?: string;
  profileDir: string;
  profileExists: boolean;
  hasAuthArtifact: boolean;
  binaryPath?: string;
}

export interface T3AntigravityDiscovery {
  t3Dir: string;
  settingsPath: string;
  binaryPath?: string;
  binaryVersion?: string;
  instances: DiscoveredT3AntigravityInstance[];
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const UNSAFE_PATH_CHARS = /[\0"'`$%]/;

const CLI_ENV_VARS: Record<CliKind, string | undefined> = {
  "claude-code": "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  antigravity: undefined,
  gemini: "GEMINI_CLI_HOME",
  copilot: "COPILOT_HOME",
};

const SHARED_DIRS: Record<CliKind, string[]> = {
  "claude-code": ["skills", "plugins", "projects", "rules"],
  codex: ["skills", "prompts", "rules"],
  antigravity: [],
  gemini: ["skills", "prompts", "rules"],
  copilot: ["skills", "prompts", "rules"],
};

const SHARED_FILES: Record<CliKind, string[]> = {
  "claude-code": ["CLAUDE.md", "settings.json"],
  codex: ["AGENTS.md", "instructions.md"],
  antigravity: [],
  gemini: ["GEMINI.md", "AGENTS.md"],
  copilot: ["instructions.md", "AGENTS.md"],
};

/** Normalize external agent / alias strings to a canonical multi-account CLI kind. */
export function normalizeCliKind(agent: string): CliKind | undefined {
  const s = String(agent ?? "").trim().toLowerCase();
  if (s === "claude-code" || s === "claude" || s === "claude-agent-acp") return "claude-code";
  if (s === "codex" || s === "codex-acp") return "codex";
  if (s === "antigravity" || s === "agy" || s === "agy-cli") return "antigravity";
  if (s === "gemini") return "gemini";
  if (s === "copilot") return "copilot";
  return undefined;
}

/** Env variable name used to isolate the CLI's config home. Never HOME or USERPROFILE. */
export function cliProfileEnvVar(agent: string): string | undefined {
  const kind = normalizeCliKind(agent);
  return kind ? CLI_ENV_VARS[kind] : undefined;
}

/** Primary user config directory for a CLI under userHome (e.g. ~/.claude, ~/.codex). */
export function primaryCliConfigDir(agent: string, userHome = process.env.CRANE_USER_HOME ?? homedir()): string | undefined {
  const kind = normalizeCliKind(agent);
  switch (kind) {
    case "claude-code": return join(userHome, ".claude");
    case "codex": return join(userHome, ".codex");
    case "gemini": return join(userHome, ".gemini");
    case "copilot": return join(userHome, ".copilot");
    case "antigravity": return undefined;
    default: return undefined;
  }
}

function isPlainObject(v: unknown): v is Record<string, any> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function linkDirectory(src: string, dst: string, name: string): LinkItemResult {
  if (!existsSync(src)) return { name, kind: "dir", status: "skipped_missing", source: src, target: dst };
  try {
    if (!statSync(src).isDirectory()) return { name, kind: "dir", status: "skipped_missing", source: src, target: dst };
  } catch {
    return { name, kind: "dir", status: "skipped_missing", source: src, target: dst };
  }

  const existing = lstatSync(dst, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) {
      try {
        const rawTarget = readlinkSync(dst);
        const absTarget = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(dst), rawTarget);
        if (sameTargetPath(absTarget, src)) {
          return {
            name,
            kind: "dir",
            status: "already_linked",
            mode: process.platform === "win32" ? "junction" : "symlink",
            source: src,
            target: dst,
          };
        }
      } catch {}
    }
    return { name, kind: "dir", status: "skipped_exists", source: src, target: dst };
  }

  mkdirSync(dirname(dst), { recursive: true });
  const mode = process.platform === "win32" ? "junction" : "dir";
  try {
    symlinkSync(resolve(src), dst, mode);
    return {
      name,
      kind: "dir",
      status: "linked",
      mode: process.platform === "win32" ? "junction" : "symlink",
      source: src,
      target: dst,
    };
  } catch (e: any) {
    return { name, kind: "dir", status: "error", source: src, target: dst, error: String(e?.message ?? e) };
  }
}

function linkFileWithFallback(src: string, dst: string, name: string): LinkItemResult {
  if (!existsSync(src)) return { name, kind: "file", status: "skipped_missing", source: src, target: dst };
  let srcStat;
  try {
    srcStat = statSync(src);
    if (!srcStat.isFile()) return { name, kind: "file", status: "skipped_missing", source: src, target: dst };
  } catch {
    return { name, kind: "file", status: "skipped_missing", source: src, target: dst };
  }

  const existing = lstatSync(dst, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isFile() && existing.ino && srcStat.ino && existing.ino === srcStat.ino && existing.dev === srcStat.dev) {
      return { name, kind: "file", status: "already_linked", mode: "hardlink", source: src, target: dst };
    }
    if (existing.isSymbolicLink() && sameTargetPath(dst, src)) {
      return { name, kind: "file", status: "already_linked", mode: "symlink", source: src, target: dst };
    }
    return { name, kind: "file", status: "skipped_exists", source: src, target: dst };
  }

  mkdirSync(dirname(dst), { recursive: true });
  try {
    linkSync(src, dst);
    return { name, kind: "file", status: "linked", mode: "hardlink", source: src, target: dst };
  } catch {
    try {
      copyFileSync(src, dst);
      return { name, kind: "file", status: "copied", mode: "copy", source: src, target: dst };
    } catch (e: any) {
      return { name, kind: "file", status: "error", source: src, target: dst, error: String(e?.message ?? e) };
    }
  }
}

/**
 * Safely merge ONLY `mcpServers` from primary `~/.claude.json` into target `<profileDir>/.claude.json`.
 * Never copies or overwrites `oauthAccount`, `userID`, `anonymousId`, or any other identity/account field.
 */
export function syncClaudeMcpServers(primaryClaudeJson: string, targetClaudeJson: string): SyncClaudeMcpResult {
  if (!existsSync(primaryClaudeJson)) {
    return { merged: 0, added: [], updated: [], preservedFields: [], skipped: true };
  }
  let primary: unknown;
  try {
    primary = JSON.parse(readFileSync(primaryClaudeJson, "utf8"));
  } catch {
    return { merged: 0, added: [], updated: [], preservedFields: [], skipped: true };
  }
  if (!isPlainObject(primary) || !isPlainObject(primary.mcpServers)) {
    return { merged: 0, added: [], updated: [], preservedFields: [], skipped: true };
  }

  let target: Record<string, any> = {};
  if (existsSync(targetClaudeJson)) {
    const rawTarget = readFileSync(targetClaudeJson, "utf8").trim();
    if (rawTarget) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawTarget);
      } catch {
        throw new Error(`Refusing to overwrite corrupt Claude config JSON: ${targetClaudeJson}`);
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Target Claude config must be a JSON object: ${targetClaudeJson}`);
      }
      target = { ...parsed };
    }
  }

  const preservedFields = Object.keys(target).filter((k) => k !== "mcpServers");
  const existingMcp = isPlainObject(target.mcpServers) ? { ...target.mcpServers } : {};
  const added: string[] = [];
  const updated: string[] = [];

  for (const [key, value] of Object.entries(primary.mcpServers)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (!isPlainObject(value)) continue;
    if (Object.hasOwn(existingMcp, key)) updated.push(key);
    else added.push(key);
    existingMcp[key] = JSON.parse(JSON.stringify(value));
  }

  if (!added.length && !updated.length) {
    return { merged: 0, added: [], updated: [], preservedFields, skipped: true };
  }

  const nextTarget: Record<string, any> = {
    ...target,
    mcpServers: existingMcp,
  };
  mkdirSync(dirname(targetClaudeJson), { recursive: true });
  writeJsonAtomic(targetClaudeJson, nextTarget, 0o600);
  return {
    merged: added.length + updated.length,
    added,
    updated,
    preservedFields,
  };
}

interface TomlSection {
  header: string;
  isArray: boolean;
  lines: string[];
}

function stripTomlLineComment(line: string): string {
  let quote: string | null = null;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") { escape = true; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function updateTomlScanState(line: string, state: { multiQuote: '"""' | "'''" | null; bracketDepth: number }) {
  let i = 0;
  let singleQuote: '"' | "'" | null = null;
  while (i < line.length) {
    if (state.multiQuote) {
      if (line.startsWith(state.multiQuote, i)) {
        state.multiQuote = null;
        i += 3;
        continue;
      }
      if (state.multiQuote === '"""' && line[i] === "\\") {
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    const ch = line[i];
    if (singleQuote === '"') {
      if (ch === "\\") { i += 2; continue; }
      if (ch === '"') singleQuote = null;
      i++;
      continue;
    }
    if (singleQuote === "'") {
      if (ch === "'") singleQuote = null;
      i++;
      continue;
    }
    if (line.startsWith('"""', i)) {
      state.multiQuote = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.multiQuote = "'''";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") { singleQuote = ch; i++; continue; }
    if (ch === "#") break;
    if (ch === "[") state.bracketDepth++;
    else if (ch === "]" && state.bracketDepth > 0) state.bracketDepth--;
    i++;
  }
}

function parseTomlHeader(trimmed: string): { header: string; isArray: boolean } | null {
  if (trimmed.startsWith("[[")) {
    const end = trimmed.lastIndexOf("]]");
    if (end <= 2) return null;
    const rest = trimmed.slice(end + 2).trim();
    if (rest && !rest.startsWith("#")) return null;
    const inner = trimmed.slice(2, end).trim();
    return inner ? { header: inner, isArray: true } : null;
  }
  if (trimmed.startsWith("[")) {
    const end = trimmed.lastIndexOf("]");
    if (end <= 1) return null;
    const rest = trimmed.slice(end + 1).trim();
    if (rest && !rest.startsWith("#")) return null;
    const inner = trimmed.slice(1, end).trim();
    return inner ? { header: inner, isArray: false } : null;
  }
  return null;
}

function parseTomlDocument(raw: string): { preamble: string[]; sections: TomlSection[] } {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const preamble: string[] = [];
  const sections: TomlSection[] = [];
  let current: TomlSection | null = null;
  const state: { multiQuote: '"""' | "'''" | null; bracketDepth: number } = { multiQuote: null, bracketDepth: 0 };

  for (const line of lines) {
    if (!state.multiQuote && state.bracketDepth === 0) {
      const code = stripTomlLineComment(line).trim();
      const parsed = parseTomlHeader(code);
      if (parsed) {
        current = { header: parsed.header, isArray: parsed.isArray, lines: [line] };
        sections.push(current);
        continue;
      }
    }
    updateTomlScanState(line, state);
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  return { preamble, sections };
}

function isMcpServerSection(header: string): boolean {
  const norm = normalizeSectionKey(header).replace(/^(['"])(.*)\1$/, "$2");
  return norm === "mcp_servers"
    || norm.startsWith("mcp_servers.")
    || norm.startsWith('"mcp_servers".')
    || norm.startsWith("'mcp_servers'.");
}

function normalizeSectionKey(header: string): string {
  return header.replace(/\s*\.\s*/g, ".").trim();
}

/**
 * Sync ONLY `[mcp_servers.*]` sections from primary `~/.codex/config.toml` into target `<profileDir>/config.toml`.
 * Preserves target preamble (model/approval settings), non-mcp sections, and target-only `[mcp_servers.*]` blocks.
 */
export function syncCodexMcpConfig(primaryConfigToml: string, targetConfigToml: string): SyncCodexMcpResult {
  if (!existsSync(primaryConfigToml)) {
    return { merged: 0, sections: [], skipped: true };
  }
  const primaryRaw = readFileSync(primaryConfigToml, "utf8");
  const primaryDoc = parseTomlDocument(primaryRaw);
  const mcpSections = primaryDoc.sections.filter((s) => !s.isArray && isMcpServerSection(s.header));
  if (!mcpSections.length) {
    return { merged: 0, sections: [], skipped: true };
  }

  const targetRaw = existsSync(targetConfigToml) ? readFileSync(targetConfigToml, "utf8") : "";
  const targetDoc = targetRaw ? parseTomlDocument(targetRaw) : { preamble: [], sections: [] };
  const primaryKeys = new Set(mcpSections.map((s) => normalizeSectionKey(s.header)));

  const keptTargetSections = targetDoc.sections.filter(
    (s) => s.isArray || !isMcpServerSection(s.header) || !primaryKeys.has(normalizeSectionKey(s.header)),
  );

  const chunks: string[] = [];
  const trimBlankEdges = (arr: string[]) => {
    let start = 0;
    let end = arr.length;
    while (start < end && !arr[start].trim()) start++;
    while (end > start && !arr[end - 1].trim()) end--;
    return arr.slice(start, end);
  };

  const pre = trimBlankEdges(targetDoc.preamble);
  if (pre.length) chunks.push(pre.join("\n"));
  for (const s of keptTargetSections) {
    const body = trimBlankEdges(s.lines);
    if (body.length) chunks.push(body.join("\n"));
  }
  for (const s of mcpSections) {
    const body = trimBlankEdges(s.lines);
    if (body.length) chunks.push(body.join("\n"));
  }

  const output = chunks.length ? chunks.join("\n\n") + "\n" : "";
  mkdirSync(dirname(targetConfigToml), { recursive: true });
  const tmp = `${targetConfigToml}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, output, { mode: 0o600 });
    renameSync(tmp, targetConfigToml);
  } finally {
    if (existsSync(tmp)) try { unlinkSync(tmp); } catch {}
  }

  return {
    merged: mcpSections.length,
    sections: mcpSections.map((s) => normalizeSectionKey(s.header)),
  };
}

/**
 * Link shared non-credential configuration (skills/plugins/projects/prompts/rules, CLAUDE.md/settings.json/AGENTS.md)
 * from the primary user CLI directory into an isolated profile directory, plus safe MCP-only sync.
 */
export function linkSharedCliConfig(opts: {
  agent: string;
  profileDir: string;
  userHome?: string;
  primaryDir?: string;
  syncMcp?: boolean;
}): LinkSharedConfigResult {
  const kind = normalizeCliKind(opts.agent);
  if (!kind) throw new Error(`Unsupported CLI kind for shared config linking: ${opts.agent}`);
  const userHome = opts.userHome ?? process.env.CRANE_USER_HOME ?? homedir();
  const primaryDir = opts.primaryDir ?? primaryCliConfigDir(kind, userHome);
  const profileDir = resolve(opts.profileDir);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  const items: LinkItemResult[] = [];
  if (primaryDir) {
    for (const dirName of SHARED_DIRS[kind]) {
      items.push(linkDirectory(join(primaryDir, dirName), join(profileDir, dirName), dirName));
    }
    for (const fileName of SHARED_FILES[kind]) {
      items.push(sharedFileCarriesCredentials(kind, fileName, join(primaryDir, fileName)) ? { name: fileName, kind: "file", status: "skipped_credential", source: join(primaryDir, fileName), target: join(profileDir, fileName) } : linkFileWithFallback(join(primaryDir, fileName), join(profileDir, fileName), fileName));
    }
  }

  let claudeMcp: SyncClaudeMcpResult | undefined;
  let codexMcp: SyncCodexMcpResult | undefined;
  if (opts.syncMcp !== false) {
    if (kind === "claude-code") {
      claudeMcp = syncClaudeMcpServers(join(userHome, ".claude.json"), join(profileDir, ".claude.json"));
    } else if (kind === "codex" && primaryDir) {
      codexMcp = syncCodexMcpConfig(join(primaryDir, "config.toml"), join(profileDir, "config.toml"));
    }
  }

  return {
    agent: kind,
    primaryDir,
    profileDir,
    items,
    ...(claudeMcp ? { claudeMcp } : {}),
    ...(codexMcp ? { codexMcp } : {}),
  };
}

/**
 * Provision an isolated CLI profile directory and return the exact isolated env/args.
 * Strictly never overrides HOME or USERPROFILE (preserving OS Keychain / Credential Manager).
 */
export function provisionCliProfile(opts: ProvisionCliProfileOptions): ProvisionCliProfileResult {
  const kind = normalizeCliKind(opts.agent);
  if (!kind) throw new Error(`Unsupported CLI agent for profile provisioning: ${opts.agent}`);
  if (!SAFE_ID_RE.test(opts.instanceId)) {
    throw new Error(`Invalid instanceId "${opts.instanceId}": must be 1-64 alphanumeric/-/_ characters`);
  }
  const userHome = opts.userHome ?? process.env.CRANE_USER_HOME ?? homedir();
  const profilesRoot = resolve(opts.home, "profiles", kind);
  let profileDir: string;
  if (opts.profileDir !== undefined) {
    if (!opts.profileDir.trim() || UNSAFE_PATH_CHARS.test(opts.profileDir)) {
      throw new Error("profileDir must be a valid path without quotes, $, %, or NUL");
    }
    const expanded = opts.profileDir.replace(/^~(?=$|[\\/])/, () => userHome);
    profileDir = isAbsolute(expanded) ? resolve(expanded) : resolve(profilesRoot, expanded);
    if (!isAbsolute(expanded)) {
      const rel = relative(profilesRoot, profileDir);
      if (!rel || rel === ".." || rel.startsWith(".." + sep)) {
        throw new Error(`profileDir escapes profiles directory: ${opts.profileDir}`);
      }
    }
  } else {
    profileDir = join(profilesRoot, opts.instanceId);
  }

  mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  let linked: LinkSharedConfigResult | undefined;
  if (opts.sharedFromPrimary !== false) {
    linked = linkSharedCliConfig({
      agent: kind,
      profileDir,
      userHome,
      syncMcp: opts.syncMcp,
    });
  }

  const envVar = CLI_ENV_VARS[kind];
  const env: Record<string, string> = envVar ? { [envVar]: profileDir } : {};
  const args = kind === "antigravity"
    ? ["acp", "--gemini-dir", profileDir, "--app-data-dir", "antigravity-acp"]
    : [];

  return {
    agent: kind,
    instanceId: opts.instanceId,
    profileDir,
    env,
    args,
    ...(linked ? { linked } : {}),
  };
}

function readT3BinaryInfo(t3Dir: string): { binaryPath?: string; binaryVersion?: string } {
  const toolsDir = join(t3Dir, "tools", "antigravity-acp");
  const binaryPath = resolveAntigravityBinary({ craneHome: join(t3Dir, "__none__"), t3Dir, env: {} });
  let binaryVersion: string | undefined;
  if (binaryPath) {
    const ic = join(dirname(binaryPath), ".install-complete.json");
    if (existsSync(ic)) {
      try {
        const meta = JSON.parse(readFileSync(ic, "utf8"));
        if (typeof meta?.version === "string" && meta.version.trim()) binaryVersion = meta.version.trim();
      } catch {}
    }
  } else if (existsSync(toolsDir)) {
    try {
      for (const plat of readdirSync(toolsDir, { withFileTypes: true })) {
        if (!plat.isDirectory()) continue;
        const ic = join(toolsDir, plat.name, ".install-complete.json");
        if (existsSync(ic)) {
          const meta = JSON.parse(readFileSync(ic, "utf8"));
          if (typeof meta?.version === "string") { binaryVersion = meta.version; break; }
        }
      }
    } catch {}
  }
  return { binaryPath, binaryVersion };
}

/**
 * Read-only scan of ~/.t3/userdata/settings.json & ~/.t3/tools/antigravity-acp/.
 * Never reads or returns credential/token contents; only inspects presence and directory paths.
 */
export function discoverExistingT3AntigravityInstances(opts: { t3Dir?: string; userHome?: string } = {}): T3AntigravityDiscovery {
  const userHome = opts.userHome ?? process.env.CRANE_USER_HOME ?? homedir();
  const t3Dir = resolve(opts.t3Dir ?? join(userHome, ".t3"));
  const settingsPath = join(t3Dir, "userdata", "settings.json");
  const { binaryPath, binaryVersion } = readT3BinaryInfo(t3Dir);
  const instances: DiscoveredT3AntigravityInstance[] = [];

  if (!existsSync(settingsPath)) {
    return { t3Dir, settingsPath, binaryPath, binaryVersion, instances };
  }

  let settings: any;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return { t3Dir, settingsPath, binaryPath, binaryVersion, instances };
  }

  const rawMap = isPlainObject(settings?.providerInstances) ? settings.providerInstances : {};
  for (const [id, entry] of Object.entries<any>(rawMap)) {
    if (!isPlainObject(entry)) continue;
    const isAntigravity = entry.driver === "antigravity" || id === "antigravity" || id.startsWith("antigravity-");
    if (!isAntigravity) continue;
    const cfg = isPlainObject(entry.config) ? entry.config : {};
    const explicitDir = typeof cfg.geminiDir === "string" && cfg.geminiDir.trim()
      ? cfg.geminiDir.trim()
      : typeof cfg.profileDir === "string" && cfg.profileDir.trim()
        ? cfg.profileDir.trim()
        : undefined;
    const hash = createHash("sha256").update(id).digest("hex");
    const profileDir = explicitDir
      ? resolve(explicitDir.replace(/^~(?=$|[\\/])/, () => userHome))
      : join(t3Dir, "userdata", "providers", "antigravity", hash);
    const profileExists = existsSync(profileDir);
    const hasAuthArtifact = profileExists && (
      existsSync(join(profileDir, "antigravity-acp", "antigravity-oauth-token"))
      || existsSync(join(profileDir, "antigravity-oauth-token"))
    );
    const displayName = typeof entry.displayName === "string" && entry.displayName.trim()
      ? entry.displayName.trim().slice(0, 80)
      : id;
    instances.push({
      id,
      displayName,
      enabled: entry.enabled !== false,
      ...(typeof cfg.authMethod === "string" && cfg.authMethod.trim() ? { authMethod: cfg.authMethod.trim().slice(0, 60) } : {}),
      profileDir,
      profileExists,
      hasAuthArtifact,
      ...(binaryPath ? { binaryPath } : {}),
    });
  }

  return { t3Dir, settingsPath, binaryPath, binaryVersion, instances };
}

export interface DiscoveredMagpieProvider {
  id: string;
  name: string;
  preset?: string;
  baseUrl: string;
  protocol: "openai" | "anthropic" | "openai-responses";
  models: string[];
  defaultModel?: string;
  enabled: boolean;
  keyCount: number;
  hasKey: boolean;
  /** Present only when `includeSecrets: true` is passed internally during import. */
  keys?: Array<{ key: string; name?: string }>;
}

export interface DiscoveredMagpiePluginProvider {
  id: string;
  pluginId: string;
  name: string;
  packageName: string;
  installDir: string;
  entryPath: string;
  baseUrl: string;
  wireProtocol: "openai" | "anthropic" | "openai-responses";
  models: string[];
  defaultModel?: string;
  supportsCheckIn: boolean;
  supportsQuotaProbe: boolean;
  accountCount: number;
  accounts: Array<{
    key: string;
    label: string;
    plan?: string;
    fp: string;
    /** Present only when `includeSecrets: true` is passed internally during import. */
    credentials?: Record<string, unknown>;
  }>;
}

export interface MagpieProvidersDiscovery {
  magpieDir: string;
  providersPath: string | null;
  providers: DiscoveredMagpieProvider[];
  pluginProviders?: DiscoveredMagpiePluginProvider[];
}

function magpieConfigDirectories(userHome = process.env.CRANE_USER_HOME ?? homedir()): string[] {
  return [
    process.env.CRANE_MAGPIE_CONFIG_DIR,
    process.env.CRANE_MAGPIE_DATA_DIR,
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : undefined,
    join(userHome, ".config", "magpie"),
    process.env.APPDATA ? join(process.env.APPDATA, "magpie") : undefined,
    join(userHome, "Library", "Application Support", "magpie"),
  ].filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((dir) => resolve(dir));
}

function resolveMagpieDir(opts: { magpieDir?: string; userHome?: string } = {}): string {
  if (opts.magpieDir?.trim()) return resolve(opts.magpieDir);
  const candidates = magpieConfigDirectories(opts.userHome);
  for (const resolvedDir of candidates) {
    if (existsSync(join(resolvedDir, "providers.json")) || existsSync(join(resolvedDir, "config.json")) || existsSync(join(resolvedDir, "plugin-auth.json"))) {
      return resolvedDir;
    }
  }
  return candidates[0];
}

/**
 * The port Magpie's local gateway listens on, from `<magpieDir>/gateway.json` (`addr` such as `127.0.0.1:4555`,
 * `[::1]:4555`, `:4555` or `http://localhost:4555/v1`; `port` also accepted). Undefined when unset or unreadable;
 * callers always skip the default 3425 as well.
 */
export function readMagpieGatewayPort(magpieDir: string): string | undefined {
  let config: any;
  try { config = JSON.parse(readFileSync(join(magpieDir, "gateway.json"), "utf8")); } catch { return undefined; }
  if (!isPlainObject(config)) return undefined;
  const valid = (p: string | undefined) => (p && Number(p) >= 1 && Number(p) <= 65535 ? String(Number(p)) : undefined);
  if (typeof config.port === "number" || (typeof config.port === "string" && /^\d{1,5}$/.test(config.port.trim()))) {
    const p = valid(String(config.port).trim());
    if (p) return p;
  }
  if (typeof config.addr !== "string") return undefined;
  const addr = config.addr.trim();
  if (/^https?:\/\//i.test(addr)) {
    try { return valid(new URL(addr).port); } catch { return undefined; }
  }
  return valid(/:(\d{1,5})$/.exec(addr)?.[1]);
}

export const MAGPIE_GATEWAY_DISABLED = "Crane 不连接 Magpie 网关。请配置直连渠道或原生订阅。";

export function isLocalMagpieGateway(baseUrl: string | undefined, userHome?: string): boolean {
  if (!baseUrl) return false;
  const url = URL.parse(baseUrl);
  return Boolean(url && isMagpieLoopbackGateway(url, (port) =>
    magpieConfigDirectories(userHome).some((directory) => readMagpieGatewayPort(directory) === port),
  ));
}

/**
 * Discover OpenCode / Magpie OAuth plugin accounts (`plugin-providers.json` + `plugin-auth.json` + local `plugins/node_modules`)
 * so Crane can migrate and run them 100% natively in Crane's own `PluginHost` + `AccountPool` without Magpie!
 */
export function discoverMagpiePluginAccounts(
  opts: { magpieDir?: string; userHome?: string; includeSecrets?: boolean; gatewayPort?: string } = {},
): DiscoveredMagpiePluginProvider[] {
  const chosenDir = resolveMagpieDir(opts);
  const gatewayPort = opts.gatewayPort ?? readMagpieGatewayPort(chosenDir);
  const ppFile = join(chosenDir, "plugin-providers.json");
  const authFile = join(chosenDir, "plugin-auth.json");
  if (!existsSync(ppFile) || !existsSync(authFile)) return [];

  let ppRaw: any, authRaw: any, loginsRaw: any = {};
  try {
    ppRaw = JSON.parse(readFileSync(ppFile, "utf8"));
    authRaw = JSON.parse(readFileSync(authFile, "utf8"));
  } catch {
    return [];
  }
  const loginsFile = join(chosenDir, "logins.json");
  if (existsSync(loginsFile)) {
    try { loginsRaw = JSON.parse(readFileSync(loginsFile, "utf8")); } catch {}
  }
  if (!isPlainObject(authRaw)) return [];

  const loginsList: any[] = Array.isArray(loginsRaw)
    ? loginsRaw
    : isPlainObject(loginsRaw)
      ? Object.values(loginsRaw)
      : [];
  const ppList: any[] = Array.isArray(ppRaw) ? ppRaw : isPlainObject(ppRaw) ? Object.values(ppRaw) : [];
  const nodeModulesDir = join(chosenDir, "plugins", "node_modules");
  const out: DiscoveredMagpiePluginProvider[] = [];

  for (const entry of ppList) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id.trim()) continue;
    const provId = entry.id.trim();
    // `agy-cli` is already natively executed via Crane's `antigravity-acp` CLI instances; Google internal `antigravity` uses non-OpenAI/Anthropic CloudCode wire
    if (provId === "agy-cli") continue;
    const npmDriver = String(entry.npm ?? "").trim();
    if (npmDriver === "@ai-sdk/google") continue;

    // Parse npm package name from `spec` (e.g. `@magpie-community/opencode-minimax-auth@latest` -> `@magpie-community/opencode-minimax-auth`)
    const rawSpec = String(entry.spec ?? "").trim();
    if (!rawSpec) continue;
    const atIdx = rawSpec.startsWith("@") ? rawSpec.indexOf("@", 1) : rawSpec.indexOf("@");
    const pkgName = (atIdx > 0 ? rawSpec.slice(0, atIdx) : rawSpec).trim();
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkgName)) continue;

    const pkgDir = join(nodeModulesDir, ...pkgName.split("/"));
    const pkgJsonPath = join(pkgDir, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    let entryRel = "index.mjs";
    try {
      const pj = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      entryRel = String(pj.main || (typeof pj.exports === "string" ? pj.exports : pj.exports?.["."]) || "index.mjs");
    } catch {}
    const entryPath = resolve(pkgDir, entryRel);
    if (!existsSync(entryPath)) continue;

    // Match signed-in credentials in `plugin-auth.json` (`<provId>` or `<provId>#<accountTag>`)
    const matchedAuthEntries = Object.entries(authRaw).filter(
      ([k, v]) => (k === provId || k.startsWith(`${provId}#`)) && isPlainObject(v),
    );
    if (!matchedAuthEntries.length) continue;

    const rawApi = typeof entry.api === "string" && entry.api.trim() ? entry.api.trim() : "";
    if (!rawApi) continue;
    let validApi: URL;
    try { validApi = new URL(rawApi); } catch { continue; }
    if (validApi.protocol !== "http:" && validApi.protocol !== "https:") continue;
    // Never import a plugin endpoint that is Magpie's own loopback gateway: Crane must not route through Magpie.
    if (isMagpieLoopbackGateway(validApi, gatewayPort)) continue;
    validApi.username = "";
    validApi.password = "";

    const wireProtocol: "openai" | "anthropic" | "openai-responses" =
      npmDriver.includes("anthropic")
        ? "anthropic"
        : npmDriver === "@ai-sdk/openai"
          ? "openai-responses"
          : "openai";

    const models: string[] = [];
    if (Array.isArray(entry.models)) {
      for (const m of entry.models) {
        const mid = typeof m === "string" ? m.trim() : typeof m?.id === "string" ? m.id.trim() : "";
        if (mid && !models.includes(mid)) models.push(mid);
      }
    }
    if (!models.length) continue;

    const loginMetaFor = (authKey: string, idx: number) => {
      const candidates = loginsList.filter((l) => isPlainObject(l) && l.agent === `plugin:${provId}`);
      return candidates.find((l) => typeof l.auth === "string" && l.auth === authKey) ?? candidates[idx];
    };

    const accounts = matchedAuthEntries.map(([authKey, credsObj], idx) => {
      const loginMeta = loginMetaFor(authKey, idx);
      const suffix = authKey.includes("#") ? authKey.split("#")[1]?.slice(-6) : "";
      const plan = typeof (credsObj as any).plan === "string"
        ? (credsObj as any).plan
        : typeof loginMeta?.plan === "string"
          ? loginMeta.plan
          : undefined;
      const label = `${String(entry.name || provId).trim()}${ matchedAuthEntries.length > 1 ? ` #${idx + 1}` : "" }${suffix ? ` (${suffix})` : ""}`;
      const fp = createHash("sha256")
        .update(`${provId}:${authKey}:${String((credsObj as any).accountId ?? (credsObj as any).uid ?? (credsObj as any).refresh ?? idx)}`)
        .digest("hex")
        .slice(0, 16);
      return {
        key: authKey,
        label,
        ...(plan ? { plan } : {}),
        fp,
        ...(opts.includeSecrets ? { credentials: credsObj as Record<string, unknown> } : {}),
      };
    });

    out.push({
      id: provId,
      pluginId: `magpie-oauth-${provId}`,
      name: String(entry.name || provId).trim(),
      packageName: pkgName,
      installDir: pkgDir,
      entryPath,
      baseUrl: validApi.toString().replace(/\/+$/, ""),
      wireProtocol,
      models: models.slice(0, 300),
      defaultModel: models[0],
      supportsCheckIn: Boolean(entry.checkin),
      supportsQuotaProbe: Boolean(entry.usage),
      accountCount: accounts.length,
      accounts,
    });
  }

  return out;
}

/**
 * Read-only discovery of local `~/.config/magpie/providers.json` + OAuth plugin accounts.
 * Never imports or proxies through Magpie's `:3425` local gateway — Crane uses its own native pool & gateway!
 * Redacts all raw API keys/credentials by default unless `includeSecrets: true` is requested for vault import.
 */
export function discoverMagpieProviders(
  opts: { magpieDir?: string; userHome?: string; includeSecrets?: boolean } = {},
): MagpieProvidersDiscovery {
  const chosenDir = resolveMagpieDir(opts);
  const gatewayPort = readMagpieGatewayPort(chosenDir);
  let foundFile: string | null = null;
  for (const fname of ["providers.json", "config.json"]) {
    const p = join(chosenDir, fname);
    if (existsSync(p)) {
      foundFile = p;
      break;
    }
  }

  const pluginProviders = discoverMagpiePluginAccounts({ ...opts, gatewayPort });
  if (!foundFile) {
    return { magpieDir: chosenDir, providersPath: null, providers: [], pluginProviders };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(foundFile, "utf8"));
  } catch {
    return { magpieDir: chosenDir, providersPath: foundFile, providers: [], pluginProviders };
  }

  const rawEntries: Array<[string, any]> = [];
  if (Array.isArray(parsed)) {
    parsed.forEach((item, idx) => rawEntries.push([String(item?.id ?? item?.name ?? `magpie-${idx + 1}`), item]));
  } else if (isPlainObject(parsed)) {
    const container = parsed.providers ?? parsed.channels ?? parsed;
    if (Array.isArray(container)) {
      container.forEach((item, idx) => rawEntries.push([String(item?.id ?? item?.name ?? `magpie-${idx + 1}`), item]));
    } else if (isPlainObject(container)) {
      for (const [k, v] of Object.entries(container)) {
        if (isPlainObject(v)) rawEntries.push([k, v]);
      }
    }
  }

  const providers: DiscoveredMagpieProvider[] = [];

  for (const [fallbackId, item] of rawEntries) {
    if (!isPlainObject(item)) continue;
    if (item.off === true || item.disabled === true || item.enabled === false) continue;

    const id = String(item.id ?? fallbackId).trim().slice(0, 60) || fallbackId;
    const presetCandidate = PRESETS[String(item.preset ?? id).toLowerCase()] ?? PRESETS[id.toLowerCase()];

    const modelsRaw = Array.isArray(item.models)
      ? item.models.map((m: any) => (typeof m === "string" ? m.trim() : typeof m?.id === "string" ? m.id.trim() : "")).filter(Boolean)
      : [];

    const secretKeys: Array<{ key: string; name?: string }> = [];
    const addKeyCandidate = (val: unknown, name?: unknown) => {
      if (typeof val === "string" && val.trim().length >= 6 && !/\s/.test(val.trim())) {
        secretKeys.push({
          key: val.trim(),
          ...(typeof name === "string" && name.trim() ? { name: name.trim().slice(0, 40) } : {}),
        });
      }
    };
    addKeyCandidate(item.apiKey ?? item.api_key ?? item.key, item.keyName ?? item.alias);
    if (Array.isArray(item.keys)) {
      for (const k of item.keys) {
        if (typeof k === "string") addKeyCandidate(k);
        else if (isPlainObject(k)) addKeyCandidate(k.key ?? k.apiKey ?? k.api_key ?? k.value, k.name ?? k.alias ?? k.label);
      }
    }
    if (Array.isArray(item.api_keys)) {
      for (const k of item.api_keys) {
        if (typeof k === "string") addKeyCandidate(k);
        else if (isPlainObject(k)) addKeyCandidate(k.key ?? k.value, k.name ?? k.alias);
      }
    }

    const baseApiPref = String(item.baseAPI ?? "").toLowerCase();
    const chatUrl = typeof item.chat === "string" ? item.chat.trim() : "";
    const responsesUrl = typeof item.responses === "string" ? item.responses.trim() : "";
    const anthropicUrl = typeof item.anthropic === "string" ? item.anthropic.trim() : "";

    const rawUrl = String(
      item.baseUrl ??
      item.base_url ??
      item.apiBase ??
      item.api_base ??
      item.endpoint ??
      item.url ??
      (chatUrl || (baseApiPref === "anthropic" && anthropicUrl ? anthropicUrl : "") || responsesUrl || anthropicUrl) ??
      "",
    ).trim() || String(presetCandidate?.baseUrl ?? "").trim();

    if (!rawUrl || (!secretKeys.length && !presetCandidate?.keyOptional && !item.baseUrl && !item.base_url && !item.url)) {
      continue;
    }
    let validUrl: URL;
    try { validUrl = new URL(rawUrl); } catch { continue; }
    if (validUrl.protocol !== "http:" && validUrl.protocol !== "https:") continue;
    if (presetCandidate?.id === "magpie" || isMagpieLoopbackGateway(validUrl, gatewayPort)) {
      continue;
    }
    validUrl.username = "";
    validUrl.password = "";
    let cleanUrl = validUrl.toString().replace(/\/+$/, "");

    const rawProto = String(item.protocol ?? item.type ?? item.format ?? presetCandidate?.provider ?? "").toLowerCase();
    const isResponsesOnly = !chatUrl && Boolean(responsesUrl) && baseApiPref === "responses" && id.toLowerCase() !== "openrouter";
    if (isResponsesOnly && validUrl.pathname === "/") {
      cleanUrl = `${cleanUrl}/v1`;
    }
    const protocol: "openai" | "anthropic" | "openai-responses" =
      rawProto.includes("anthropic") || rawProto.includes("claude") || cleanUrl.includes("anthropic.com") || (!chatUrl && !responsesUrl && Boolean(anthropicUrl))
        ? "anthropic"
        : isResponsesOnly || rawProto === "openai-responses"
          ? "openai-responses"
          : "openai";

    const fallbackModelsByPreset: Record<string, string[]> = {
      deepseek: ["deepseek-chat", "deepseek-reasoner"],
      "deepseek-anthropic": ["deepseek-chat", "deepseek-reasoner"],
      "kimi-cn": ["kimi-k2-0905-preview"],
      "kimi-intl": ["kimi-k2-0905-preview"],
      xai: ["grok-3-mini"],
      openai: ["gpt-4.1-mini"],
      anthropic: ["claude-sonnet-4-5"],
    };
    const resolvedPreset = typeof item.preset === "string" && item.preset.trim()
      ? item.preset.trim()
      : presetCandidate?.id;
    const effectiveModels = modelsRaw.length
      ? modelsRaw.slice(0, 300)
      : (resolvedPreset ? fallbackModelsByPreset[resolvedPreset] ?? [] : []);
    const defaultModel = typeof (item.defaultModel ?? item.default_model ?? item.model) === "string"
      ? String(item.defaultModel ?? item.default_model ?? item.model).trim() || undefined
      : effectiveModels[0];

    const name = String(item.name || item.label || presetCandidate?.label || id).trim().slice(0, 60) || id;
    providers.push({
      id,
      name,
      ...(resolvedPreset ? { preset: resolvedPreset } : {}),
      baseUrl: cleanUrl,
      protocol,
      models: effectiveModels,
      ...(defaultModel ? { defaultModel } : {}),
      enabled: true,
      keyCount: secretKeys.length,
      hasKey: secretKeys.length > 0,
      ...(opts.includeSecrets ? { keys: secretKeys } : {}),
    });
  }

  return { magpieDir: chosenDir, providersPath: foundFile, providers, pluginProviders };
}
