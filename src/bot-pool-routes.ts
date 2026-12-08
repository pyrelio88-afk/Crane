/**
 * iter-1203 P0-3：Bot 「号池」凭据来源的 HTTP 处理（server.ts 只做路由）。
 * - 绑定校验：只接受已对这个 Bot 放行的渠道，以及这个渠道里确实有的 Key / 账号。
 * - 选项：已放行渠道（id、名称、模型、Key 别名与末 4 位——绝不含 Key）+ 可以放行的渠道。
 * - 一键迁入：用户确认后把 Bot 专用 Key 移入号池（按指纹去重），Bot 改用号池里的这把 Key；响应不回显 Key。
 */
import type { BotRuntimeBinding, BotSubscriptionAgent } from "./bot-compute.ts";
import { BOT_SUBSCRIPTION_AGENTS, resolveBotApiProviderConfig, startBotSubscriptionLogin, validateBotRuntimeBinding } from "./bot-compute.ts";
import { attachBotCliAccount, BOT_CLI_INHERIT_RETIRED, ensureBotCliInstance } from "./bot-cli-accounts.ts";
import type { Crane } from "./engine.ts";
import { baseAddress, type ProviderVault, type VaultProvider } from "./vault.ts";
import { BOT_ALLOW_RE } from "./vault-pins.ts";
import { keyFingerprint } from "./accounts.ts";
import { botOptions, openToBot } from "./vault-bots.ts";
import { crossPurposeError, purposeOf } from "./pool-purpose.ts";

/** Why a "pool" binding cannot be saved for this Bot, or undefined when it can (or is not a pool binding). */
export function botPoolBindingError(vault: ProviderVault, botId: string, binding: BotRuntimeBinding): string | undefined {
  if (binding.credentialSource !== "pool") return undefined;
  const p = vault.get(binding.poolProvider ?? "");
  const label = p?.name ?? binding.poolProvider;
  if (p && purposeOf(p) !== "bot") return crossPurposeError("channel", p.name, "code").message; // 统一号池：迁移后归 Code 的渠道，Bot 要重新选择
  if (!openToBot(vault, p, botId)) return `渠道「${label}」还没有对这个 Bot 放行，请先在号池里放行。`;
  const cred = binding.poolCredential;
  if (cred && !p.keys.some((k) => k.id === cred && !k.only) && !(p.accounts ?? []).some((a) => a.id === cred && !a.only)) return "选择的 Key / 账号不在这个渠道里";
  return undefined;
}

type BotBindingOwner = Pick<Crane, "vault" | "providerInstances" | "home">;

/**
 * One check for every route that saves a Bot's runtimeBinding (POST /api/bots, PATCH /api/bots/:id, PATCH …/compute):
 * shape; a pool binding may not reach a closed / Code channel or a role-only key; a subscription CLI runs on a Bot-only
 * CLI account, never on the machine's default login (统一号池 S4). Returns the binding to store, or the refusal.
 */
export function checkBotBinding(crane: BotBindingOwner, bot: { id: string; name?: string }, raw: unknown): { binding: BotRuntimeBinding } | { error: string } {
  const binding = validateBotRuntimeBinding(raw);
  const refusal = botPoolBindingError(crane.vault, bot.id, binding);
  if (refusal) return { error: refusal };
  try { return { binding: attachBotCliAccount(crane.providerInstances, crane.home, bot, binding) }; }
  catch (e: any) { if (e?.status === 400) return { error: String(e.message) }; throw e; }
}

/**
 * LV-R02: a plain PATCH /api/bots/:id that carries a runtimeBinding gets the same checks as PATCH …/compute.
 * `hasBotApiKey` follows the stored key only. Mutates `patch` (the checked binding); returns the refusal, if any.
 */
export function checkBotPatch(crane: BotBindingOwner, bot: { id: string; name?: string }, patch: Record<string, unknown>): string | undefined {
  delete patch.hasBotApiKey;
  if (patch.runtimeBinding === undefined) return undefined;
  const r = checkBotBinding(crane, bot, patch.runtimeBinding);
  if ("error" in r) return r.error;
  patch.runtimeBinding = r.binding;
  return undefined;
}

/**
 * POST /api/bots/:id/compute/login-cli: the login always lands in the Bot's isolated directory, which is (or becomes) its
 * Bot-only CLI account. Asking for "inherit" (the machine's default login, Code's) is refused with the reason.
 */
