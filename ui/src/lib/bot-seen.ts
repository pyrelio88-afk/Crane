/*
 * Unread activity per Bot (R2a S-1), moved out of the old Bot list (modes/bot/BotRosterSidebar) so the unified
 * sidebar's Bot rows show the same dot. Logic and storage are unchanged: key `crane_bot_seen_v1` maps a Bot id to the
 * time it was last seen. Core keeps no unread counter, so unread = activity after the last time the Bot was opened
 * here, and a Bot seen for the first time counts as read.
 */
import { useCallback, useEffect, useState } from "react";
import { readWorkspacePreference, writeWorkspacePreference } from "./workspace-preferences.ts";

export const BOT_SEEN_KEY = "crane_bot_seen_v1";

interface SeenBot { id: string; lastActivityAt?: number }
type SeenMap = Readonly<Record<string, number>>;

/** Pure rule: the open Bot is never unread; otherwise unread when its activity is newer than when it was last seen. */
export function isBotUnread(bot: SeenBot, seen: SeenMap, openId: string | null): boolean {
  if (openId === bot.id) return false;
  return Boolean(bot.lastActivityAt && seen[bot.id] !== undefined && bot.lastActivityAt > seen[bot.id]);
}

/** Tracks what was seen (first sight = read; opening a Bot marks it read) and returns the unread test. */
export function useBotSeen<T extends SeenBot>(bots: readonly T[], openId: string | null): (bot: T) => boolean {
  const [seen, setSeen] = useState<Record<string, number>>(() => readWorkspacePreference<Record<string, number>>(BOT_SEEN_KEY, {}));
  useEffect(() => {
    const missing = bots.filter((bot) => seen[bot.id] === undefined);
    if (!missing.length) return;
    const next = { ...seen };
    for (const bot of missing) next[bot.id] = bot.lastActivityAt ?? Date.now();
    setSeen(next);
    writeWorkspacePreference(BOT_SEEN_KEY, next);
    // Same trigger as the old list: runs when the Bot list changes, not when `seen` does.
  }, [bots]);
  const openActivity = bots.find((item) => item.id === openId)?.lastActivityAt;
  useEffect(() => {
    if (!openId) return;
    const at = Math.max(Date.now(), openActivity ?? 0);
    setSeen((prev) => {
      const next = { ...prev, [openId]: at };
      writeWorkspacePreference(BOT_SEEN_KEY, next);
      return next;
    });
  }, [openId, openActivity]);
  return useCallback((bot: T) => isBotUnread(bot, seen, openId), [seen, openId]);
}
