/** Which adapter serves which kind of channel. Options never hold secrets; the token is passed separately. */
import { TelegramAdapter } from "./telegram.ts";
import { DiscordAdapter } from "./discord.ts";
import { LarkAdapter } from "./lark.ts";
import { WebhookAdapter } from "./webhook.ts";
import { SlackSocketAdapter } from "./slack-socket.ts";
import type { ChannelAdapter, ChannelKind } from "./types.ts";

export type AdapterFactory = (kind: ChannelKind, token: string, options: Record<string, string>) => ChannelAdapter;

export const makeAdapter: AdapterFactory = (kind, token, options) => {
  if (kind === "telegram") return new TelegramAdapter({ token, apiBase: options.apiBase });
  if (kind === "discord") return new DiscordAdapter({ token, apiBase: options.apiBase, gatewayUrl: options.gatewayUrl });
  if (kind === "lark") return new LarkAdapter({ token, apiBase: options.apiBase, region: options.region, seenFile: options.seenFile });
  if (kind === "slack-socket") return new SlackSocketAdapter({
    token, botToken: options.botToken, apiBase: options.apiBase, channelId: options.channelId, threadTs: options.threadTs,
  });
  if (kind === "webhook") return new WebhookAdapter({ url: token, format: options.format });
  throw Object.assign(new Error(`channel kind ${kind} is not available yet`), { status: 400 });
};