export function botCliLoginRoute(crane: BotBindingOwner & Pick<Crane, "bots" | "audit">, botId: string, body: any, by: string): { status: number; body: unknown } {
  const bot = crane.bots.get(botId);
  if (!bot) return { status: 404, body: { error: "no such bot" } };
  const agent = typeof body?.agent === "string" && body.agent.trim() ? body.agent.trim() : bot.runtimeBinding?.subscriptionAgent;
  if (!agent || !(BOT_SUBSCRIPTION_AGENTS as readonly string[]).includes(agent)) return { status: 400, body: { error: `agent must be one of ${BOT_SUBSCRIPTION_AGENTS.join(", ")}` } };
  if (body?.cliProfileMode === "inherit") return { status: 400, body: { error: BOT_CLI_INHERIT_RETIRED, code: "bot_cli_inherit_retired" } };
  const inst = ensureBotCliInstance(crane.providerInstances, crane.home, bot, agent as BotSubscriptionAgent);
  const result = startBotSubscriptionLogin(crane.home, botId, agent as BotSubscriptionAgent, typeof body?.launch === "boolean" ? body.launch : undefined);
  crane.audit.append("bot_cli_login_started", { botId, agent, cliProfileMode: "isolated", instanceId: inst.id, by });
  return { status: 200, body: { ok: true, ...result, instanceId: inst.id } };
}

/** LV-R09: usage rows name who used them (a role or Bot by its name, the local gateway), not only the protocol. */
export function usageRowNames<R extends { role: string }>(crane: Pick<Crane, "agents" | "agent" | "bots">, rows: R[]): (R & { roleName: string })[] {
  const name = (who: string) => who === "gateway" ? "本地网关" : crane.agents.has(who) ? crane.agent(who).role.name
    : who.startsWith("bot-") ? crane.bots.get(who.slice(4))?.name ?? who : who;
  return rows.map((r) => ({ ...r, roleName: name(r.role) }));
}

export function botPoolOptions(vault: ProviderVault, botId: string) {
  const open = botOptions(vault, botId);
  const closed = vault.list().filter((p) => !p.owner && purposeOf(p) === "bot" && p.enabled && !open.some((o) => o.id === p.id) && !vault.isRetiredGateway(p))
    .map((p) => ({ id: p.id, name: p.name }));
  return { providers: open, closed };
}

type BotPoolOwner = Pick<Crane, "bots" | "botRuntimeCredentials" | "changePool" | "audit" | "vault">;

export function moveBotKeyToPool(crane: BotPoolOwner, botId: string, body: { confirm?: unknown }, by: string): { status: number; body: unknown } {
  const bot = crane.bots.get(botId);
  if (!bot) return { status: 404, body: { error: "no such bot" } };
  if (body.confirm !== true) return { status: 400, body: { error: "迁入号池需要确认（confirm: true）" } };
  const binding = bot.runtimeBinding;
  const apiKey = crane.botRuntimeCredentials.getApiKey(botId);
  if (!apiKey && binding?.credentialSource === "pool" && binding.poolProvider && binding.poolCredential && !botPoolBindingError(crane.vault, botId, binding)) {
    // LV-R04: already moved (the Bot keeps no copy afterwards): asking again is a no-op, not an error.
    return { status: 200, body: { bot, providerId: binding.poolProvider, created: false } };
  }
  if (!binding || (binding.credentialSource !== "bot-api" && binding.credentialSource !== "pool") || !apiKey) {
    return { status: 400, body: { error: "这个 Bot 没有可迁入的专用 API Key" } };
  }
  const cfg = resolveBotApiProviderConfig({ ...binding, credentialSource: "bot-api" }, apiKey);
  const moved = crane.changePool((vault) => adoptBotKey(vault, botId, {
    name: `${bot.name} · Bot 迁入`.slice(0, 60), protocol: cfg.provider, baseUrl: cfg.baseUrl, key: apiKey,
    ...(binding.botApiModel ? { model: binding.botApiModel } : {}),
    ...(cfg.apiKeyAuth ? { apiKeyAuth: cfg.apiKeyAuth } : {}), ...(cfg.headers ? { headers: cfg.headers } : {}),
  }));
  const next: BotRuntimeBinding = {
    ...binding, credentialSource: "pool", poolProvider: moved.providerId, poolCredential: moved.keyId,
    ...(binding.botApiModel ? { poolModel: binding.botApiModel } : {}),
  };
  // BX-C08: the binding written here passes the same check as one the user saves; otherwise the Bot keeps its own key path.
  const refusal = botPoolBindingError(crane.vault, botId, next);
  if (refusal) return { status: 409, body: { error: refusal, providerId: moved.providerId } };
  // LV-R04: the key now lives in the pool only, so removing it there takes it back; the Bot keeps no copy of its own.
  crane.botRuntimeCredentials.clearApiKey(botId);
  const updated = crane.bots.update(botId, { runtimeBinding: next, hasBotApiKey: crane.botRuntimeCredentials.hasApiKey(botId) });
  crane.audit.append("bot_api_key_moved_to_pool", { botId, providerId: moved.providerId, created: moved.created, by });
  return { status: 200, body: { bot: updated, providerId: moved.providerId, created: moved.created } };
}

