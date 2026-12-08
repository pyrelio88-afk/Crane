import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { isIP, Socket } from "node:net";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { registerSecret } from "./security/redact.ts";
import { PRESETS } from "./providers/presets.ts";
import { replyTimeoutField } from "./reply-timeout.ts";
import { CONTEXT_WINDOW_MAX, CONTEXT_WINDOW_MIN, isContextWindow } from "./context-window.ts";
import { agentDef, resolveAntigravityBinary } from "./runtimes/catalog.ts";
import { runOnce, startLogin, whichSync } from "./runtimes/external.ts";
import { readSecrets, writeSecrets } from "./security/secret-store.ts";
import { bash as localBashTool, toolsFor } from "./tools/index.ts";
import type { ToolContext, ToolSpec } from "./types.ts";

const execFileAsync = promisify(execFile);

export type BotComputeHostMode = "local" | "vps" | "instabox";
export type BotRuntimeMode = "chat" | "agent";
/** pool (iter-1203 P0-3): a channel / key / model of the Code pool that the user opened to this Bot (VaultProvider.botAllow). */
export type BotCredentialSource = "none" | "subscription-cli" | "bot-api" | "pool";
export type BotCliProfileMode = "inherit" | "isolated";
export type BotSubscriptionAgent =
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "antigravity"
  | "copilot"
  | "opencode";

export interface BotComputeHost {
  mode: BotComputeHostMode;
  label?: string;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  gatewayUrl?: string;
  instaboxSessionHint?: string;
}

export interface BotRuntimeBinding {
  mode: BotRuntimeMode;
  credentialSource: BotCredentialSource;
  subscriptionAgent?: BotSubscriptionAgent;
  /** "inherit" (the machine's default login) is Code's since the unified pool: kept on old bindings only, refused at run time. */
  cliProfileMode?: BotCliProfileMode;
  /** 统一号池 S4: the Bot-only CLI account (ProviderInstance, purpose "bot") this Bot runs on; see bot-cli-accounts.ts. */
  subscriptionInstanceId?: string;
  botApiProvider?: string;
  botApiModel?: string;
  botApiBaseUrl?: string;
  /** BL-16: the Bot API key's model context window in tokens (optional). Unset: guessed from the model name. */
  botApiContextWindow?: number;
  /** QA1 NT-F7 (optional): whole-reply time limit in ms (60 s..4 h). Unset: the default 600 s. */
  botApiReplyTimeoutMs?: number;
  /** credentialSource "pool": the channel (vault provider id), optionally one key / account of it, and the model. */
  poolProvider?: string;
  poolCredential?: string;
  poolModel?: string;
}

export interface BotSubscriptionCliCapability {
  id: BotSubscriptionAgent;
  catalogId: string;
  label: string;
  vendor: string;
  command: string;
  installed: boolean;
  binaryPath?: string;
  installHint?: string;
  loginHint?: string;
}

export interface BotComputeCapabilities {
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  sshAvailable: boolean;
  clis: BotSubscriptionCliCapability[];
  instabox: {
    cliInstalled: boolean;
    binaryPath?: string;
    guideCommand: string;
    specs: string;
  };
}

export interface BotComputeProbeResult {
  ok: boolean;
  mode: BotComputeHostMode;
  reachable: boolean;
  latencyMs?: number;
  summary: string;
  error?: string;
  guideCommand?: string;
  specs?: string;
  details: Record<string, unknown>;
  checkedAt: number;
}

export const BOT_SUBSCRIPTION_AGENTS: readonly BotSubscriptionAgent[] = [
  "claude-code",
  "codex",
  "gemini-cli",
  "antigravity",
  "copilot",
  "opencode",
] as const;

export const INSTABOX_GUIDE_COMMAND = "npx instabox@latest sh";
export const INSTABOX_SPECS_TEXT = "免费 4 vCPU / 8 GB RAM Firecracker 微虚机（持久化 /data）";

const SUBSCRIPTION_AGENT_TO_CATALOG: Record<BotSubscriptionAgent, string> = {
  "claude-code": "claude-code",
  codex: "codex",
  "gemini-cli": "gemini",
  antigravity: "antigravity",
  copilot: "copilot",
  opencode: "opencode",
};

