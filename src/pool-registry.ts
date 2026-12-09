/**
 * 统一号池 S5：只读统一索引（GET /api/pool/entries）。三套存储（渠道、CLI 账号、Bot 网页登录）不合并，这里只把它们
 * 投影成同一种条目给界面列出来，外加本机默认登录与 Bot 专用 Key 两种合成条目。
 * 只输出白名单字段：不含 Key、代理（连脱敏后的地址也不给，只给有没有）、Base URL、登录身份（邮箱、handle、外部账号 id）。
 * 用途一律 locked：改用途只能删了重加（pool-purpose.ts）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BotAccount } from "./bot-accounts.ts";
import type { BotRuntimeBinding } from "./bot-compute.ts";
import { PLATFORM_BOT_PRESETS } from "./bots.ts";
import { purposeOf, type PoolPurpose, type PurposeNote } from "./pool-purpose.ts";
import type { ProviderInstance } from "./provider-instances.ts";
import type { VaultProvider } from "./vault.ts";
import { parseMember } from "./vault-pins.ts";

type PoolEntryType = "api-key" | "cli-subscription" | "bot-web";
type PoolEntryStatus = "ok" | "needs-login" | "not-installed" | "disabled" | "credential-locked" | "unknown";

interface PoolEntry {
  /** "vault:<pid>" | "inst:<iid>" | "botacc:<id>" | "botkey:<botId>" | "native:<agent>" */
  uid: string;
  type: PoolEntryType;
  subtype?: "system-default" | "bot-private-key";
  purpose: PoolPurpose;
  locked: true;
  label: string;
  /** Channel preset, CLI agent id, or Bot platform id. */
  vendor?: string;
  status: PoolEntryStatus;
  /** How many keys / signed-in accounts a channel holds (never which). */
  keys?: number; accounts?: number;
  hasProxy?: boolean;
  usedBy: { roles: string[]; bots: string[]; gateway: boolean; groups: string[] };
  migrated?: PurposeNote;
}

interface RegistryInput {
  /** Each channel with what its view says: a retired legacy gateway, or keys whose secret store cannot be read. */
  channels: Array<{ provider: VaultProvider; retired: boolean; locked: boolean }>;
  instances: ProviderInstance[];
  botAccounts: BotAccount[];
  bots: Array<{ id: string; name: string; runtimeBinding?: BotRuntimeBinding }>;
  /** Loaded roles: what their pool binds ("*" or a channel id, as GET /api/pool reports it), their route groups and runtime. */
  roles: Array<{ id: string; poolBindings?: string[]; routing?: { groups?: Record<string, { members?: unknown }> }; runtime?: unknown }>;
  gateway: { enabled: boolean; supports: (p: VaultProvider) => boolean };
  hasBotKey: (botId: string) => boolean;
  userHome: string;
}

const NATIVE: Array<{ agent: string; dir: string; label: string }> = [
  { agent: "claude-code", dir: ".claude", label: "本机 Claude Code 登录" },
  { agent: "codex", dir: ".codex", label: "本机 Codex 登录" },
];

const externalOf = (r: RegistryInput["roles"][number]) => {
  const x = r.runtime as { kind?: unknown; agent?: unknown; providerInstanceId?: unknown; profileDir?: unknown } | undefined;
  return x && typeof x === "object" && x.kind === "external" ? x : undefined;
};
/** An email inside a user-typed label is hidden (labels are the user's own names, but an import may have used an address). */
const safeLabel = (s: string) => s.replace(/[^\s@「」()（）]+@[^\s@「」()（）]+\.[A-Za-z]{2,}/g, "（邮箱已隐藏）");
const none = () => ({ roles: [] as string[], bots: [] as string[], gateway: false, groups: [] as string[] });
const add = (list: string[], id: unknown) => { if (typeof id === "string" && id && !list.includes(id)) list.push(id); };

/** Code's side of each channel: the roles that name it (directly, through "*", or by owning it) and the route groups holding it. */
function channelUse(input: RegistryInput, channels: VaultProvider[]) {
  const use = new Map(channels.map((p) => [p.id, none()]));
  for (const r of input.roles) {
    for (const u of r.poolBindings ?? []) {
      if (u === "*") { for (const p of channels) if (!p.owner && !p.noStandIn && purposeOf(p) === "code") add(use.get(p.id)!.roles, r.id); }
      else { const e = use.get(u); if (e) add(e.roles, r.id); }
    }
    for (const [name, g] of Object.entries(r.routing?.groups ?? {}))
      for (const m of Array.isArray(g?.members) ? g.members : []) {
        if (typeof m !== "string" || m.startsWith("group/") || !m.includes("/")) continue;
        const e = use.get(parseMember(m).providerId);
        if (e) { add(e.groups, `${r.id}/${name}`); add(e.roles, r.id); }
      }
  }
  for (const p of channels) {
    const e = use.get(p.id)!;
    if (p.owner) add(e.roles, p.owner);
    for (const b of p.botAllow ?? []) add(e.bots, b);
    e.gateway = input.gateway.enabled && input.gateway.supports(p);
  }
  for (const b of input.bots) if (b.runtimeBinding?.credentialSource === "pool") { const e = use.get(b.runtimeBinding.poolProvider ?? ""); if (e) add(e.bots, b.id); }
  return use;
}