const badInput = (message: string) => Object.assign(new Error(message), { status: 400 });

/**
 * Open (or close) one channel to one Bot. Only the user's explicit action calls this; nothing opens a channel
 * to every Bot at once.
 */
function allowBot(vault: ProviderVault, id: string, botId: string, allow: boolean): VaultProvider {
  if (typeof botId !== "string" || !BOT_ALLOW_RE.test(botId)) throw badInput("botId is invalid");
  if (typeof allow !== "boolean") throw badInput("allow must be a boolean");
  return vault.editProvider(id, (p) => {
    if (p.owner && allow) throw badInput("这个渠道是某个角色专属的，不能对 Bot 放行");
    if (allow && purposeOf(p) !== "bot") throw badInput("这个渠道归 Code 使用，不能对 Bot 放行；要给 Bot 用，请以「Bot」用途重新添加");
    const set = new Set(p.botAllow ?? []);
    if (allow) set.add(botId); else set.delete(botId);
    if (set.size) p.botAllow = [...set]; else delete p.botAllow;
    return p;
  });
}

/** POST /api/pool/:id/bots — the route body, so server.ts only routes. */
export function allowBotRoute(crane: Pick<Crane, "bots" | "changePool" | "audit" | "vault">, pid: string, b: any, by: string): { status: number; body: unknown; botId?: string } {
  if (typeof b?.botId !== "string" || !crane.bots.get(b.botId)) return { status: 404, body: { error: "no such bot" } };
  crane.changePool((vault) => allowBot(vault, pid, b.botId, b.allow));
  crane.audit.append(b.allow ? "pool_bot_allowed" : "pool_bot_closed", { providerId: pid, botId: b.botId, by });
  return { status: 200, body: { ok: true, botAllow: crane.vault.get(pid)?.botAllow ?? [] }, botId: b.botId };
}

/**
 * Move a Bot's own API key into the pool. Deduplicated by key fingerprint: when the key is already in a channel
 * that channel is reused. A new channel is kept out of roles' shared "*" pool (noStandIn) and opened to this Bot only.
 */
function adoptBotKey(vault: ProviderVault, botId: string, input: { name: string; protocol: "openai" | "anthropic" | "openai-responses"; baseUrl: string; key: string; model?: string; apiKeyAuth?: "x-api-key" | "bearer" | "api-key"; headers?: Record<string, string> }): { providerId: string; keyId: string; created: boolean } {
  const fp = keyFingerprint(String(input.key ?? "").trim());
  const base = baseAddress(input.baseUrl);
  // BX-C08: reuse a channel only when the matching key is one a Bot may run on (enabled, not limited to a role) and opening
  // the channel to this Bot hands it nothing else: it is already open to this Bot, or this key is all the channel holds.
  // Otherwise the key gets its own Bot-only channel — the user agreed to move the Bot's key, not to share the pool's other keys.
  const usableKey = (p: VaultProvider) => p.keys.find((k) => k.fp === fp && k.enabled && !k.only);
  const existing = vault.list().find((p) => !p.owner && purposeOf(p) === "bot" && p.enabled && !vault.isRetiredGateway(p) && baseAddress(p.baseUrl) === base && usableKey(p)
    && ((p.keys.length === 1 && !(p.accounts ?? []).length) || openToBot(vault, p, botId)));
  if (existing) {
    allowBot(vault, existing.id, botId, true);
    return { providerId: existing.id, keyId: usableKey(existing)!.id, created: false };
  }
  const p = vault.add({ name: input.name, protocol: input.protocol, baseUrl: base, key: input.key, keyName: "Bot 迁入", noStandIn: true, purpose: "bot",
    ...(input.model ? { defaultModel: input.model, models: [input.model] } : {}) });
  if (input.apiKeyAuth || input.headers) vault.editProvider(p.id, (q) => {
    if (input.apiKeyAuth) q.apiKeyAuth = input.apiKeyAuth;
    if (input.headers && Object.keys(input.headers).length) q.headers = { ...input.headers };
  });
  allowBot(vault, p.id, botId, true);
  return { providerId: p.id, keyId: p.keys[0].id, created: true };
}
