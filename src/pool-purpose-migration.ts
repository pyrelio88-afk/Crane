/**
 * 统一号池 S1：给 purpose 出现之前写下的渠道与 CLI 账号补上用途，一次性、可重复（已有 purpose 的不动）、无损（只加字段）。
 * 规则（work/pool-design.md §1.3，用户定稿）：
 *  - 角色专属（owner）→ Code；只有 Bot 在用 → Bot；只有 Code 在用或都没用 → Code；
 *  - 两边都在用 → Code，并从 botAllow 里关掉这些 Bot（防串），Bot 的绑定原样保留（运行时说明原因），提示一次；
 *  - CLI 账号：现有的都归 Code；Bot 的隔离登录目录原地转成 Bot 专用 CLI 账号（登录态不丢）；
 *    复用本机默认登录（inherit）的 Bot：默认登录归 Code，绑定保留、运行时拦下，提示一次去重登。
 * 写之前把 providers.json / provider-instances.json / bots.json 各备份一份 `*.pre-purpose.bak`（0600，只备份第一次）。
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BotRuntimeBinding, BotSubscriptionAgent } from "./bot-compute.ts";
import { ensureBotCliInstance } from "./bot-cli-accounts.ts";
import type { BotRegistry } from "./bots.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { redactText } from "./security/redact.ts";
import type { PoolPurpose } from "./pool-purpose.ts";
import type { ProviderInstanceStore } from "./provider-instances.ts";
import type { ProviderVault, VaultProvider } from "./vault.ts";
import { parseMember, splitPinnedUse } from "./vault-pins.ts";

interface PurposeNotice { key: string; kind: "channel-conflict" | "bot-cli-inherit" | "bot-cli-unavailable" | "cli-invalid-purpose"; providerId?: string; botIds: string[]; text: string }

interface ChannelStep { id: string; purpose: PoolPurpose; note: "migrated" | "migrated-conflict"; closeBots: string[] }

interface PurposeMigrationPlan {
  channels: ChannelStep[];
  /** CLI accounts written before purposes existed (other than a Bot's own directory): Code's. */
  codeInstances: string[];
  /** Bots on an isolated CLI login with no Bot-only account yet: their directory becomes one, in place. */
  botCli: Array<{ botId: string; botName: string; agent: BotSubscriptionAgent }>;
  notices: PurposeNotice[];
}

interface PlanInput {
  providers: VaultProvider[];
  /** Raw role files: `accounts[].use` ("*", "prov", "prov#cred") and `routing.groups.*.members` ("prov/model[#cred]"). */
  roles: Array<Record<string, any>>;
  gateway: { enabled: boolean; autoPickProviderIds: string[]; supports: (p: VaultProvider) => boolean };
  bots: Array<{ id: string; name: string; runtimeBinding?: BotRuntimeBinding }>;
  instances: Array<{ id: string; purpose?: PoolPurpose }>;
}

/** Which channels Code uses: named by a role account or route group, reached through "*", or pinned by the gateway. */
function codeUsers(input: PlanInput): Set<string> {
  const used = new Set<string>();
  let star = false;
  for (const raw of input.roles) {
    for (const a of Array.isArray(raw?.accounts) ? raw.accounts : []) {
      const use = splitPinnedUse(a ?? {}).use;
      if (use === "*") star = true;
      else if (typeof use === "string" && use) used.add(use);
    }
    const groups = raw?.routing?.groups;
    if (groups && typeof groups === "object") for (const g of Object.values(groups) as any[])
      for (const m of Array.isArray(g?.members) ? g.members : []) if (typeof m === "string" && !m.startsWith("group/") && m.includes("/")) used.add(parseMember(m).providerId);
  }
  for (const id of input.gateway.autoPickProviderIds) used.add(id);
  for (const p of input.providers) {
    const inStar = !p.owner && !p.noStandIn;
    if ((star && inStar) || (input.gateway.enabled && inStar && input.gateway.supports(p))) used.add(p.id);
  }
  return used;
}

