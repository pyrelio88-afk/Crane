/**
 * RL1 复审 S-1/S-2：号池里「模型不支持」标记属于记录它时用的那份凭证。
 * 插件（OAuth）账号的凭证身份是 `插件 id:不透明 handle`；用户重新登录或重新导入后拿到新 handle，
 * 旧凭证留下的标记（例如凭证缺失被误判成 model_not_found）就不再适用。
 * 后台自动续期 token 不换 handle，所以合法标记不会因续期被清掉。
 */
import type { AccountConfig } from "./types.ts";

/** Credential identity of a plugin-backed pool slot (`pluginId:handle`); undefined for every other slot. */
export function pluginCredKey(cfg: AccountConfig): string | undefined {
  const acc = (cfg as { pluginAccount?: { id?: unknown; handle?: unknown } }).pluginAccount;
  return typeof acc?.id === "string" && typeof acc.handle === "string" ? `${acc.id}:${acc.handle}` : undefined;
}

interface ProviderAccounts {
  id: string;
  accounts?: Array<{ id: string; plugin?: { id: string; handle: string } }>;
}

/**
 * Plugin accounts a pool edit re-bound to a new handle (same provider and account id, different handle),
 * as `pluginId:newHandle`. Their pool slots keep the same id, so the old marks would otherwise be read back.
 */
export function reboundPluginAccounts(before: ProviderAccounts[], after: ProviderAccounts[]): Set<string> {
  const out = new Set<string>();
  for (const p of after) {
    const old = before.find((x) => x.id === p.id);
    for (const a of p.accounts ?? []) {
      const prev = old?.accounts?.find((x) => x.id === a.id)?.plugin;
      if (a.plugin && prev && (prev.id !== a.plugin.id || prev.handle !== a.plugin.handle)) out.add(`${a.plugin.id}:${a.plugin.handle}`);
    }
  }
  return out;
}

/**
 * When a slot's "model not supported" mark for `model` ends, if it is still in force (RB1 / BC-12).
 * The one judgement shared by AccountPool.unusable and the gateway's candidate order.
 */
export function unsupportedUntil(st: { unsupported?: Record<string, number> } | undefined, model: string, now: number): number | undefined {
  const until = st?.unsupported?.[model] ?? 0;
  return until > now ? until : undefined;
}
