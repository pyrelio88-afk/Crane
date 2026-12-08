/**
 * 统一号池 S4：Bot 的「订阅 CLI」凭据改为引用一个 Bot 专用的 CLI 账号（ProviderInstance，purpose "bot"）。
 * - 账号的配置目录就是原来的 `<home>/bot-profiles/<botId>/<agent>`：登录态原地保留，不搬文件。
 * - 本机默认登录（~/.claude、~/.codex …）固定归 Code：Bot 不再「继承」它，老绑定运行时拦下并说明原因（绑定本身保留）。
 * - Code 侧取 CLI 账号的口子（engine、子智能体分流）拒绝 purpose "bot" 的账号；这里拒绝 Code 的账号。
 */
import { botProfileDir, mapSubscriptionAgentToCatalogId, type BotRuntimeBinding, type BotSubscriptionAgent } from "./bot-compute.ts";
import { normFsPath } from "./fs/profile-dir.ts";
import { crossPurposeError, purposeOf, type PurposeNote } from "./pool-purpose.ts";
import type { ProviderInstance, ProviderInstanceStore } from "./provider-instances.ts";

export const BOT_CLI_INHERIT_RETIRED = "本机默认的 CLI 登录（~/.claude、~/.codex 等）现在归 Code 使用，Bot 不能再复用。请在 Bot 设置里改用「Bot 独立隔离登录」，为它登录一个 Bot 专用的 CLI 账号。";

const unavailable = (message: string) => Object.assign(new Error(message), { status: 503, code: "bot_configuration_required" });

type InstanceStore = Pick<ProviderInstanceStore, "list" | "get" | "create" | "stampPurpose" | "userHome">;

/**
 * The Bot-only CLI account that lives in this Bot's isolated profile directory, created on first use (and by the startup
 * migration). An instance already pointing there that belongs to Code is refused, never taken over.
 */
export function ensureBotCliInstance(store: InstanceStore, craneHome: string, bot: { id: string; name?: string }, agent: BotSubscriptionAgent, note?: PurposeNote): ProviderInstance {
  const dir = botProfileDir(craneHome, bot.id, agent);
  const here = normFsPath(dir, store.userHome);
  const existing = store.list().find((i) => i.profileDir && normFsPath(i.profileDir, store.userHome) === here);
  if (existing) {
    if (existing.purpose === undefined) store.stampPurpose(existing.id, "bot", note ?? "migrated-bot-profile");
    else if (purposeOf(existing) !== "bot") throw crossPurposeError("cli", existing.displayName, "code");
    return store.get(existing.id)!;
  }
  return store.create({
    agent: mapSubscriptionAgentToCatalogId(agent),
    displayName: `${(bot.name ?? bot.id).slice(0, 50)} · Bot 专用`,
    profileDir: dir,
    provision: false, // the directory (and any login in it) is kept as it is
    purpose: "bot",
    ...(note ? { purposeNote: note } : {}),
  });
}

/** Is this the CLI account a binding may run on: a Bot-only account of the same CLI? Returns the refusal, if any. */
function botCliInstanceError(inst: ProviderInstance | undefined, agent: BotSubscriptionAgent | undefined): string | undefined {
  if (!inst) return "Bot 绑定的 CLI 账号已删除，请在 Bot 设置里重新登录一个 Bot 专用的 CLI 账号。";
  if (purposeOf(inst) !== "bot") return crossPurposeError("cli", inst.displayName, "code").message;
  if (agent && inst.agent !== mapSubscriptionAgentToCatalogId(agent)) return `CLI 账号「${inst.displayName}」不是 ${agent} 的账号。`;
  if (!inst.profileDir) return `CLI 账号「${inst.displayName}」没有独立的配置目录，不能给 Bot 用。`;
  return undefined;
}

/**
 * Saving a subscription-cli binding: "inherit" (the machine's default login, which is Code's) is refused; otherwise the
 * binding names its Bot-only CLI account (the one the client picked, or this Bot's isolated directory).
 */
export function attachBotCliAccount(store: InstanceStore, craneHome: string, bot: { id: string; name?: string }, binding: BotRuntimeBinding): BotRuntimeBinding {
  if (binding.credentialSource !== "subscription-cli" || !binding.subscriptionAgent) return binding;
  if (binding.cliProfileMode === "inherit") throw Object.assign(new Error(BOT_CLI_INHERIT_RETIRED), { status: 400, code: "bot_cli_inherit_retired" });
  if (binding.subscriptionInstanceId) {
    const refusal = botCliInstanceError(store.get(binding.subscriptionInstanceId), binding.subscriptionAgent);
    if (refusal) throw Object.assign(new Error(refusal), { status: 400, code: "purpose_mismatch" });
    return { ...binding, cliProfileMode: "isolated" };
  }
  const inst = ensureBotCliInstance(store, craneHome, bot, binding.subscriptionAgent);
  return { ...binding, cliProfileMode: "isolated", subscriptionInstanceId: inst.id };
}

/** A Bot turn on a subscription CLI: the Bot-only account's directory, or a refusal with the reason (never Code's login). */
export function botCliRuntime(store: InstanceStore, craneHome: string, bot: { id: string; name?: string }, binding: BotRuntimeBinding & { subscriptionAgent: BotSubscriptionAgent }): { profileDir: string; instance: ProviderInstance } {
  if (!binding.subscriptionInstanceId && binding.cliProfileMode !== "isolated") throw unavailable(BOT_CLI_INHERIT_RETIRED);
  const inst = binding.subscriptionInstanceId ? store.get(binding.subscriptionInstanceId) : ensureBotCliInstance(store, craneHome, bot, binding.subscriptionAgent);
  const refusal = botCliInstanceError(inst, binding.subscriptionAgent);
  if (refusal) throw unavailable(refusal);
  if (!inst!.enabled) throw unavailable(`CLI 账号「${inst!.displayName}」已停用，请在号池里启用后再用。`);
  return { profileDir: inst!.profileDir!, instance: inst! };
}
