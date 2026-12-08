import type { AvatarStyle } from "../bot-appearance.ts";

export type BotComputeHostMode = "local" | "vps" | "instabox";
export type BotRuntimeMode = "chat" | "agent";
/** pool (iter-1203): a channel / key / model of the Code pool that the user opened to this Bot. */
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
  cliProfileMode?: BotCliProfileMode;
  /** 统一号池: the Bot-only CLI account this Bot runs on (set by the server). */
  subscriptionInstanceId?: string;
  botApiProvider?: string;
  botApiModel?: string;
  botApiBaseUrl?: string;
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
  platform: string;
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

export interface BotItem extends AvatarStyle {
  id: string;
  kind: "platform" | "persona" | "api";
  presetId?: string;
  name: string;
  description?: string;
  transport: "webview" | "native";
  roleId?: string;
  avatar?: string;
  avatarShape?: string;
  avatarColor?: string;
  accountHandle?: string;
  injectPersona?: boolean;
  personaRoleId?: string;
  migratedFrom?: string;
  botArkNotes?: string;
  url?: string;
  partition: string;
  pinned?: boolean;
  /** R2a (ADR-0007): project the Bot's main conversation is filed under; absent = 「最近」. */
  projectId?: string;
  archivedAt?: number;
  group?: string;
  order?: number;
  lastActivity?: string;
  lastActivityAt?: number;
  hasProxy?: boolean;
  webProxyProtected?: boolean;
  webSessionKey?: string;
  proxyLabel?: string;
  /** Network for a web Bot without a dedicated proxy; absent = follow the global default. */
  networkMode?: "system" | "direct";
  /** What the Bot's web session actually uses (resolved by Core). */
  webNetworkMode?: "system" | "direct" | "proxy" | "blocked";
  /** "account": the page runs in a pool account's shared session, whose mode is set on the account. */
  webNetworkSource?: "bot" | "account";
  webNetworkAccountId?: string;
  webNetworkAccountName?: string;
  webPermissions?: BotWebPermissionGrant[];
  mcpOverrides?: Record<string, { enabled: boolean }>;
  vaultMountIds?: string[];
  computeHost?: BotComputeHost;
  runtimeBinding?: BotRuntimeBinding;
  hasBotApiKey?: boolean;
  hermesDetected?: { configDir: string; apiBase?: string } | null;
  derivedSessions?: BotSessionItem[];
}

export interface BotSessionItem {
  id: string;
  botId: string;
  title: string;
  scope: string;
  derivedFromThreadId?: string;
  derivedFromThreadTitle?: string;
  lastActivity?: string;
  lastActivityAt?: number;
  /** R2a: optional filing (see BotItem.projectId). */
  projectId?: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type BotWebPermission = "microphone" | "camera" | "notifications";
export interface BotWebPermissionGrant {
  origin: string;
  permission: BotWebPermission;
  grantedAt: number;
}

export interface PlatformPresetItem {
  presetId: string;
  name: string;
  url: string;
  transport: "webview" | "native";
  description: string;
  accentColor: string;
}

export interface FinalSealItem {
  id: string;
  from: string;
  title: string;
  content: string;
  sealedAt: number;
  entryId: number;
}

export interface RoomItem {
  id: string;
  title: string;
  members: string[];
  sessions?: Record<string, string>;
  created: number;
  updated?: number;
  running?: boolean;
  stopping?: boolean;
  mode?: "manual" | "auto";
  maxReplies?: number;
  last?: Pick<RoomEntryItem, "id" | "text" | "from" | "ts">;
  externalId?: string;
  discussion?: any;
  seal?: FinalSealItem;
  vaultMountIds?: string[];
  mcpOverrides?: Record<string, { enabled: boolean }>;
  /** R2a (ADR-0007): set when the room was forked from a conversation by adding a Bot (P3); the source never changes. */
  forkedFrom?: { kind: "bot-session" | "room"; id: string; botId?: string; uptoTs?: number };
  pinned?: boolean;
  /** Reserved; rooms are listed in their own 「群聊」 section. */
  projectId?: string;
  /** iter-1203: compute a role member uses in this room (unset = the role's own). */
  memberCompute?: Record<string, { kind: "pool"; providerId: string; accountId?: string; model: string }>;
}

export interface RoomEntryItem {
  id: number;
  ts: number;
  from: string;
  text: string;
  to?: string[];
  kind?: "stop" | "topic";
  status?: string;
  /** A member Bot's failed turn the user can fix: which Bot, and what it is missing (src/room-talk.ts memberFailure). */
  issue?: RoomMemberIssueItem;
}

export interface RoomMemberIssueItem {
  botId: string;
  missing: "model" | "api-key" | "credential" | "archived";
}

export interface VaultMountItem {
  id: string;
  label: string;
  rootPath: string;
  addedAt: number;
}

export interface CanvasQuoteItem {
  id: string;
  sourceLabel: string;
  text: string;
}
