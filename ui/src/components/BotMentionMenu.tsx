import React from "react";
import { CraneBotAvatar } from "./CraneBotAvatar.tsx";
import type { BotItem } from "../lib/types/bot.ts";

export interface AtMentionMatch {
  start: number;
  end: number;
  query: string;
}

/** Matches an active `@query` token immediately before the caret (start of input or preceded by whitespace). */
export function atMentionQuery(text: string, caret: number): AtMentionMatch | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = /(?:^|\s)(@([^\s@]*))$/.exec(before);
  if (!match) return null;
  const token = match[1];
  return {
    start: safeCaret - token.length,
    end: safeCaret,
    query: match[2] ?? "",
  };
}

/** Filters visible non-persona Bots matching the `@` query by name or presetId. */
export function filterMentionBots(query: string, bots: ReadonlyArray<BotItem>): BotItem[] {
  const q = query.trim().normalize("NFKC").toLowerCase();
  return bots.filter((bot) => {
    if (bot.kind === "persona") return false;
    if (!q) return true;
    return bot.name.normalize("NFKC").toLowerCase().includes(q)
      || Boolean(bot.presetId?.toLowerCase().includes(q));
  });
}

function visibleBotsLongestFirst(bots: ReadonlyArray<BotItem>): BotItem[] {
  return [...bots]
    .filter((b) => b.kind !== "persona")
    .sort((a, b) => b.name.length - a.name.length);
}

/**
 * Matches an explicit leading `@<botName> <prompt>` at the start of a composer submission.
 * Never intercepts normal Code prompts containing `@Injectable`, `@param`, `@scope/pkg`, or unknown `@foo`.
 */
export function resolveLeadingBotMention(
  text: string,
  bots: ReadonlyArray<BotItem>,
  pickedBot?: { id: string; name: string } | null,
): { bot: BotItem; prompt: string } | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("@")) return null;
  const visible = visibleBotsLongestFirst(bots);
  if (!visible.length) return null;

  const candidates = pickedBot
    ? [
        ...visible.filter((b) => b.id === pickedBot.id),
        ...visible.filter((b) => b.id !== pickedBot.id),
      ]
    : visible;

  for (const bot of candidates) {
    const names = pickedBot && pickedBot.id === bot.id && pickedBot.name !== bot.name
      ? [pickedBot.name, bot.name]
      : [bot.name];
    for (const rawName of names) {
      const name = rawName.trim();
      if (!name) continue;
      const prefix = `@${name}`;
      if (trimmed.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
      const rest = trimmed.slice(prefix.length);
      if (!rest || !/^\s/.test(rest)) continue;
      const prompt = rest.trim();
      if (!prompt) continue;
      return { bot, prompt };
    }
  }
  return null;
}

/** Detects when the user entered `@<knownBot>` at the start with no prompt text after it. */
export function findEmptyLeadingBotMention(
  text: string,
  bots: ReadonlyArray<BotItem>,
  pickedBot?: { id: string; name: string } | null,
): BotItem | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("@")) return null;
  const visible = visibleBotsLongestFirst(bots);
  const candidates = pickedBot
    ? [...visible.filter((b) => b.id === pickedBot.id), ...visible.filter((b) => b.id !== pickedBot.id)]
    : visible;
  for (const bot of candidates) {
    const name = (pickedBot?.id === bot.id ? pickedBot.name : bot.name).trim();
    if (!name) continue;
    if (trimmed.toLowerCase() === `@${name.toLowerCase()}`) return bot;
  }
  return null;
}

export function BotMentionMenu({
  bots,
  activeIndex = 0,
  id,
  onSelect,
  onHover,
}: {
  bots: ReadonlyArray<BotItem>;
  activeIndex?: number;
  id?: string;
  onSelect: (bot: BotItem) => void;
  onHover?: (index: number) => void;
}) {
  if (!bots.length) return null;
  const listId = id ?? "crane-bot-mention-menu";
  const active = Math.min(Math.max(activeIndex, 0), bots.length - 1);
  const nameCounts = new Map<string, number>();
  for (const bot of bots) {
    const key = bot.name.trim().normalize("NFKC").toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  return (
    <div className="crane-mention-menu mb-2 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-2.5">
      <div role="listbox" id={listId} aria-label="派发给 Bot">
        {bots.map((bot, index) => (
          <div
            key={bot.id}
            id={`${listId}-${bot.id}`}
            role="option"
            aria-selected={index === active}
            data-active={index === active || undefined}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => onHover?.(index)}
            onClick={() => onSelect(bot)}
            className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-sm)] px-3.5 py-2.5 text-left text-xs hover:bg-[var(--surface-2)] ${index === active ? "bg-[var(--surface-2)]" : ""}`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <CraneBotAvatar
                seed={bot.id}
                name={bot.name}
                shape={bot.avatarShape}
                color={bot.avatarColor}
                avatar={bot.avatar}
                size={18}
                follow={false}
                still
              />
              <span className="truncate font-medium text-[var(--fg)]">@{bot.name}</span>
              {(nameCounts.get(bot.name.trim().normalize("NFKC").toLowerCase()) ?? 0) > 1 && bot.accountHandle && (
                <span className="truncate text-[var(--fg-3)]">{bot.accountHandle}</span>
              )}
              {(bot.description || bot.presetId) && (
                <span className="truncate text-[var(--fg-3)]">{bot.description || bot.presetId}</span>
              )}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
