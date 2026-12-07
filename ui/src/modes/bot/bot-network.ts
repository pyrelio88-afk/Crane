import type { BotItem } from "../../lib/types/bot.ts";

/** How a web Bot reaches the network, as shown in the view bar and the inspector. */
export type BotNetworkLabel = "system" | "direct" | "proxy" | "blocked";
export const NETWORK_LABELS: Record<BotNetworkLabel, { short: string; tiny: string; long: string }> = {
  system: { short: "经系统代理", tiny: "系统", long: "跟随系统代理：此 Bot 使用这台电脑的系统代理设置（例如 Clash）" },
  direct: { short: "直连", tiny: "直连", long: "直连：此 Bot 不经过任何代理" },
  proxy: { short: "专用代理", tiny: "专用", long: "专用代理：仅经此 Bot 的代理连接，代理不可用时停止加载" },
  blocked: { short: "代理不匹配", tiny: "受阻", long: "网页与账号的代理配置不匹配，已停止加载" },
};
/** Core resolves it (webNetworkMode); older payloads fall back to the stored fields. */
export function botNetworkOf(bot: BotItem): BotNetworkLabel {
  if (bot.webNetworkMode) return bot.webNetworkMode;
  if (bot.hasProxy || bot.webProxyProtected) return "proxy";
  return bot.networkMode ?? "system";
}
