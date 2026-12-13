import { parseBotAvatarSpec, resolveBotShape } from "../../lib/bot-appearance.ts";
import { parseSealSpec } from "../../lib/avatar-theme.ts";
import type { BotItem } from "../../lib/types/bot.ts";

/** Only built-in shapes own a foreground rig; never animate an uploaded image as a puppet. */
export function isPlushBot(bot: BotItem) {
  return !bot.avatar?.startsWith("data:image/") && !parseSealSpec(bot.avatar);
}

/** Match CraneBotAvatar's resolved artwork, including legacy shape specs. */
export function isFeltBot(bot: BotItem) {
  if (!isPlushBot(bot)) return false;
  const shape = bot.avatarShape ?? parseBotAvatarSpec(bot.avatar)?.shape;
  return resolveBotShape(bot.id, shape, { name: bot.name, avatar: bot.avatar }) === "crane";
}