const CONTROL_OR_SHELL_RE = /[\0\r\n\t\s;&|$`<>'"\\(){}[\]*?!~]/;
const HOSTNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;
const SSH_USER_RE = /^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,63}$/;
const HINT_RE = /^[a-zA-Z0-9._:@/-]{1,120}$/;
const BOT_ID_RE = /^[a-zA-Z0-9][\w.-]{0,127}$/;
/** Same shape as vault CREDENTIAL_ID_RE (a key id or an account id). */
const POOL_CREDENTIAL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const MODEL_ID_RE = /^[\w.:/@+-]{1,128}$/;
const PROVIDER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i; // provider-instances.ts ID_RE

function badRequest(message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: 400 });
}

export function validateSshHost(raw: unknown): string {
  if (typeof raw !== "string") throw badRequest("sshHost must be a string");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 253) throw badRequest("sshHost must be 1–253 characters");
  if (trimmed.startsWith("-")) throw badRequest("sshHost must not start with '-'");
  if (CONTROL_OR_SHELL_RE.test(trimmed)) throw badRequest("sshHost contains disallowed characters");
  const bareV6 = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (isIP(bareV6) !== 0) return bareV6;
  if (!HOSTNAME_RE.test(trimmed)) throw badRequest("sshHost must be a valid hostname or IP address");
  return trimmed;
}

export function validateSshUser(raw: unknown): string {
  if (typeof raw !== "string") throw badRequest("sshUser must be a string");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || CONTROL_OR_SHELL_RE.test(trimmed) || !SSH_USER_RE.test(trimmed)) {
    throw badRequest("sshUser contains invalid characters");
  }
  return trimmed;
}

export function validateHttpGatewayUrl(raw: unknown, field = "gatewayUrl"): string {
  if (typeof raw !== "string") throw badRequest(`${field} must be a string`);
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n\s]/.test(trimmed)) throw badRequest(`${field} must be a valid HTTP/HTTPS URL`);
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw badRequest(`${field} must be a valid HTTP/HTTPS URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw badRequest(`${field} must use http or https protocol`);
  }
  if (!u.hostname) throw badRequest(`${field} must include a hostname`);
  return trimmed.replace(/\/+$/, "");
}

export function validateBotComputeHost(raw: unknown): BotComputeHost {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("computeHost must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  if (mode !== "local" && mode !== "vps" && mode !== "instabox") {
    throw badRequest('computeHost.mode must be "local", "vps", or "instabox"');
  }
  const out: BotComputeHost = { mode };

  if (obj.label !== undefined && obj.label !== null && obj.label !== "") {
    if (typeof obj.label !== "string" || /[\0\r\n]/.test(obj.label)) {
      throw badRequest("computeHost.label contains disallowed control characters");
    }
    const label = obj.label.trim().slice(0, 80);
    if (label) out.label = label;
  }

  if (obj.sshHost !== undefined && obj.sshHost !== null && String(obj.sshHost).trim() !== "") {
    out.sshHost = validateSshHost(obj.sshHost);
  }

  if (obj.sshPort !== undefined && obj.sshPort !== null && obj.sshPort !== "") {
    const port = Number(obj.sshPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw badRequest("computeHost.sshPort must be an integer between 1 and 65535");
    }
    out.sshPort = port;
  }

  if (obj.sshUser !== undefined && obj.sshUser !== null && String(obj.sshUser).trim() !== "") {
    out.sshUser = validateSshUser(obj.sshUser);
  }

  if (obj.gatewayUrl !== undefined && obj.gatewayUrl !== null && String(obj.gatewayUrl).trim() !== "") {
    out.gatewayUrl = validateHttpGatewayUrl(obj.gatewayUrl, "computeHost.gatewayUrl");
  }

  if (obj.instaboxSessionHint !== undefined && obj.instaboxSessionHint !== null && String(obj.instaboxSessionHint).trim() !== "") {
    if (typeof obj.instaboxSessionHint !== "string") {
      throw badRequest("computeHost.instaboxSessionHint must be a string");
    }
    const hint = obj.instaboxSessionHint.trim();
    if (hint.startsWith("-") || !HINT_RE.test(hint)) {
      throw badRequest("computeHost.instaboxSessionHint contains disallowed characters");
    }
    out.instaboxSessionHint = hint;
  }

  return out;
}

