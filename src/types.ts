// Crane core types. A Role is a complete, independent agent:
// persona + memory + account pool + tools + runtime.
// L0（MAP §2.1）：只依赖 security/* 的纯类型与 src/types/** 叶子类型，不得反向 import 实现模块（R8-01，ADR-0008）。
import type { EnvOptions } from "./security/env.ts";
import type { NetPolicy } from "./security/net.ts";
import type { ToolEgoSpaces } from "./types/ego.ts";
import type { MemoryOrigin, MemorySource, ToolMemory } from "./types/memory.ts";
import type { AffinityMode, RateWindow, RoutingConfig } from "./types/routing.ts";
import type { SessionHooks } from "./types/session.ts";

export type Risk = "read" | "write" | "exec" | "net";
export type Decision = "allow" | "ask" | "deny";

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Optional ModelToolReason justification extracted from tool arguments before execution. */
  reason?: string;
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  reasoning?: string;            // model's visible reasoning (DeepSeek reasoning_content / Anthropic thinking)
  reasoningSignature?: string;   // Anthropic thinking signature, needed to replay thinking blocks
  /** Images on a user message: workspace paths; `data` (base64) is filled only for the newest ones (see vision.ts). */
  images?: { path: string; mime: string; data?: string }[];
}

export interface ToolSpec {
  name: string;
  description: string;
  risk: Risk;
  parameters: Record<string, unknown>; // JSON schema
  /** Set for tools provided by an MCP server (permission default comes from the server config, "ask" unless trusted). */
  mcp?: { server: string; tool: string; defaultEffect: Decision };
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface ToolContext {
  workspace: string;        // the only directory file tools may touch
  roleId: string;
  memory: ToolMemory;
  signal?: AbortSignal;
  env?: EnvOptions;   // child-process env policy (scrubbed)
  net?: NetPolicy;    // SSRF policy for web_fetch/browser
  outDir?: string;          // where long tool outputs of this session are spilled (read back with read_output)
  callId?: string;          // id of the tool call being run
  memorySource?: MemorySource; // trusted runtime coordinates of this memory write
  memoryOrigin?: MemoryOrigin; // "code" | "bot" isolation origin
  memoryWriteBlockedReason?: string; // when set (e.g. shared room turn), `remember` writes are refused
  memoryEnabled?: boolean; // disabled role memory has no model-visible read or write path
  session?: SessionHooks; // todo / plan hooks for the current turn
  skills?: { load(name: string, file?: string): string };  // skill loader for the current turn
  /** ego lite Space for this conversation (browser tool). */
  ego?: { spaces: ToolEgoSpaces; key: string; name: string };
  /** Delegate a focused task to another role in a fresh, isolated session. */
  delegate?: (targetRole: string, prompt: string, opts?: { poolTags?: string[]; agent?: string; model?: string }) => Promise<{ sessionId: string; text: string; accountId?: string; leasedFromPool?: boolean }>;
  /** Ask another role in the standing private thread between the two (ask_role). */
  askRole?: (targetRole: string, message: string) => Promise<{ sessionId: string; role: string; text: string }>;
  /** Crane-owned video studio operations scoped to this role/workspace; provider secrets remain in Core. */
  videoStudio?: { execute(tool: string, args: Record<string, unknown>, signal?: AbortSignal, net?: NetPolicy): Promise<string> };
}

/** One credential the role may use. Keys are the user's own API keys. */
export interface AccountConfig {
  id: string;
  provider: "openai" | "anthropic" | "openai-responses";   // wire protocol; "openai" covers any OpenAI-compatible API (DeepSeek, Kimi, GLM, Qwen, OpenRouter, Ollama...)
  baseUrl?: string;
  model: string;
  apiKey?: string;        // inline (discouraged)
  apiKeyEnv?: string;     // read from environment variable (recommended)
  apiKeyAuth?: "x-api-key" | "bearer" | "api-key"; // anthropic default x-api-key; openai default Bearer; "api-key" = Azure OpenAI
  weight?: number;        // share inside a priority tier (legacy: when no account sets priority, higher weight = tried first)
  priority?: number;      // strict tier, lower is tried first (default 0)
  preset?: string;        // provider preset id (see providers/presets.ts)
  keyOptional?: boolean;  // local servers (Ollama, LM Studio) need no key
  headers?: Record<string, string>; // extra request headers (e.g. OpenRouter attribution)
  streamUsage?: boolean;  // send stream_options.include_usage (default true)
  /** Role-level model aliases served by this account, e.g. { "strong": "deepseek-v4-pro", "fast": "deepseek-flash" }. */
  models?: Record<string, string>;
  /** Context window of this account's model in tokens (else a conservative guess by model name). */
  contextWindow?: number;
  /** Set by the pool: which provider / key / account this slot came from, and how to arrange them. */
  poolProvider?: string;
  poolModels?: string[];
  poolKey?: string;
  keyLabel?: string;
  poolAccount?: string;
  accountLabel?: string;
  accountPlan?: string;
  poolMode?: "rotate" | "order" | "usage" | "fast" | "drain" | "smart" | "pace" | "weight" | "cheap" | "expiring";
  /** Provider-level session affinity override (see routing.ts). */
  poolAffinity?: AffinityMode;
  /** Per-provider model mapping (requested alias/model -> upstream model id). */
  modelMap?: Record<string, string>;
  /** Time-of-day pricing multipliers (rateWindows). */
  rateWindows?: RateWindow[];
  /** Whether this slot's model takes images: one flag, or per model id (the pool's 看图 switch); unset = guessed by name (vision.ts). */
  vision?: boolean | Record<string, boolean>;
  /** Maximum images allowed per request for this slot (maxImages). */
  maxImages?: number;
  /** Per-key model allow/exclude globs. */
  keyModels?: string[];
  /** Optional ISO expiration timestamp for this credential slot. */
  expiresAt?: string;
  /** Consecutive transient/server/rate failures before auto-disabling this slot (New API pattern). */
  autoDisableAfter?: number;
  /** Dedicated 1-to-1 proxy URL assigned from the provider's proxy pool. */
  proxyUrl?: string;
  /** Native "Sign in with ChatGPT" profile id; the access token is resolved at request time. */
  chatgptProfile?: string;
}

/** Context management knobs (role.context). */
export interface ContextConfig {
  /** Compact when the estimated prompt passes this share of the smallest usable context window (default 0.8). */
  compactAt?: number;
  /** Cap the window used for the check (tokens), e.g. to keep prompts cheap even on long-context models. */
  window?: number;
  /** Share of the window kept verbatim after a compaction (default 0.25). */
  keepRatio?: number;
  /** Tool outputs longer than this many characters keep head + tail; the full text is saved to a file (default 16000). */
  toolOutputMaxChars?: number;
  /** Turn automatic compaction off (manual /compact still works). */
  auto?: boolean;
}

/** Fine-grained permission rule (deny wins, else last match); evaluated by permissions.ts. */
export interface Rule { action: string; pattern?: string; effect: Decision; note?: string }

/** One MCP server of a role: { command, args, env } (stdio) | { url, headers } (HTTP); run by mcp.ts. */
export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;   // values may reference the parent env: "${GITHUB_TOKEN}"
  cwd?: string;
  url?: string;
  headers?: Record<string, string>; // values may reference the parent env too
  /** Trust the server's annotations (readOnlyHint → read-class tool). Default false. */
  trusted?: boolean;
  /** Permission default for this server's tools when no rule matches (default "ask"). */
  permission?: Decision;
  /** Only expose these tool names. */
  tools?: string[];
  enabled?: boolean;
  timeoutMs?: number;        // per call (default 60 s)
  startupTimeoutMs?: number; // connect + list tools (default 20 s)
  protocol?: "auto" | "modern" | "legacy";
}