function channelStatus(c: RegistryInput["channels"][number]): PoolEntryStatus {
  if (c.retired || c.provider.enabled === false) return "disabled";
  return c.locked ? "credential-locked" : "ok";
}

const INSTANCE_STATUS: Record<string, PoolEntryStatus> = { signed_in: "ok", signed_out: "needs-login", auth_required: "needs-login", not_installed: "not-installed" };
const BOT_STATUS: Record<string, PoolEntryStatus> = { "signed-in": "ok", expired: "needs-login", pending: "needs-login" };

/**
 * Bot web accounts are listed as "<platform> 账号 <n>" (n by creation order within the platform), never by their stored name:
 * after a sign-in that name is the platform profile's (a person's name, a handle or an email). The Bot settings show the rest.
 */
function botAccountLabels(accounts: BotAccount[]): Map<string, string> {
  const seen = new Map<string, number>(), out = new Map<string, string>();
  for (const a of [...accounts].sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1))) {
    const n = (seen.get(a.platformId) ?? 0) + 1;
    seen.set(a.platformId, n);
    out.set(a.id, `${PLATFORM_BOT_PRESETS.find((p) => p.presetId === a.platformId)?.name ?? "Bot"} 账号 ${n}`);
  }
  return out;
}

export function buildPoolIndex(input: RegistryInput): PoolEntry[] {
  const out: PoolEntry[] = [];
  const chUse = channelUse(input, input.channels.map((c) => c.provider));
  for (const c of input.channels) { const p = c.provider; out.push({
    uid: `vault:${p.id}`, type: "api-key", purpose: purposeOf(p), locked: true, label: safeLabel(p.name), vendor: p.preset, status: channelStatus(c),
    keys: p.keys.length, accounts: p.accounts?.length ?? 0, hasProxy: Boolean(p.proxiesRedacted?.length), usedBy: chUse.get(p.id)!,
    ...(p.purposeNote ? { migrated: p.purposeNote } : {}),
  }); }
  for (const i of input.instances) {
    const usedBy = none();
    for (const r of input.roles) if (externalOf(r)?.providerInstanceId === i.id) add(usedBy.roles, r.id);
    for (const b of input.bots) if (b.runtimeBinding?.credentialSource === "subscription-cli" && b.runtimeBinding.subscriptionInstanceId === i.id) add(usedBy.bots, b.id);
    out.push({
      uid: `inst:${i.id}`, type: "cli-subscription", purpose: purposeOf(i), locked: true, label: safeLabel(i.displayName), vendor: i.agent,
      status: i.enabled === false ? "disabled" : INSTANCE_STATUS[i.authStatus] ?? "unknown", usedBy, ...(i.purposeNote ? { migrated: i.purposeNote } : {}),
    });
  }
  // The machine's default logins are always Code's; a role without its own account dir runs on them.
  for (const n of NATIVE) if (existsSync(join(input.userHome, n.dir))) {
    const usedBy = none();
    for (const r of input.roles) { const x = externalOf(r); if (x?.agent === n.agent && !x.providerInstanceId && !x.profileDir) add(usedBy.roles, r.id); }
    out.push({ uid: `native:${n.agent}`, type: "cli-subscription", subtype: "system-default", purpose: "code", locked: true, label: n.label, vendor: n.agent, status: "unknown", usedBy });
  }
  const botLabels = botAccountLabels(input.botAccounts);
  for (const a of input.botAccounts) out.push({
    uid: `botacc:${a.id}`, type: "bot-web", purpose: "bot", locked: true, label: botLabels.get(a.id)!, vendor: a.platformId,
    status: BOT_STATUS[a.status] ?? "unknown", hasProxy: a.hasProxy, usedBy: { ...none(), bots: [...new Set(a.botIds)] },
  });
  for (const b of input.bots) if (input.hasBotKey(b.id)) out.push({
    uid: `botkey:${b.id}`, type: "api-key", subtype: "bot-private-key", purpose: "bot", locked: true, label: `Bot「${b.name}」专用 Key`,
    status: "ok", usedBy: { ...none(), bots: [b.id] },
  });
  return out;
}