export function validateBotRuntimeBinding(raw: unknown): BotRuntimeBinding {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("runtimeBinding must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  if (mode !== "chat" && mode !== "agent") {
    throw badRequest('runtimeBinding.mode must be "chat" or "agent"');
  }
  const credentialSource = obj.credentialSource;
  if (credentialSource !== "none" && credentialSource !== "subscription-cli" && credentialSource !== "bot-api" && credentialSource !== "pool") {
    throw badRequest('runtimeBinding.credentialSource must be "none", "subscription-cli", "bot-api", or "pool"');
  }

  const out: BotRuntimeBinding = { mode, credentialSource };

  if (obj.subscriptionAgent !== undefined && obj.subscriptionAgent !== null && obj.subscriptionAgent !== "") {
    if (typeof obj.subscriptionAgent !== "string" || !(BOT_SUBSCRIPTION_AGENTS as readonly string[]).includes(obj.subscriptionAgent)) {
      throw badRequest(`runtimeBinding.subscriptionAgent must be one of ${BOT_SUBSCRIPTION_AGENTS.join(", ")}`);
    }
    out.subscriptionAgent = obj.subscriptionAgent as BotSubscriptionAgent;
  }
  if (credentialSource === "subscription-cli" && !out.subscriptionAgent) throw badRequest("runtimeBinding.subscriptionAgent is required when credentialSource is subscription-cli");
  if (obj.subscriptionInstanceId !== undefined && obj.subscriptionInstanceId !== null && obj.subscriptionInstanceId !== "") {
    if (typeof obj.subscriptionInstanceId !== "string" || !INSTANCE_ID_RE.test(obj.subscriptionInstanceId)) throw badRequest("runtimeBinding.subscriptionInstanceId is invalid");
    out.subscriptionInstanceId = obj.subscriptionInstanceId;
  }

  if (obj.cliProfileMode !== undefined && obj.cliProfileMode !== null && obj.cliProfileMode !== "") {
    if (obj.cliProfileMode !== "inherit" && obj.cliProfileMode !== "isolated") throw badRequest('runtimeBinding.cliProfileMode must be "inherit" or "isolated"');
    out.cliProfileMode = obj.cliProfileMode;
  } else if (credentialSource === "subscription-cli") {
    out.cliProfileMode = "isolated"; // 统一号池: the default login belongs to Code
  }

  if (obj.botApiProvider !== undefined && obj.botApiProvider !== null && String(obj.botApiProvider).trim() !== "") {
    if (typeof obj.botApiProvider !== "string" || !PROVIDER_ID_RE.test(obj.botApiProvider.trim())) {
      throw badRequest("runtimeBinding.botApiProvider is invalid");
    }
    out.botApiProvider = obj.botApiProvider.trim();
  }

  if (obj.botApiModel !== undefined && obj.botApiModel !== null && String(obj.botApiModel).trim() !== "") {
    if (typeof obj.botApiModel !== "string" || !MODEL_ID_RE.test(obj.botApiModel.trim())) {
      throw badRequest("runtimeBinding.botApiModel is invalid");
    }
    out.botApiModel = obj.botApiModel.trim();
  }

  if (obj.botApiBaseUrl !== undefined && obj.botApiBaseUrl !== null && String(obj.botApiBaseUrl).trim() !== "") {
    out.botApiBaseUrl = validateHttpGatewayUrl(obj.botApiBaseUrl, "runtimeBinding.botApiBaseUrl");
  }

  if (obj.botApiContextWindow !== undefined && obj.botApiContextWindow !== null && obj.botApiContextWindow !== "") {
    if (!isContextWindow(obj.botApiContextWindow)) throw badRequest(`runtimeBinding.botApiContextWindow must be an integer in [${CONTEXT_WINDOW_MIN}, ${CONTEXT_WINDOW_MAX}]`);
    out.botApiContextWindow = obj.botApiContextWindow;
  }
  const replyMs = replyTimeoutField(obj.botApiReplyTimeoutMs, "runtimeBinding.botApiReplyTimeoutMs");
  if (replyMs) out.botApiReplyTimeoutMs = replyMs;

  // iter-1203 P0-3: a channel / key / model of the pool. Whether the channel is opened to this Bot is checked where the vault is known.
  const present = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== "";
  if (present(obj.poolProvider)) {
    if (typeof obj.poolProvider !== "string" || !PROVIDER_ID_RE.test(obj.poolProvider.trim())) throw badRequest("runtimeBinding.poolProvider is invalid");
    out.poolProvider = obj.poolProvider.trim();
  }
  if (present(obj.poolCredential)) {
    if (typeof obj.poolCredential !== "string" || !POOL_CREDENTIAL_RE.test(obj.poolCredential.trim())) throw badRequest("runtimeBinding.poolCredential is invalid");
    out.poolCredential = obj.poolCredential.trim();
  }
  if (present(obj.poolModel)) {
    if (typeof obj.poolModel !== "string" || !MODEL_ID_RE.test(obj.poolModel.trim())) throw badRequest("runtimeBinding.poolModel is invalid");
    out.poolModel = obj.poolModel.trim();
  }
  if (credentialSource === "pool" && !out.poolProvider) throw badRequest("runtimeBinding.poolProvider is required when credentialSource is pool");

  return out;
}