export interface ScriptToolConfig {
  name: string;
  description: string;
  command: string;
  risk?: Risk;
}

export interface RemoteServerConfig {
  url: string;
  label?: string;
  mode?: "mirror" | "delegate";
}

export interface SubagentRoutingConfig {
  /** "role" uses the target role's own pool/runtime; "idle-first" leases an idle account from the unified pool. */
  mode?: "role" | "idle-first";
  /** Pool tags to match when acquiring a subagent lease (e.g. ["subagent-idle"]). */
  poolTags?: string[];
  /** Optional agent filter (e.g. "antigravity", "claude-code", "codex"). */
  agent?: string;
  /** Optional model override for leased subagent turns. */
  model?: string;
  /** Exclude the parent turn's active providerInstanceId / profileDir (default true). */
  excludeParentAccount?: boolean;
  /** Watchdog timeout for leased subagent slots in ms (default 300_000). */
  leaseTimeoutMs?: number;
  /** Maximum 429 cooldown failover attempts across idle accounts (default 3). */
  maxFailoverAttempts?: number;
  /** Fall back to target role's own pool when no matching idle pool instance is available (default true). */
  fallbackToRolePool?: boolean;
}

export interface RoleConfig {
  id: string;
  name: string;
  extends?: string;
  avatar?: string;
  description?: string;
  persona: string;                     // system prompt / personality
  greeting?: string;                   // initial assistant message (persisted by the session owner)
  alternateGreetings?: string[];
  examples?: string;                   // example dialogue, included in the system prompt
  authorNote?: string;
  tags?: string[];
  group?: string;
  favorite?: boolean;
  /** The lead role (主角): starred first, the default for a new chat. At most one role carries it. */
  lead?: boolean;
  motion?: string;
  motionStates?: Record<string, string>; // per-state keyframe overrides on top of the preset (custom 动效)                     // 动效 preset id (web/logic.js MOTION_PRESETS); unset = the role's built-in default
  worldbook?: { id: string; name: string; keys: string[]; content: string; enabled: boolean; always?: boolean }[];
  /** "chat" | "agent" (built-in), or an external official CLI agent driven by Crane (see runtimes/external.ts). */
  runtime: "chat" | "agent" | ExternalRuntimeConfig;
  runtimeOptions?: {
    maxSteps?: number;
    temperature?: number;
    maxTokens?: number;
    timeouts?: { firstByteMs?: number; idleMs?: number; totalMs?: number };
    retryEmptyOnce?: boolean;
    /** Optional FlowDown ModelToolReason: inject `reason` into tool schemas and strip before execution. */
    toolReason?: boolean;
  };
  /** Optional policy for routing delegated subagents to idle multi-account pool slots. */
  subagentRouting?: SubagentRoutingConfig;
  accounts: AccountConfig[];           // this role's own account pool
  tools?: string[];                    // allowlist; "*" = all built-ins
  /** "coder" turns on the finish gate: lint, types and tests must have run and passed before the turn may end. */
  gate?: "coder" | "writer";   // "writer" = 学者收工门禁（引用/数字/待核实）
  /** identity rules this role must keep (checked on every final answer by the drift probe); default: answer in Chinese, no emoji. */
  identity?: { id: string; kind: "lang-zh" | "no-emoji" | "must-mention" | "must-not-mention"; value?: string }[];
  scriptTools?: ScriptToolConfig[];    // custom workspace shell-backed tools
  remoteServer?: RemoteServerConfig;   // optional remote Crane server metadata
  permissions?: Partial<Record<Risk, Decision>>;
  workspace?: string;                  // working dir for file/shell tools
  memory?: { enabled?: boolean; maxChars?: number };
  model?: string;                      // default model alias for this role (accounts map it via `models`)
  /** Cheap/fast model alias for background work (compaction summaries, memory upkeep). Never used for the main turn. */
  fastModel?: string;
  rules?: Rule[]; // fine-grained permission rules (deny wins, else last match)
  budget?: { daily?: number; monthly?: number; dailyTokens?: number; monthlyTokens?: number };
  envPassthrough?: string[];           // extra env var names passed to bash (secret-looking names are still stripped)
  /**
   * Network policy. allowPrivate: private hosts web_fetch may reach, e.g. ["127.0.0.1:23119"].
   * mode: "open" (default) | "allowlist" (only hosts in `allow`) | "none". Applies to web_fetch, browser URLs, MCP HTTP;
   * "none" also keeps MCP servers from starting. bash is NOT covered (needs an OS sandbox).
   */
  network?: { allowPrivate?: string[]; mode?: "open" | "allowlist" | "none"; allow?: string[] };
  context?: ContextConfig;
  /** Mode new sessions start in: plan (read-only until a plan is approved) | ask (every tool call asks) | act (rules decide). */
  defaultMode?: "plan" | "ask" | "act";
  /** Skills this role may use: ["*"] (default) or names. [] disables skills. */
  skills?: string[];
  /** Extra skills folder for this role (scanned first). */
  skillsDir?: string;
  /** Hidden git checkpoints of the workspace before each turn and each file-mutating tool (default on when git exists). */
  snapshots?: { enabled?: boolean };
  /** MCP servers for this role: { name: { command, args, env } | { url, headers } }. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Session affinity and route groups (group/<id>) for this role's pool. */
  routing?: RoutingConfig;
  /** Read AGENTS.md / CLAUDE.md from ~/.crane and the project root down to the workspace (default true). */
  projectInstructions?: boolean;
  /** Role ids this agent may delegate to; explicit allowlist or "*". Empty/omitted disables delegation. */
  delegates?: string[];
}

