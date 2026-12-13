import type { BotItem, BotSubscriptionAgent } from "../../lib/types/bot.ts";

const CLI_LABEL: Record<BotSubscriptionAgent, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  antigravity: "Antigravity",
  copilot: "GitHub Copilot",
  opencode: "OpenCode",
};

export const SUBSCRIPTION_CLI_OPTIONS = (Object.keys(CLI_LABEL) as BotSubscriptionAgent[])
  .map((id) => ({ id, label: CLI_LABEL[id] }));

// Reflect the persisted binding, not an unsaved selection or a claim about login status.
export function savedBotSource({ runtimeBinding: binding, computeHost, hasBotApiKey, url }: BotItem) {
  switch (binding?.credentialSource) {
    case "subscription-cli":
      if (binding.cliProfileMode === "inherit") return "本机登录仅限 Code";
      return binding.subscriptionAgent ? `订阅 CLI · ${CLI_LABEL[binding.subscriptionAgent]}` : "订阅 CLI";
    case "bot-api": return "Bot 专用 API";
    case "pool": return binding.poolCredential ? "Bot 号池 · 固定凭据" : "Bot 号池 · 自动选择";
    default:
      if (computeHost?.gatewayUrl) return hasBotApiKey ? "主机网关 · Bot 专用 Key" : "主机网关";
      return url ? "原生端点" : "未绑定";
  }
}
