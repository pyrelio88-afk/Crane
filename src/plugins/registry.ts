import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { CRANE_USER_AGENT } from "../version.ts";

export type PluginKind = "provider-auth" | "acp-agent" | "mcp-server" | "skill-pack" | "gw-middleware";
export const PLUGIN_KINDS: readonly PluginKind[] = [
  "provider-auth",
  "acp-agent",
  "mcp-server",
  "skill-pack",
  "gw-middleware",
];

export type PluginRiskStatus = "active" | "deprecated" | "withdrawn";

export interface AcpBinaryTarget {
  archive: string;
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
  sha256?: string;
}

export interface AcpPackageTarget {
  package: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpDistribution {
  binary?: Record<string, AcpBinaryTarget>;
  npx?: AcpPackageTarget;
  uvx?: AcpPackageTarget;
}

export type PluginSourceSpec =
  | { type: "npm"; packageName: string; registryUrl?: string; version?: string; integrity?: string }
  | { type: "acp-registry"; agentId: string; version?: string; distribution?: AcpDistribution }
  | { type: "github"; repo: string; commit: string; sha256: string; subpath?: string; archiveUrl?: string }
  | { type: "local"; path: string }
  | { type: "builtin"; driver?: string };

export interface CatalogPlugin {
  id: string;
  kind: PluginKind;
  name: string;
  description: string;
  version: string;
  author?: string;
  vendor?: string;
  homepage?: string;
  source: PluginSourceSpec;
  riskStatus: PluginRiskStatus;
  riskNotice?: string;
  replacementPluginId?: string;
  replacementNativeAgent?: string;
  permissions?: {
    egressAllow?: string[];
    envVars?: string[];
  };
  tags?: string[];
  curated?: boolean;
  supportsCheckIn?: boolean;
  supportsWarmup?: boolean;
  supportsQuotaProbe?: boolean;
}

export interface InstalledPlugin {
  id: string;
  kind: PluginKind;
  name: string;
  version: string;
  enabled: boolean;
  installDir: string;
  entryPath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  source: PluginSourceSpec;
  integrity?: string;
  riskStatus: PluginRiskStatus;
  riskNotice?: string;
  replacementPluginId?: string;
  replacementNativeAgent?: string;
  egressAllow: string[];
  agents: string[];
  supportsCheckIn?: boolean;
  supportsWarmup?: boolean;
  supportsQuotaProbe?: boolean;
  providerId?: string;
  wireProtocol?: "openai" | "anthropic" | "openai-responses";
  baseUrl?: string;
  models?: string[];
  defaultModel?: string;
  installedAt: number;
  updatedAt: number;
}

interface InstalledStoreFile {
  version: 1;
  plugins: InstalledPlugin[];
}

interface AcpRegistryCacheFile {
  version: 1;
  url: string;
  fetchedAt: number;
  registryVersion?: string;
  items: CatalogPlugin[];
}

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
export const ACP_CACHE_TTL_MS = 6 * 3600_000;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/i;
const SAFE_AGENT_SCOPE_RE = /^(?:\*|[a-z0-9][a-z0-9_-]{0,63})$/i;

export class PluginCircuitBreakerError extends Error {
  readonly status = 409;
  readonly code = "PLUGIN_WITHDRAWN";
  readonly pluginId: string;
  readonly replacementPluginId?: string;
  readonly replacementNativeAgent?: string;
  readonly riskNotice?: string;