/** Pure: what the migration will do. Entries that already carry a purpose are left alone, so running it twice changes nothing. */
export function planPurposeMigration(input: PlanInput): PurposeMigrationPlan {
  const code = codeUsers(input);
  const plan: PurposeMigrationPlan = { channels: [], codeInstances: [], botCli: [], notices: [] };
  for (const p of input.providers) {
    if (p.purpose !== undefined) continue;
    const bots = new Set(p.botAllow ?? []);
    for (const b of input.bots) if (b.runtimeBinding?.credentialSource === "pool" && b.runtimeBinding.poolProvider === p.id) bots.add(b.id);
    const botUse = !p.owner && bots.size > 0, codeUse = !!p.owner || code.has(p.id);
    if (botUse && !codeUse) { plan.channels.push({ id: p.id, purpose: "bot", note: "migrated", closeBots: [] }); continue; }
    if (!botUse) { plan.channels.push({ id: p.id, purpose: "code", note: "migrated", closeBots: [] }); continue; }
    const botIds = [...bots];
    plan.channels.push({ id: p.id, purpose: "code", note: "migrated-conflict", closeBots: botIds });
    plan.notices.push({ key: `channel:${p.id}`, kind: "channel-conflict", providerId: p.id, botIds,
      text: `渠道「${p.name}」之前同时给 Code 和 Bot 用，现在归 Code。用到它的 Bot 需要重新选择凭据（可以用「Bot」用途新加一个渠道）。` });
  }
  for (const b of input.bots) {
    const rb = b.runtimeBinding;
    if (rb?.credentialSource !== "subscription-cli" || !rb.subscriptionAgent || rb.subscriptionInstanceId) continue;
    if (rb.cliProfileMode === "isolated") plan.botCli.push({ botId: b.id, botName: b.name, agent: rb.subscriptionAgent });
    else plan.notices.push({ key: `bot-cli:${b.id}`, kind: "bot-cli-inherit", botIds: [b.id],
      text: `Bot「${b.name}」之前复用本机默认的 CLI 登录，这个登录现在归 Code。请在 Bot 设置里为它登录一个 Bot 专用的 CLI 账号（Bot 独立隔离登录）。` });
  }
  plan.codeInstances = input.instances.filter((i) => i.purpose === undefined).map((i) => i.id);
  return plan;
}

const changes = (plan: PurposeMigrationPlan) => plan.channels.length + plan.codeInstances.length + plan.botCli.length > 0;

function backupOnce(path: string) {
  const bak = `${path}.pre-purpose.bak`;
  if (existsSync(path) && !existsSync(bak)) { copyFileSync(path, bak); chmodSync(bak, 0o600); }
}

function readRoleFiles(rolesDir: string): Array<Record<string, any>> {
  if (!existsSync(rolesDir)) return [];
  const out: Array<Record<string, any>> = [];
  for (const f of readdirSync(rolesDir)) {
    if (!/\.json$/i.test(f)) continue;
    try { out.push(JSON.parse(readFileSync(join(rolesDir, f), "utf8"))); } catch { /* the role loader reports a broken file */ }
  }
  return out;
}

/** Notices the user has not seen yet live in state/pool-purpose-notices.json; a key that is already there (seen or not) is never added again. */
export function purposeNoticesFile(home: string) { return join(home, "state", "pool-purpose-notices.json"); }

type StoredNotice = PurposeNotice & { at: number; ackedAt?: number };

function readNotices(home: string): StoredNotice[] {
  try { const raw = JSON.parse(readFileSync(purposeNoticesFile(home), "utf8")); return Array.isArray(raw?.notices) ? raw.notices.filter((n: any) => n && typeof n.key === "string") : []; }
  catch { return []; /* none yet */ }
}

function writeNotices(home: string, notices: StoredNotice[]) {
  mkdirSync(dirname(purposeNoticesFile(home)), { recursive: true });
  writeJsonAtomic(purposeNoticesFile(home), { version: 1, notices }, 0o600);
}

function recordNotices(home: string, notices: PurposeNotice[]) {
  if (!notices.length) return;
  const cur = readNotices(home);
  const fresh = notices.filter((n) => !cur.some((x) => x.key === n.key));
  if (fresh.length) writeNotices(home, [...cur, ...fresh.map((n) => ({ ...n, at: Date.now() }))]);
}