/**
 * An external agent runtime: Crane drives the vendor's own official CLI (signed in by the user, in the vendor's own store).
 * Crane never handles that CLI's credentials. profileDir points the CLI at a separate config home (CODEX_HOME, CLAUDE_CONFIG_DIR …)
 * so different roles can be bound to different accounts the user owns. No automatic rotation between same-vendor accounts.
 */
export interface ExternalRuntimeConfig {
  kind: "external";
  agent: string;            // catalog id: "claude-code" | "codex" | "antigravity" | "acp" | "gemini" | "copilot" | …
  command?: string;         // executable (default from the catalog; required for agent "acp")
  binaryPath?: string;      // explicit binary path override (checked ahead of managed tools & PATH)
  args?: string[];          // literal arguments (no shell)
  profileDir?: string;      // separate CLI config home for this role
  providerInstanceId?: string; // bound ProviderInstance id for unified multi-account & lease tracking
  model?: string;           // passed to the CLI when it supports choosing a model
  /**
   * Claude Code only: which machine protocol drives it. "stream-json" (default) runs `claude -p` directly;
   * "acp" runs the official ACP adapter (@agentclientprotocol/claude-agent-acp) and falls back to
   * stream-json when the adapter is missing or fails before the turn produced anything.
   */
  backend?: "stream-json" | "acp";
  acpCommand?: string;      // adapter executable for backend "acp" (default: claude-agent-acp on PATH)
  acpArgs?: string[];       // its literal arguments, e.g. ["-y", "@agentclientprotocol/claude-agent-acp@0.108.0"] with acpCommand "npx"
  /** 统一号池 (in memory only, filled by the engine, never read from a role file): who runs this turn, and the purpose of the CLI account it runs on. */
  consumer?: "code" | "bot";
  purpose?: "code" | "bot";
}