  constructor(plugin: Pick<CatalogPlugin, "id" | "riskNotice" | "replacementPluginId" | "replacementNativeAgent">) {
    const guidance = [
      plugin.riskNotice,
      plugin.replacementNativeAgent ? `Use Crane native "${plugin.replacementNativeAgent}" ACP runtime instead.` : undefined,
      plugin.replacementPluginId ? `Recommended replacement plugin: "${plugin.replacementPluginId}".` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    super(`Plugin "${plugin.id}" is withdrawn and cannot be freshly installed.${guidance ? " " + guidance : ""}`);
    this.name = "PluginCircuitBreakerError";
    this.pluginId = plugin.id;
    this.replacementPluginId = plugin.replacementPluginId;
    this.replacementNativeAgent = plugin.replacementNativeAgent;
    this.riskNotice = plugin.riskNotice;
  }
}

export function normalizeEgressList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    let entry = item.trim().toLowerCase();
    if (entry.startsWith("net:")) entry = entry.slice(4).trim();
    if (!entry || /[\s/?#\0]/.test(entry)) continue;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

export function normalizeAgentScopeList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ["*"];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || !SAFE_AGENT_SCOPE_RE.test(s)) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out.length ? out : [];
}

/** Detect musl libc on Linux via Node's process report or dynamic linker paths. */
export function detectIsMusl(opts: { platform?: NodeJS.Platform; report?: any } = {}): boolean {
  const plat = opts.platform ?? process.platform;
  if (plat !== "linux") return false;
  try {
    const rep = opts.report ?? process.report?.getReport?.();
    const glibc = rep?.header?.glibcVersionRuntime;
    if (typeof glibc === "string" && glibc.length > 0) return false;
    if (rep && typeof rep === "object" && rep.header) {
      if (existsSync("/etc/alpine-release")) return true;
      const shared: unknown[] = Array.isArray(rep.sharedObjects) ? rep.sharedObjects : [];
      if (shared.some((s) => typeof s === "string" && /ld-musl-|libc\.musl/i.test(s))) return true;
      return !glibc;
    }
  } catch {}
  return existsSync("/etc/alpine-release");
}

/** Map Node platform/arch/libc tuple to ACP Registry distribution platform key. */
export function resolveAcpPlatform(opts: { platform?: NodeJS.Platform; arch?: string; isMusl?: boolean } = {}): string {
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const musl = opts.isMusl ?? (plat === "linux" ? detectIsMusl({ platform: plat }) : false);

  const osPart = plat === "win32" ? "windows" : plat === "darwin" ? "darwin" : plat === "linux" ? "linux" : String(plat);
  const archPart = arch === "x64" || arch === "x86_64"
    ? "x86_64"
    : arch === "arm64" || arch === "aarch64"
      ? "aarch64"
      : String(arch);
  const libcSuffix = osPart === "linux" && musl ? "-musl" : "";
  return `${osPart}-${archPart}${libcSuffix}`;
}

export type SelectedAcpDistribution =
  | { kind: "binary"; platformKey: string; target: AcpBinaryTarget }
  | { kind: "npx"; target: AcpPackageTarget }
  | { kind: "uvx"; target: AcpPackageTarget };

/** Select the best ACP distribution target for the current (or overridden) OS/arch/libc. */
export function selectAcpDistribution(
  dist: AcpDistribution | undefined,
  opts: { platform?: NodeJS.Platform; arch?: string; isMusl?: boolean } = {},
): SelectedAcpDistribution | null {
  if (!dist || typeof dist !== "object") return null;
  const platformKey = resolveAcpPlatform(opts);
  const binTarget = dist.binary?.[platformKey];
  if (binTarget && typeof binTarget.archive === "string" && typeof binTarget.cmd === "string") {
    return { kind: "binary", platformKey, target: binTarget };
  }
  if (dist.npx && typeof dist.npx.package === "string" && dist.npx.package.trim()) {
    return { kind: "npx", target: dist.npx };
  }
  if (dist.uvx && typeof dist.uvx.package === "string" && dist.uvx.package.trim()) {
    return { kind: "uvx", target: dist.uvx };
  }
  return null;
}

export const CURATED_PLUGINS: CatalogPlugin[] = [
  {
    id: "opencode-kiro-auth",
    kind: "provider-auth",
    name: "Kiro Auth (OpenCode)",
    description: "AWS Kiro subscription authentication & quota plugin via OpenCode Auth Shim.",
    version: "1.0.0",
    vendor: "AWS / Kiro",
    homepage: "https://www.npmjs.com/package/@magpie-community/opencode-kiro-auth",
    source: { type: "npm", packageName: "@magpie-community/opencode-kiro-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.amazonaws.com", "net:*.aws.dev", "net:*.kiro.dev", "net:oidc.*.amazonaws.com"] },
    tags: ["subscription", "kiro", "aws", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-workbuddy-auth",
    kind: "provider-auth",
    name: "WorkBuddy Auth",
    description: "WorkBuddy subscription adapter with quota probe and daily check-in support.",
    version: "1.0.0",
    vendor: "WorkBuddy",
    source: { type: "npm", packageName: "opencode-workbuddy-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.workbuddy.cn", "net:*.workbuddy.ai"] },
    tags: ["subscription", "workbuddy", "opencode"],
    curated: true,
    supportsCheckIn: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-trae-auth",
    kind: "provider-auth",
    name: "Trae Auth (CN / Global)",
    description: "Trae subscription authentication & quota adapter for Crane PluginHost.",
    version: "1.0.0",
    vendor: "Trae",
    source: { type: "npm", packageName: "opencode-trae-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.trae.ai", "net:*.trae.com.cn"] },
    tags: ["subscription", "trae", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-codearts-auth",
    kind: "provider-auth",
    name: "CodeArts Auth",
    description: "Huawei Cloud CodeArts Doer / Snap subscription plugin.",
    version: "1.0.0",
    vendor: "Huawei CodeArts",
    source: { type: "npm", packageName: "opencode-codearts-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.huaweicloud.com", "net:*.myhuaweicloud.com"] },
    tags: ["subscription", "codearts", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-raccoon-auth",
    kind: "provider-auth",
    name: "小浣熊 Raccoon Auth",
    description: "SenseTime Raccoon (代码小浣熊 / 办公小浣熊) subscription auth adapter.",
    version: "1.0.0",
    vendor: "SenseTime",
    source: { type: "npm", packageName: "opencode-raccoon-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.sensetime.com", "net:*.xiaohuanxiong.com"] },
    tags: ["subscription", "raccoon", "officeace", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-qoder-auth",
    kind: "provider-auth",
    name: "Qoder Auth",
    description: "Qoder subscription authentication plugin (pairs with native Qoder ACP).",
    version: "1.0.0",
    vendor: "Qoder",
    source: { type: "npm", packageName: "opencode-qoder-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.qoder.com", "net:*.qoder.ai"] },
    tags: ["subscription", "qoder", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-minimax-auth",
    kind: "provider-auth",
    name: "MiniMax Code Auth",
    description: "MiniMax M Plan / Coding subscription auth & quota plugin.",
    version: "1.0.0",
    vendor: "MiniMax",
    source: { type: "npm", packageName: "opencode-minimax-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.minimax.io", "net:*.minimaxi.com"] },
    tags: ["subscription", "minimax", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
    supportsWarmup: true,
  },
  {
    id: "opencode-cursor-auth",
    kind: "provider-auth",
    name: "Cursor Auth",
    description: "Cursor subscription authentication adapter.",
    version: "1.0.0",
    vendor: "Cursor",
    source: { type: "npm", packageName: "opencode-cursor-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.cursor.sh", "net:*.cursor.com"] },
    tags: ["subscription", "cursor", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-zed-auth",
    kind: "provider-auth",
    name: "Zed Auth",
    description: "Zed AI subscription authentication adapter.",
    version: "1.0.0",
    vendor: "Zed",
    source: { type: "npm", packageName: "opencode-zed-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.zed.dev"] },
    tags: ["subscription", "zed", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-factory-auth",
    kind: "provider-auth",
    name: "Factory Auth",
    description: "Factory Droid subscription authentication adapter.",
    version: "1.0.0",
    vendor: "Factory",
    source: { type: "npm", packageName: "opencode-factory-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.factory.ai"] },
    tags: ["subscription", "factory", "opencode"],
    curated: true,
    supportsQuotaProbe: true,
  },
  {
    id: "opencode-grok-auth",
    kind: "provider-auth",
    name: "Grok Auth",
    description: "xAI Grok subscription authentication adapter.",
    version: "1.0.0",
    vendor: "xAI",
    source: { type: "npm", packageName: "opencode-grok-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.x.ai", "net:*.grok.com"] },
    tags: ["subscription", "grok", "opencode"],
    curated: true,
  },
  {
    id: "opencode-mimo-auth",
    kind: "provider-auth",
    name: "Xiaomi MiMo Auth",
    description: "Xiaomi MiMo Token Plan / subscription authentication adapter.",
    version: "1.0.0",
    vendor: "Xiaomi",
    source: { type: "npm", packageName: "opencode-mimo-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.xiaomimimo.com", "net:*.mi.com"] },
    tags: ["subscription", "mimo", "opencode"],
    curated: true,
  },
  {
    id: "opencode-devin-auth",
    kind: "provider-auth",
    name: "Devin Auth",
    description: "Cognition Devin subscription authentication adapter.",
    version: "1.0.0",
    vendor: "Cognition",
    source: { type: "npm", packageName: "opencode-devin-auth" },
    riskStatus: "active",
    permissions: { egressAllow: ["net:*.devin.ai", "net:*.cognition.ai"] },
    tags: ["subscription", "devin", "opencode"],
    curated: true,
  },
  {
    id: "opencode-antigravity-auth",
    kind: "provider-auth",
    name: "Antigravity Unofficial OAuth (Withdrawn)",
    description: "Legacy third-party Antigravity OAuth plugin.",
    version: "0.9.0",
    vendor: "Community",
    source: { type: "npm", packageName: "opencode-antigravity-auth" },
    riskStatus: "withdrawn",
    riskNotice: "第三方非官方 Antigravity OAuth 插件已下架存在封号风险，请改用 Crane 原生 Google Antigravity ACP（agy acp --gemini-dir）。",
    replacementPluginId: "antigravity-acp",
    replacementNativeAgent: "antigravity",
    permissions: { egressAllow: [] },
    tags: ["withdrawn", "antigravity"],
    curated: true,
  },
  {
    id: "antigravity-acp",
    kind: "acp-agent",
    name: "Google Antigravity ACP",
    description: "Official Google Antigravity ACP runtime (agy acp) with --gemini-dir multi-account isolation.",
    version: "1.5.15",
    vendor: "Google",
    homepage: "https://antigravity.google",
    source: { type: "builtin", driver: "antigravity" },
    riskStatus: "active",
    tags: ["acp", "antigravity", "native"],
    curated: true,
  },
  {
    id: "claude-agent-acp",
    kind: "acp-agent",
    name: "Claude Agent (ACP)",
    description: "Official Anthropic Claude Code ACP adapter (@agentclientprotocol/claude-agent-acp).",
    version: "0.108.0",
    vendor: "Anthropic / ACP",
    homepage: "https://github.com/agentclientprotocol/claude-agent-acp",
    source: {
      type: "acp-registry",
      agentId: "claude-agent-acp",
      version: "0.108.0",
      distribution: { npx: { package: "@agentclientprotocol/claude-agent-acp@0.108.0" } },
    },
    riskStatus: "active",
    tags: ["acp", "claude", "anthropic"],
    curated: true,
  },
  {
    id: "codex-acp",
    kind: "acp-agent",
    name: "Codex (ACP)",
    description: "Official OpenAI Codex ACP adapter (@agentclientprotocol/codex-acp).",
    version: "0.9.0",
    vendor: "OpenAI / ACP",
    homepage: "https://github.com/agentclientprotocol/codex-acp",
    source: {
      type: "acp-registry",
      agentId: "codex-acp",
      version: "0.9.0",
      distribution: { npx: { package: "@agentclientprotocol/codex-acp" } },
    },
    riskStatus: "active",
    tags: ["acp", "codex", "openai"],
    curated: true,
  },
  {
    id: "mcp-filesystem",
    kind: "mcp-server",
    name: "MCP Filesystem Server",
    description: "Model Context Protocol filesystem server scoped per Agent/Bot.",
    version: "2026.1.0",
    vendor: "Model Context Protocol",
    source: { type: "npm", packageName: "@modelcontextprotocol/server-filesystem" },
    riskStatus: "active",
    tags: ["mcp", "filesystem"],
    curated: true,
  },
  {
    id: "agent-skills-starter",
    kind: "skill-pack",
    name: "Agent Skills Starter Pack",
    description: "Curated SKILL.md pack adhering to agentskills.io specification.",
    version: "1.0.0",
    vendor: "Crane",
    source: { type: "builtin", driver: "skill-pack" },
    riskStatus: "active",
    tags: ["skills", "library"],
    curated: true,
  },
  {
    id: "crane-privacy-audit-mw",
    kind: "gw-middleware",
    name: "Gateway Privacy Audit Middleware",
    description: "Pluggable request/response audit & header hygiene middleware for Crane Local Gateway.",
    version: "1.0.0",
    vendor: "Crane",
    source: { type: "builtin", driver: "gw-middleware" },
    riskStatus: "active",
    permissions: { egressAllow: [] },
    tags: ["gateway", "middleware", "privacy"],
    curated: true,
  },
];

