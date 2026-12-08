/**
 * iter-1203 P0-3：Bot 的「号池」凭据来源读取号池的这几个视图。渠道默认不对 Bot 开放，只有逐个放行（VaultProvider.botAllow）
 * 的渠道才会列出、才能运行；钉住的 Key 已删除时什么都不匹配（不会放开到渠道里其他 Key）。放行与迁入在 vault.ts（要写文件）。
 */
import type { ProviderVault, VaultProvider } from "./vault.ts";
import { crossPurposeError, purposeOf } from "./pool-purpose.ts";

/** Is this channel opened to this Bot (and usable by one at all: Bot-only purpose, never a role's own)? */
export function openToBot(vault: ProviderVault, p: VaultProvider | undefined, botId: string): p is VaultProvider {
  return !!p && !p.owner && purposeOf(p) === "bot" && !vault.isRetiredGateway(p) && (p.botAllow ?? []).includes(botId);
}

/** The slots a Bot's "号池" source runs on: the opened channel, narrowed to the pinned credential when there is one. */
export function expandForBot(vault: ProviderVault, botId: string, ref: { providerId: string; credentialId?: string; model?: string }): any[] {
  const p = vault.get(ref.providerId);
  const label = p?.name ?? ref.providerId;
  if (p && purposeOf(p) !== "bot") throw crossPurposeError("channel", label, "code"); // 统一号池: e.g. a channel that migrated to Code
  if (!openToBot(vault, p, botId)) throw Object.assign(new Error(`渠道「${label}」没有对这个 Bot 放行。请在号池里逐个放行后再用。`), { status: 403, code: "bot_pool_not_allowed" });
  // BX-C01: a Bot is not a role. Expanding with no role id hides every key/account limited to one role (`only`), the same
  // rule as botOptions (`!k.only`) — a role whose id happens to be "bot-<botId>" must not hand its keys to that Bot.
  return vault.expand({ id: `bot-${botId}`, use: p.id, ...(ref.model ? { model: ref.model } : {}), ...(ref.credentialId ? { credentials: [ref.credentialId] } : {}) }, undefined, "bot");
}

/** Channels opened to a Bot, for its picker: keys and accounts by id/label/state only — never a key value. */
export function botOptions(vault: ProviderVault, botId: string) {
  return vault.list().filter((p) => openToBot(vault, p, botId) && p.enabled).map((p) => ({
    id: p.id, name: p.name, protocol: p.protocol, defaultModel: p.defaultModel, models: [...new Set([p.defaultModel, ...(p.models ?? [])].filter((m): m is string => !!m))],
    keys: p.keys.filter((k) => !k.only).map((k) => ({ id: k.id, name: k.name, hint: k.hint, enabled: k.enabled })),
    accounts: (p.accounts ?? []).filter((a) => !a.only && !a.agent && !a.ref).map((a) => ({ id: a.id, name: a.alias || a.name, plan: a.plan, enabled: a.enabled })),
  }));
}