export function mapSubscriptionAgentToCatalogId(agent: BotSubscriptionAgent): string {
  return SUBSCRIPTION_AGENT_TO_CATALOG[agent];
}

export function botProfileDir(craneHome: string, botId: string, agent: BotSubscriptionAgent): string {
  if (!BOT_ID_RE.test(botId) || botId.includes("..") || botId.includes("/") || botId.includes("\\")) {
    throw badRequest("invalid Bot id for isolated profile");
  }
  if (!(BOT_SUBSCRIPTION_AGENTS as readonly string[]).includes(agent)) {
    throw badRequest(`unsupported subscription agent: ${agent}`);
  }
  const base = resolve(craneHome, "bot-profiles");
  const target = resolve(base, botId, agent);
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || rel.includes("..")) {
    throw badRequest("Bot profile path escapes bot-profiles directory");
  }
  return target;
}

/**
 * Isolated encrypted credential store for Bot-only API keys (`secrets/bot-runtime-credentials.json`).
 * Strictly separated from Code Vault (`secrets.json`) and Bot platform webview secrets.
 */
export class BotRuntimeCredentialStore {
  readonly file: string;

  constructor(home: string) {
    this.file = join(resolve(home), "secrets", "bot-runtime-credentials.json");
  }

  setApiKey(botId: string, apiKey: string): void {
    if (!BOT_ID_RE.test(botId)) throw badRequest("invalid Bot id");
    const trimmed = String(apiKey ?? "").trim();
    if (!trimmed) throw badRequest("botApiKey must not be empty");
    let sec: Record<string, string> = {};
    try {
      sec = readSecrets(this.file);
    } catch {}
    sec[botId] = trimmed; registerSecret(trimmed, `bot-key:${botId}`); // NT-SEC-01: an echoed Bot key never reaches SSE/disk
    mkdirSync(join(this.file, ".."), { recursive: true });
    writeSecrets(this.file, sec);
  }

  getApiKey(botId: string): string | undefined {
    try {
      const sec = readSecrets(this.file);
      const val = typeof sec[botId] === "string" ? sec[botId].trim() : "";
      if (val) registerSecret(val, `bot-key:${botId}`); // on every read: covers keys saved before this process started
      return val || undefined;
    } catch {
      return undefined;
    }
  }

  hasApiKey(botId: string): boolean {
    return Boolean(this.getApiKey(botId));
  }

  clearApiKey(botId: string): boolean {
    let sec: Record<string, string> = {};
    try {
      sec = readSecrets(this.file);
    } catch {
      return false;
    }
    if (!(botId in sec)) return false;
    delete sec[botId];
    writeSecrets(this.file, sec);
    return true;
  }
}