function isPlainObject(v: unknown): v is Record<string, any> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function parseAcpRegistryAgent(raw: any): CatalogPlugin | null {
  if (!isPlainObject(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  const id = raw.id.trim();
  const distRaw = isPlainObject(raw.distribution) ? raw.distribution : {};
  const distribution: AcpDistribution = {};

  if (isPlainObject(distRaw.binary)) {
    const binary: Record<string, AcpBinaryTarget> = {};
    for (const [plat, entry] of Object.entries<any>(distRaw.binary)) {
      if (!isPlainObject(entry) || typeof entry.archive !== "string" || typeof entry.cmd !== "string") continue;
      binary[plat] = {
        archive: entry.archive,
        cmd: entry.cmd,
        ...(Array.isArray(entry.args) ? { args: entry.args.filter((a: any) => typeof a === "string") } : {}),
        ...(isPlainObject(entry.env)
          ? { env: Object.fromEntries(Object.entries(entry.env).filter(([, v]) => typeof v === "string")) as Record<string, string> }
          : {}),
        ...(typeof entry.sha256 === "string" && entry.sha256.trim() ? { sha256: entry.sha256.trim() } : {}),
      };
    }
    if (Object.keys(binary).length) distribution.binary = binary;
  }

  for (const pkgKind of ["npx", "uvx"] as const) {
    const entry = distRaw[pkgKind];
    if (isPlainObject(entry) && typeof entry.package === "string" && entry.package.trim()) {
      distribution[pkgKind] = {
        package: entry.package.trim(),
        ...(Array.isArray(entry.args) ? { args: entry.args.filter((a: any) => typeof a === "string") } : {}),
        ...(isPlainObject(entry.env)
          ? { env: Object.fromEntries(Object.entries(entry.env).filter(([, v]) => typeof v === "string")) as Record<string, string> }
          : {}),
      };
    }
  }

  const version = typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "0.0.0";
  const riskStatus: PluginRiskStatus = raw.riskStatus === "withdrawn" || raw.riskStatus === "deprecated" ? raw.riskStatus : "active";

  return {
    id,
    kind: "acp-agent",
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    version,
    ...(typeof raw.repository === "string" ? { homepage: raw.repository } : {}),
    ...(Array.isArray(raw.authors) && typeof raw.authors[0] === "string" ? { vendor: raw.authors[0] } : {}),
    source: {
      type: "acp-registry",
      agentId: id,
      version,
      distribution,
    },
    riskStatus,
    ...(typeof raw.riskNotice === "string" ? { riskNotice: raw.riskNotice } : {}),
    ...(typeof raw.replacementPluginId === "string" ? { replacementPluginId: raw.replacementPluginId } : {}),
    tags: ["acp", "acp-registry"],
    curated: false,
  };
}

export class PluginRegistry {
  home: string;
  pluginsDir: string;
  installedFile: string;
  acpCacheFile: string;
  acpRegistryUrl: string;
  private fetchImpl: typeof fetch;
  private installed = new Map<string, InstalledPlugin>();

  constructor(home: string, opts: { acpRegistryUrl?: string; fetch?: typeof fetch } = {}) {
    this.home = resolve(home);
    this.pluginsDir = join(this.home, "plugins");
    this.installedFile = join(this.pluginsDir, "installed.json");
    this.acpCacheFile = join(this.pluginsDir, "acp-registry-cache.json");
    this.acpRegistryUrl = opts.acpRegistryUrl ?? process.env.CRANE_ACP_REGISTRY_URL ?? ACP_REGISTRY_URL;
    this.fetchImpl = opts.fetch ?? fetch;
    this.loadInstalled();
  }

  private loadInstalled() {
    this.installed.clear();
    if (!existsSync(this.installedFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.installedFile, "utf8"));
      const list: any[] = Array.isArray(raw) ? raw : raw?.version === 1 && Array.isArray(raw.plugins) ? raw.plugins : [];
      for (const item of list) {
        const clean = this.sanitizeInstalled(item);
        if (clean) this.installed.set(clean.id, clean);
      }
      // Migrate bare array legacy shape if encountered.
      if (Array.isArray(raw)) this.saveInstalled();
    } catch {
      // Corrupt store fails closed as empty rather than crashing boot.
    }
  }

  // Relative paths only ever locate plugins: they must stay inside <CRANE_HOME>/plugins/ (RL1 复审 N-5).
  private homeRel(path: string | undefined): string | undefined {
    if (!path || !isAbsolute(path)) return undefined;
    const rel = relative(this.home, path);
    return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && rel.split(sep)[0] === "plugins" ? rel.split(sep).join("/") : undefined;
  }

  private fromHomeRel(rel: unknown): string | undefined {
    if (typeof rel !== "string" || !rel || isAbsolute(rel) || /^[a-z]:/i.test(rel)) return undefined;
    const parts = rel.split(/[\\/]/);
    if (parts.includes("..") || parts[0] !== "plugins" || parts.length < 2) return undefined;
    return join(this.home, ...rel.split("/"));
  }

  private sanitizeInstalled(item: any): InstalledPlugin | null {
    if (!isPlainObject(item) || typeof item.id !== "string" || !SAFE_ID_RE.test(item.id)) return null;
    if (!PLUGIN_KINDS.includes(item.kind)) return null;
    if (typeof item.installDir !== "string" || !item.installDir.trim()) return null;
    const entryPath = this.fromHomeRel(item.entryRel) ?? (typeof item.entryPath === "string" ? item.entryPath : undefined);
    const riskStatus: PluginRiskStatus = item.riskStatus === "withdrawn" || item.riskStatus === "deprecated" ? item.riskStatus : "active";
    return {
      id: item.id,
      kind: item.kind,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id,
      version: typeof item.version === "string" && item.version.trim() ? item.version.trim() : "0.0.0",
      enabled: item.enabled !== false,
      installDir: this.fromHomeRel(item.installRel) ?? item.installDir,
      ...(entryPath !== undefined ? { entryPath } : {}),
      ...(typeof item.command === "string" ? { command: item.command } : {}),
      ...(Array.isArray(item.args) ? { args: item.args.filter((a: any) => typeof a === "string") } : {}),
      ...(isPlainObject(item.env)
        ? { env: Object.fromEntries(Object.entries(item.env).filter(([, v]) => typeof v === "string")) as Record<string, string> }
        : {}),
      source: isPlainObject(item.source) ? (item.source as PluginSourceSpec) : { type: "local", path: item.installDir },
      ...(typeof item.integrity === "string" ? { integrity: item.integrity } : {}),
      riskStatus,
      ...(typeof item.riskNotice === "string" ? { riskNotice: item.riskNotice } : {}),
      ...(typeof item.replacementPluginId === "string" ? { replacementPluginId: item.replacementPluginId } : {}),
      ...(typeof item.replacementNativeAgent === "string" ? { replacementNativeAgent: item.replacementNativeAgent } : {}),
      egressAllow: normalizeEgressList(item.egressAllow),
      agents: Array.isArray(item.agents) ? normalizeAgentScopeList(item.agents) : ["*"],
      ...(item.supportsCheckIn ? { supportsCheckIn: true } : {}),
      ...(item.supportsWarmup ? { supportsWarmup: true } : {}),
      ...(item.supportsQuotaProbe ? { supportsQuotaProbe: true } : {}),
      ...(typeof item.providerId === "string" && item.providerId.trim() ? { providerId: item.providerId.trim() } : {}),
      ...(item.wireProtocol === "openai" || item.wireProtocol === "anthropic" || item.wireProtocol === "openai-responses"
        ? { wireProtocol: item.wireProtocol }
        : {}),
      ...(typeof item.baseUrl === "string" && item.baseUrl.trim() ? { baseUrl: item.baseUrl.trim() } : {}),
      ...(Array.isArray(item.models)
        ? { models: item.models.filter((m: any) => typeof m === "string" && m.trim()).map((m: string) => m.trim()).slice(0, 500) }
        : {}),
      ...(typeof item.defaultModel === "string" && item.defaultModel.trim() ? { defaultModel: item.defaultModel.trim() } : {}),
      installedAt: typeof item.installedAt === "number" ? item.installedAt : Date.now(),
      updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
    };
  }

  private saveInstalled() {
    mkdirSync(this.pluginsDir, { recursive: true, mode: 0o700 });
    const payload: InstalledStoreFile = {
      version: 1,
      // installRel/entryRel (optional, CRANE_HOME-relative) let a moved or copied home find its plugins; absolute paths stay for old readers.
      plugins: [...this.installed.values()].map((p) => {
        const installRel = this.homeRel(p.installDir), entryRel = this.homeRel(p.entryPath);
        return { ...p, ...(installRel ? { installRel } : {}), ...(entryRel ? { entryRel } : {}) };
      }),
    };
    writeJsonAtomic(this.installedFile, payload, 0o600);
  }

  readAcpCache(): AcpRegistryCacheFile | null {
    if (!existsSync(this.acpCacheFile)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.acpCacheFile, "utf8"));
      if (raw?.version !== 1 || !Array.isArray(raw.items)) return null;
      return raw as AcpRegistryCacheFile;
    } catch {
      return null;
    }
  }

  async fetchAcpRegistry(opts: { refresh?: boolean; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<{
    items: CatalogPlugin[];
    cachedAt?: number;
    registryVersion?: string;
    error?: string;
  }> {
    const cached = this.readAcpCache();
    const now = Date.now();
    if (!opts.refresh && cached && cached.url === this.acpRegistryUrl && now - cached.fetchedAt < ACP_CACHE_TTL_MS) {
      return { items: cached.items, cachedAt: cached.fetchedAt, registryVersion: cached.registryVersion };
    }

    const doFetch = opts.fetch ?? this.fetchImpl;
    try {
      const res = await doFetch(this.acpRegistryUrl, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": CRANE_USER_AGENT },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: any = await res.json();
      const rawAgents: any[] = Array.isArray(data?.agents) ? data.agents : Array.isArray(data) ? data : [];
      const items = rawAgents.map(parseAcpRegistryAgent).filter((x): x is CatalogPlugin => !!x);
      const cacheData: AcpRegistryCacheFile = {
        version: 1,
        url: this.acpRegistryUrl,
        fetchedAt: now,
        ...(typeof data?.version === "string" ? { registryVersion: data.version } : {}),
        items,
      };
      mkdirSync(this.pluginsDir, { recursive: true, mode: 0o700 });
      writeJsonAtomic(this.acpCacheFile, cacheData, 0o600);
      return { items, cachedAt: now, registryVersion: cacheData.registryVersion };
    } catch (e: any) {
      if (cached) {
        return {
          items: cached.items,
          cachedAt: cached.fetchedAt,
          registryVersion: cached.registryVersion,
          error: `ACP registry refresh failed (${String(e?.message ?? e)}); using cached index`,
        };
      }
      return {
        items: [],
        error: `ACP registry unavailable: ${String(e?.message ?? e)}`,
      };
    }
  }

  async listCatalog(opts: {
    kind?: PluginKind;
    query?: string;
    refresh?: boolean;
    includeRemoteAcp?: boolean;
    fetch?: typeof fetch;
  } = {}): Promise<{ items: CatalogPlugin[]; acpRegistryError?: string; cachedAt?: number }> {
    const byId = new Map<string, CatalogPlugin>();
    for (const item of CURATED_PLUGINS) byId.set(item.id, structuredClone(item));

    let acpRegistryError: string | undefined;
    let cachedAt: number | undefined;
    if (opts.includeRemoteAcp !== false && (!opts.kind || opts.kind === "acp-agent")) {
      const remote = await this.fetchAcpRegistry({ refresh: opts.refresh, fetch: opts.fetch });
      acpRegistryError = remote.error;
      cachedAt = remote.cachedAt;
      for (const item of remote.items) {
        const prev = byId.get(item.id);
        if (prev) {
          // Merge remote distribution onto curated entry while preserving Crane risk notices.
          byId.set(item.id, {
            ...item,
            ...prev,
            version: item.version !== "0.0.0" ? item.version : prev.version,
            source: item.source,
            riskStatus: prev.riskStatus !== "active" ? prev.riskStatus : item.riskStatus,
          });
        } else {
          byId.set(item.id, item);
        }
      }
    }

    const catalogList = [...byId.values()];
    this.syncRiskNotices(catalogList);

    const needle = opts.query?.trim().toLowerCase();
    const filtered = catalogList.filter((p) => {
      if (opts.kind && p.kind !== opts.kind) return false;
      if (!needle) return true;
      const pkg = p.source.type === "npm" ? p.source.packageName.toLowerCase() : "";
      return (
        p.id.toLowerCase().includes(needle)
        || p.name.toLowerCase().includes(needle)
        || p.description.toLowerCase().includes(needle)
        || pkg.includes(needle)
        || (p.vendor?.toLowerCase().includes(needle) ?? false)
        || (p.tags?.some((t) => t.toLowerCase().includes(needle)) ?? false)
      );
    });

    return {
      items: filtered,
      ...(acpRegistryError ? { acpRegistryError } : {}),
      ...(cachedAt !== undefined ? { cachedAt } : {}),
    };
  }

  async getCatalogItem(idOrPackage: string, opts: { refresh?: boolean; fetch?: typeof fetch } = {}): Promise<CatalogPlugin | undefined> {
    const { items } = await this.listCatalog({ refresh: opts.refresh, fetch: opts.fetch });
    return items.find(
      (p) => p.id === idOrPackage || (p.source.type === "npm" && p.source.packageName === idOrPackage),
    );
  }

  /** Risk circuit breaker: refuse fresh installs of withdrawn plugins while preserving already-installed instances. */
  assertInstallAllowed(plugin: CatalogPlugin): void {
    if (plugin.riskStatus === "withdrawn") {
      throw new PluginCircuitBreakerError(plugin);
    }
  }

  /** Update riskStatus/notices on already-installed plugins without ever deleting or disabling them automatically. */
  syncRiskNotices(catalogItems: CatalogPlugin[]): void {
    const byId = new Map(catalogItems.map((c) => [c.id, c]));
    let dirty = false;
    for (const [id, inst] of this.installed) {
      const cat = byId.get(id);
      if (!cat) continue;
      if (
        inst.riskStatus !== cat.riskStatus
        || inst.riskNotice !== cat.riskNotice
        || inst.replacementPluginId !== cat.replacementPluginId
        || inst.replacementNativeAgent !== cat.replacementNativeAgent
      ) {
        inst.riskStatus = cat.riskStatus;
        inst.riskNotice = cat.riskNotice;
        inst.replacementPluginId = cat.replacementPluginId;
        inst.replacementNativeAgent = cat.replacementNativeAgent;
        dirty = true;
      }
    }
    if (dirty) this.saveInstalled();
  }

  listInstalled(filter?: { kind?: PluginKind; enabledOnly?: boolean; agent?: string }): InstalledPlugin[] {
    const out: InstalledPlugin[] = [];
    for (const p of this.installed.values()) {
      if (filter?.kind && p.kind !== filter.kind) continue;
      if (filter?.enabledOnly && !p.enabled) continue;
      if (filter?.agent && !p.agents.includes("*") && !p.agents.includes(filter.agent)) continue;
      out.push(structuredClone(p));
    }
    return out;
  }

  getInstalled(id: string): InstalledPlugin | undefined {
    const p = this.installed.get(id);
    if (p) return structuredClone(p);
    for (const item of this.installed.values()) {
      if (item.source.type === "npm" && item.source.packageName === id) return structuredClone(item);
    }
    return undefined;
  }

  recordInstall(plugin: InstalledPlugin): InstalledPlugin {
    if (!SAFE_ID_RE.test(plugin.id)) {
      throw Object.assign(new Error(`Invalid plugin id "${plugin.id}"`), { status: 400 });
    }
    const clean = this.sanitizeInstalled(plugin);
    if (!clean) throw Object.assign(new Error("Invalid installed plugin payload"), { status: 400 });
    this.installed.set(clean.id, clean);
    this.saveInstalled();
    return structuredClone(clean);
  }

  toggle(id: string, enabled: boolean): InstalledPlugin {
    const cur = this.installed.get(id);
    if (!cur) throw Object.assign(new Error(`No such installed plugin: ${id}`), { status: 404 });
    if (typeof enabled !== "boolean") throw Object.assign(new Error("enabled must be a boolean"), { status: 400 });
    cur.enabled = enabled;
    cur.updatedAt = Date.now();
    this.saveInstalled();
    return structuredClone(cur);
  }

  setScope(id: string, agents: unknown): InstalledPlugin {
    const cur = this.installed.get(id);
    if (!cur) throw Object.assign(new Error(`No such installed plugin: ${id}`), { status: 404 });
    if (!Array.isArray(agents)) throw Object.assign(new Error("agents must be an array of role/bot ids or \"*\""), { status: 400 });
    for (const a of agents) {
      if (typeof a !== "string" || !SAFE_AGENT_SCOPE_RE.test(a.trim())) {
        throw Object.assign(new Error(`Invalid agent scope entry: ${String(a)}`), { status: 400 });
      }
    }
    cur.agents = normalizeAgentScopeList(agents);
    cur.updatedAt = Date.now();
    this.saveInstalled();
    return structuredClone(cur);
  }

  uninstall(id: string): boolean {
    const cur = this.installed.get(id);
    if (!cur) return false;
    this.installed.delete(id);
    this.saveInstalled();
    const target = resolve(cur.installDir);
    const root = resolve(this.pluginsDir);
    const rel = relative(root, target);
    if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel) && existsSync(target)) {
      try { rmSync(target, { recursive: true, force: true }); } catch {}
    }
    return true;
  }
}