/** Built-in runtime name of a role, or "external". */
export const runtimeKind = (r: RoleConfig["runtime"] | undefined): "chat" | "agent" | "external" =>
  r && typeof r === "object" ? "external" : r === "agent" ? "agent" : "chat";

export interface Usage {
  input?: number;       // total prompt tokens, cached ones included
  output?: number;
  cacheRead?: number;   // subset of input served from the provider's prompt cache
  cacheWrite?: number;  // subset of input written to the cache
  reasoning?: number;   // subset of output spent on reasoning
}

export interface ModelReply {
  text: string;
  toolCalls: ToolCall[];
  stop: "end" | "tool_use" | "max_tokens";
  usage?: Usage;
  reasoning?: string;
  reasoningSignature?: string;
  servedModel?: string;  // the model id the upstream says it used
  ttftMs?: number;       // semantic time-to-first-token in ms (excludes keepalives / empty startup frames)
  stopSequence?: string; // RB2 review N-2: the stop sequence the upstream stopped on, when it names it (Anthropic)
}

export interface ModelRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  /** RB2 BL-06 (optional): stop sequences, nucleus sampling and tool choice, written in each wire format. */
  stop?: string[];
  topP?: number;
  toolChoice?: ToolChoice;
  signal?: AbortSignal;
  timeouts?: { firstByteMs?: number; idleMs?: number; totalMs?: number };
}

/** Which tool the model may or must call: OpenAI "required" is Anthropic "any"; a name forces that tool. */
export type ToolChoice = "auto" | "none" | "required" | { name: string };

export class HttpError extends Error {
  status: number;
  retryAfterMs?: number;
  /**
   * The upstream answered 2xx (it accepted and may have run the request) but the reply was lost, cut or corrupt.
   * Re-sending elsewhere could deliver twice, so callers must not fail over; surface it as "outcome uncertain".
   */
  accepted?: boolean;
  /**
   * BC-15: the request was sent but no response arrived (first-byte timeout, connection reset before headers).
   * The upstream may have run and billed it. Crane aborts it, records an "uncertain" ledger line, and never re-sends
   * it through another channel of the same key.
   */
  uncertain?: boolean;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}