export function resolveBotApiProviderConfig(binding: BotRuntimeBinding, apiKey?: string): {
  provider: "openai" | "anthropic" | "openai-responses";
  baseUrl: string;
  model: string;
  headers?: Record<string, string>;
  apiKeyAuth?: "x-api-key" | "bearer" | "api-key";
  keyOptional?: boolean;
  streamUsage?: boolean;
} {
  const providerKey = binding.botApiProvider?.trim() || "openai";
  const preset = PRESETS[providerKey];
  if (preset) {
    return {
      provider: preset.provider,
      baseUrl: binding.botApiBaseUrl || preset.baseUrl,
      model: binding.botApiModel || "default",
      ...(preset.headers ? { headers: preset.headers } : {}),
      ...(preset.apiKeyAuth ? { apiKeyAuth: preset.apiKeyAuth } : {}),
      ...(preset.keyOptional ? { keyOptional: preset.keyOptional } : {}),
      ...(preset.streamUsage !== undefined ? { streamUsage: preset.streamUsage } : {}),
    };
  }
  const wire: "openai" | "anthropic" | "openai-responses" =
    providerKey === "anthropic" ? "anthropic"
      : providerKey === "openai-responses" ? "openai-responses"
        : "openai";
  const defaultBase = wire === "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1";
  const baseUrl = binding.botApiBaseUrl || defaultBase;
  if (!apiKey && !binding.botApiBaseUrl) {
    throw Object.assign(new Error(`未知的 Bot API 供应商 "${providerKey}"`), { status: 400 });
  }
  return {
    provider: wire,
    baseUrl,
    model: binding.botApiModel || "default",
  };
}

export function detectBotSubscriptionClis(opts: {
  env?: Record<string, string | undefined>;
  userHome?: string;
  craneHome?: string;
} = {}): BotSubscriptionCliCapability[] {
  const env = opts.env ?? process.env;
  const userHome = opts.userHome ?? env.CRANE_USER_HOME ?? homedir();
  const craneHome = opts.craneHome ?? env.CRANE_HOME ?? join(userHome, ".crane");

  return BOT_SUBSCRIPTION_AGENTS.map((id) => {
    const catalogId = mapSubscriptionAgentToCatalogId(id);
    const def = agentDef(catalogId);
    const command = def?.command ?? id;
    const binaryPath = id === "antigravity"
      ? resolveAntigravityBinary({ env, userHome, craneHome })
      : whichSync(command, env);
    return {
      id,
      catalogId,
      label: def?.label ?? id,
      vendor: def?.vendor ?? "",
      command,
      installed: Boolean(binaryPath),
      ...(binaryPath ? { binaryPath } : {}),
      ...(def?.install ? { installHint: def.install } : {}),
      ...(def?.loginHint?.zh ? { loginHint: def.loginHint.zh } : def?.login ? { loginHint: `${command} ${def.login.join(" ")}` } : {}),
    };
  });
}

export function getBotComputeCapabilities(opts: {
  env?: Record<string, string | undefined>;
  userHome?: string;
  craneHome?: string;
} = {}): BotComputeCapabilities {
  const env = opts.env ?? process.env;
  const instaboxPath = whichSync("instabox", env);
  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    sshAvailable: Boolean(whichSync("ssh", env)),
    clis: detectBotSubscriptionClis(opts),
    instabox: {
      cliInstalled: Boolean(instaboxPath),
      ...(instaboxPath ? { binaryPath: instaboxPath } : {}),
      guideCommand: INSTABOX_GUIDE_COMMAND,
      specs: INSTABOX_SPECS_TEXT,
    },
  };
}

function probeTcp(host: string, port: number, timeoutMs: number): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  return new Promise((done) => {
    const started = Date.now();
    const socket = new Socket();
    let settled = false;
    const finish = (res: { ok: boolean; latencyMs?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      done(res);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ ok: true, latencyMs: Date.now() - started }));
    socket.once("timeout", () => finish({ ok: false, error: `TCP 连接 ${host}:${port} 超时 (${timeoutMs}ms)` }));
    socket.once("error", (err: NodeJS.ErrnoException) => finish({ ok: false, error: err?.message || `无法连接 ${host}:${port}` }));
    socket.connect(port, host);
  });
}

async function probeHttp(url: string, timeoutMs: number): Promise<{ ok: boolean; status?: number; latencyMs?: number; error?: string }> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    return { ok: res.ok || res.status < 500, status: res.status, latencyMs: Date.now() - started };
  } catch (err: any) {
    return { ok: false, error: err?.message ? String(err.message) : "HTTP 网关不可达" };
  }
}