/** S5: the migration notices the user has not confirmed yet, oldest first (text passed through redactText: a stored error message may hold a secret). */
export function pendingPurposeNotices(home: string) {
  return readNotices(home).filter((n) => !n.ackedAt).map((n) => ({
    key: n.key, kind: n.kind, text: redactText(String(n.text ?? "")), botIds: Array.isArray(n.botIds) ? n.botIds : [], at: n.at,
    ...(n.providerId ? { providerId: n.providerId } : {}),
  }));
}

/** S5 「知道了」: marks one notice seen (it is kept, so the migration never raises it again). False when there is no such notice. */
export function ackPurposeNotice(home: string, key: string): boolean {
  const cur = readNotices(home);
  const hit = cur.find((n) => n.key === key);
  if (!hit) return false;
  if (!hit.ackedAt) { hit.ackedAt = Date.now(); writeNotices(home, cur); }
  return true;
}

interface MigrateDeps {
  home: string; rolesDir: string;
  vault: ProviderVault; instances: ProviderInstanceStore; bots: BotRegistry;
  gateway: { enabled: boolean; autoPickProviderIds: string[]; supports: (p: VaultProvider) => boolean };
  audit?: { append: (event: string, data: Record<string, unknown>) => void };
}

/** Startup: plan, back up, then write. A failure leaves the stores as they were (each store writes atomically). */
export function migratePoolPurposes(d: MigrateDeps): PurposeMigrationPlan {
  const plan = planPurposeMigration({ providers: d.vault.list(), roles: readRoleFiles(d.rolesDir), gateway: d.gateway, bots: d.bots.list(), instances: d.instances.list() });
  if (changes(plan)) for (const f of [d.vault.file, d.instances.file, join(d.home, "bots.json")]) backupOnce(f);
  if (plan.channels.length) {
    const now = Date.now();
    d.vault.prepare((v) => { for (const c of plan.channels) v.editProvider(c.id, (p) => {
      Object.assign(p, { purpose: c.purpose, purposeSince: now, purposeNote: c.note });
      if (c.closeBots.length) { const keep = (p.botAllow ?? []).filter((b) => !c.closeBots.includes(b)); if (keep.length) p.botAllow = keep; else delete p.botAllow; }
    }); }).commit();
  }
  for (const b of plan.botCli) {
    try {
      const inst = ensureBotCliInstance(d.instances, d.home, { id: b.botId, name: b.botName }, b.agent, "migrated-bot-profile");
      const cur = d.bots.get(b.botId)?.runtimeBinding;
      if (cur) d.bots.update(b.botId, { runtimeBinding: { ...cur, subscriptionInstanceId: inst.id } });
    } catch (e: any) {
      plan.notices.push({ key: `bot-cli:${b.botId}`, kind: "bot-cli-unavailable", botIds: [b.botId], text: `Bot「${b.botName}」的隔离 CLI 登录没能转成 Bot 专用账号：${String(e?.message ?? e).slice(0, 160)}` });
    }
  }
  const botDirs = new Set(d.instances.list().filter((i) => i.purpose === "bot").map((i) => i.id));
  for (const id of plan.codeInstances) if (!botDirs.has(id)) d.instances.stampPurpose(id, "code", "migrated");
  for (const r of d.instances.invalidPurposeRecords()) plan.notices.push({ key: `cli-invalid:${r.id}`, kind: "cli-invalid-purpose", botIds: [],
    text: `CLI 账号「${r.displayName}」的用途记录无法识别（只能是 code 或 bot），已暂停使用、原样保留在文件里。请删除后按需要的用途重新添加。` });
  recordNotices(d.home, plan.notices);
  if (changes(plan)) d.audit?.append("pool_purpose_migrated", { channels: plan.channels.length, conflicts: plan.channels.filter((c) => c.note === "migrated-conflict").length, instances: plan.codeInstances.length, botCli: plan.botCli.length });
  return plan;
}