/**
 * Probe host connectivity safely (using execFile / whichSync / Socket / fetch only; never shell interpolation).
 */
export async function probeComputeHost(
  rawHost: BotComputeHost,
  opts: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    userHome?: string;
    craneHome?: string;
  } = {},
): Promise<BotComputeProbeResult> {
  const host = validateBotComputeHost(rawHost);
  const timeoutMs = Math.max(500, Math.min(opts.timeoutMs ?? 3000, 15_000));
  const env = opts.env ?? process.env;
  const checkedAt = Date.now();

  if (host.mode === "local") {
    const caps = getBotComputeCapabilities({ env, userHome: opts.userHome, craneHome: opts.craneHome });
    const installedClis = caps.clis.filter((c) => c.installed).map((c) => c.id);
    return {
      ok: true,
      mode: "local",
      reachable: true,
      latencyMs: 0,
      summary: `本机环境就绪（Node ${caps.nodeVersion} · 已探测 ${installedClis.length}/6 个订阅 CLI）`,
      details: {
        nodeVersion: caps.nodeVersion,
        platform: caps.platform,
        arch: caps.arch,
        sshAvailable: caps.sshAvailable,
        installedClis,
      },
      checkedAt,
    };
  }

  if (host.mode === "vps") {
    if (!host.sshHost && !host.gatewayUrl) {
      return {
        ok: false,
        mode: "vps",
        reachable: false,
        summary: "尚未配置 VPS 主机地址或网关 URL",
        error: "请填写 sshHost 或 gatewayUrl 后再探测",
        details: {},
        checkedAt,
      };
    }

    const sshPath = whichSync("ssh", env);
    let tcpRes: { ok: boolean; latencyMs?: number; error?: string } | undefined;
    if (host.sshHost) {
      tcpRes = await probeTcp(host.sshHost, host.sshPort ?? 22, timeoutMs);
    }
    let httpRes: { ok: boolean; status?: number; latencyMs?: number; error?: string } | undefined;
    if (host.gatewayUrl) {
      httpRes = await probeHttp(host.gatewayUrl, timeoutMs);
    }

    const reachable = Boolean((tcpRes && tcpRes.ok) || (httpRes && httpRes.ok));
    const latencyMs = httpRes?.latencyMs ?? tcpRes?.latencyMs;
    const errors = [tcpRes && !tcpRes.ok ? tcpRes.error : undefined, httpRes && !httpRes.ok ? httpRes.error : undefined].filter(Boolean);
    return {
      ok: reachable,
      mode: "vps",
      reachable,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      summary: reachable
        ? `VPS 连通正常${host.sshHost ? ` (${host.sshHost}:${host.sshPort ?? 22})` : ""}`
        : `VPS 探测未连通${errors.length ? `：${errors[0]}` : ""}`,
      ...(errors.length && !reachable ? { error: errors.join("; ") } : {}),
      details: {
        sshAvailable: Boolean(sshPath),
        ...(host.sshHost ? { sshHost: host.sshHost, sshPort: host.sshPort ?? 22, tcpOk: tcpRes?.ok ?? false } : {}),
        ...(host.sshUser ? { sshUser: host.sshUser } : {}),
        ...(host.gatewayUrl ? { gatewayUrl: host.gatewayUrl, httpStatus: httpRes?.status ?? null, httpOk: httpRes?.ok ?? false } : {}),
      },
      checkedAt,
    };
  }

  // `get` reads the signed-in machine's status without waking or starting it.
  const instaboxBin = whichSync("instabox", env);
  const machine = host.instaboxSessionHint;
  const [cliResult, httpRes] = await Promise.all([
    instaboxBin && machine && INSTABOX_MACHINE_RE.test(machine)
      ? runOnce(instaboxBin, ["get", machine, "--json"], Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ), timeoutMs)
      : undefined,
    host.gatewayUrl ? probeHttp(host.gatewayUrl, timeoutMs) : undefined,
  ]);
  let machineFound = false;
  let machineState: string | undefined;
  if (cliResult?.code === 0) {
    try {
      const result = JSON.parse(cliResult.out);
      const record = result?.machine ?? result;
      machineFound = [record?.id, record?.name].some((value) => typeof value === "string" && value.trim());
      const state = record?.status ?? record?.state;
      if (typeof state === "string" && /^[a-z][a-z_-]{0,23}$/i.test(state)) machineState = state.toLowerCase();
    } catch { /* An unrecognized response does not confirm the machine. */ }
  }
  const gatewayOk = httpRes?.status !== undefined && httpRes.status >= 200 && httpRes.status < 300;
  const reachable = machineFound || gatewayOk;
  const machineError = cliResult && !machineFound ? "无法读取目标云电脑，请检查 InstaBox 登录状态和机器名称" : undefined;
  const gatewayError = httpRes && !gatewayOk
    ? httpRes.error ?? `网关返回 HTTP ${httpRes.status}` : undefined;
  return {
    ok: reachable,
    mode: "instabox",
    reachable,
    ...(httpRes?.latencyMs !== undefined ? { latencyMs: httpRes.latencyMs } : {}),
    guideCommand: INSTABOX_GUIDE_COMMAND,
    specs: INSTABOX_SPECS_TEXT,
    summary: machineFound
      ? machineState === "running" ? "InstaBox 云电脑正在运行"
      : machineState === "suspended" || machineState === "paused" ? "已找到 InstaBox 云电脑，当前已暂停"
      : "已找到 InstaBox 云电脑"
      : gatewayOk ? "InstaBox 网关可访问"
      : machineError ?? (instaboxBin ? "请输入 InstaBox 机器名称或 ID 后再探测"
        : `尚未安装 InstaBox CLI，可在本机终端运行 ${INSTABOX_GUIDE_COMMAND} 完成设置`),
    ...(!reachable && (machineError || gatewayError) ? { error: machineError ?? gatewayError } : {}),
    details: {
      cliInstalled: Boolean(instaboxBin),
      ...(instaboxBin ? { binaryPath: instaboxBin } : {}),
      ...(host.instaboxSessionHint ? { instaboxSessionHint: host.instaboxSessionHint } : {}),
      machineFound,
      ...(machineState ? { machineState } : {}),
      ...(host.gatewayUrl ? { gatewayUrl: host.gatewayUrl, httpStatus: httpRes?.status ?? null, httpOk: gatewayOk } : {}),
    },
    checkedAt,
  };
}

const INSTABOX_MACHINE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Concise compute host context appended to Bot system prompts in Agent / remote host modes. */
export function formatComputeHostPrompt(host?: BotComputeHost): string {
  if (!host || host.mode === "local") {
    return "[承载电脑环境] 本机电脑（隔离工作区），可通过读写文件、目录检索、网络抓包与受审批 Shell 命令完成任务。";
  }
  if (host.mode === "instabox") {
    const machine = host.instaboxSessionHint && INSTABOX_MACHINE_RE.test(host.instaboxSessionHint)
      ? host.instaboxSessionHint
      : "default";
    return `[承载电脑环境] InstaBox 免费云电脑（4 vCPU / 8 GB RAM Firecracker Linux 微虚机，持久化 /data，目标会话 ${machine}${host.gatewayUrl ? ` · 网关 ${host.gatewayUrl}` : ""}）。执行 bash 将通过 instabox exec 路由至远端沙箱。`;
  }
  const target = host.sshHost
    ? `${host.sshUser ? `${host.sshUser}@` : ""}${host.sshHost}:${host.sshPort ?? 22}`
    : "未填 SSH 主机";
  return `[承载电脑环境] 自由 VPS（SSH ${target}${host.gatewayUrl ? ` · 网关 ${host.gatewayUrl}` : ""}）。执行 bash 将通过安全 SSH 非交互通道路由至该服务器。`;
}

function formatExecOutput(code: number | null, stdout: string, stderr: string): string {
  return `exit ${code}\n--- stdout\n${stdout.slice(0, 16_000)}\n--- stderr\n${stderr.slice(0, 8_000)}`;
}

/**
 * Execute a command on the Bot's bound compute host (`local`, `instabox`, or `vps`) safely with shell: false.
 */
export async function execOnComputeHost(
  host: BotComputeHost | undefined,
  command: string,
  ctx: ToolContext,
  timeoutSec?: number,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const cmd = String(command ?? "");
  if (!cmd.trim()) throw new Error("command must not be empty");
  const seconds = Number(timeoutSec ?? 120);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("timeout_sec must be positive and finite");
  const timeoutMs = Math.min(600, seconds) * 1000;

  if (!host || host.mode === "local") {
    return localBashTool.run({ command: cmd, ...(timeoutSec !== undefined ? { timeout_sec: seconds } : {}) }, ctx);
  }

  if (host.mode === "instabox") {
    const machineRaw = host.instaboxSessionHint?.trim();
    const machine = machineRaw && !machineRaw.startsWith("-") && INSTABOX_MACHINE_RE.test(machineRaw)
      ? machineRaw
      : "default";
    const instaboxBin = whichSync("instabox", env);
    if (!instaboxBin) {
      return `exit 127\n--- stdout\n\n--- stderr\n本机未安装 instabox CLI，请在终端运行 \`${INSTABOX_GUIDE_COMMAND}\` 登录并拉起免费微虚机（${INSTABOX_SPECS_TEXT}），或填写远端 HTTP 网关 URL。`;
    }
    try {
      const { stdout, stderr } = await execFileAsync(instaboxBin, ["exec", machine, "--", cmd], {
        shell: false,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      });
      return formatExecOutput(0, String(stdout ?? ""), String(stderr ?? ""));
    } catch (err: any) {
      return formatExecOutput(
        typeof err?.code === "number" ? err.code : 1,
        String(err?.stdout ?? ""),
        String(err?.stderr ?? err?.message ?? "instabox exec 失败"),
      );
    }
  }

  // host.mode === "vps"
  if (!host.sshHost) {
    return "exit 2\n--- stdout\n\n--- stderr\n该自由 VPS 尚未填写 sshHost，无法建立 SSH 远端命令执行通道。";
  }
  const safeHost = validateSshHost(host.sshHost);
  const safeUser = host.sshUser ? validateSshUser(host.sshUser) : undefined;
  const port = host.sshPort ?? 22;
  const target = safeUser ? `${safeUser}@${safeHost}` : safeHost;
  const sshBin = whichSync("ssh", env);
  if (!sshBin) {
    return "exit 127\n--- stdout\n\n--- stderr\n本机未找到 ssh 客户端，请先安装 OpenSSH Client 或配置 HTTP 网关 URL。";
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      sshBin,
      [
        "-p", String(port),
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ConnectTimeout=10",
        target,
        "--",
        cmd,
      ],
      {
        shell: false,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      },
    );
    return formatExecOutput(0, String(stdout ?? ""), String(stderr ?? ""));
  } catch (err: any) {
    return formatExecOutput(
      typeof err?.code === "number" ? err.code : 1,
      String(err?.stdout ?? ""),
      String(err?.stderr ?? err?.message ?? "VPS SSH 执行失败"),
    );
  }
}

/** Build the full interactive OpenBot Agent toolset with host-routed bash execution. */
export function createBotAgentTools(host?: BotComputeHost): ToolSpec[] {
  const base = toolsFor(["read_file", "write_file", "edit_file", "list_dir", "grep", "web_fetch", "remember", "recall_memory", "todo"]);
  const hostBash: ToolSpec = {
    name: localBashTool.name,
    description: `${localBashTool.description} Routed to bound compute host (${host?.mode ?? "local"}).`,
    risk: "exec",
    parameters: localBashTool.parameters,
    run(args, ctx) {
      return execOnComputeHost(host, String(args.command ?? ""), ctx, typeof args.timeout_sec === "number" ? args.timeout_sec : undefined);
    },
  };
  return [...base, hostBash];
}

/** Launch or return login instructions for a Bot's subscription CLI, always in its isolated profile (统一号池: the default login is Code's). */
export function startBotSubscriptionLogin(craneHome: string, botId: string, agent: BotSubscriptionAgent, launch?: boolean) {
  const profileDir = botProfileDir(craneHome, botId, agent);
  mkdirSync(profileDir, { recursive: true });
  const catalogId = mapSubscriptionAgentToCatalogId(agent);
  return { agent, catalogId, cliProfileMode: "isolated" as const, profileDir, ...startLogin(catalogId, profileDir, launch) };
}
