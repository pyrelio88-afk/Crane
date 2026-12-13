import React, { useMemo, useState } from "react";
import { useAppReduceMotion } from "../../avatar/motionPrefs.ts";
import { labels, welcome } from "../../avatar/turnPose.ts";
import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { CopyReplyButton } from "../../components/VoiceCaretButton.tsx";
import type { BotItem } from "../../lib/types/bot.ts";
import { useAppStore } from "../../store/app-store.ts";
import { StreamingMessage } from "../../stream/StreamingMessage.tsx";
import { isFeltBot, isPlushBot } from "./felt-bot.ts";
import type { Visual } from "./useBotGesture.ts";

export type ChatEvent = {
  id: string | number;
  type: "user" | "assistant" | "error";
  text: string;
  liveTurnId?: string;
  stableTurnId?: string;
  streaming?: boolean;
  /** RB2 BU-09: the turn was stopped; text is the part streamed before the stop. */
  status?: "cancelled" | "limit";
};

const BOT_AGENT_STARTERS = [
  "检查当前工作区环境与可用工具",
  "帮我整理项目目录结构与关键入口",
  "执行一次只读健康检查并汇报结果",
] as const;

const BOT_CHAT_STARTERS = [
  "用三句话介绍你最擅长的协作方式",
  "帮我把这段零散想法整理成清晰清单",
  "给我一个可直接执行的下一步方案",
] as const;

export function BotWelcome({ bot, paused, running, onStart }: {
  bot: BotItem;
  paused: boolean;
  running: boolean;
  onStart: (prompt: string) => void;
}) {
  const [poke, setPoke] = useState(0);
  const greeting = useMemo(() => welcome(poke), [poke]);
  const reduceMotion = useAppReduceMotion();
  const felt = isFeltBot(bot);
  const blocked = useAppStore((s) => s.openOverlayCount > 0 || s.approvals.some((item) => item.botId === bot.id));
  const plush = isPlushBot(bot);
  const still = plush && (running || paused || blocked);
  const starters = bot.runtimeBinding?.mode === "agent" ? BOT_AGENT_STARTERS : BOT_CHAT_STARTERS;
  return (
    <div className="crane-bot-chat-welcome">
      <button type="button" aria-disabled={still || undefined}
        onClick={() => { if (!still) setPoke((n) => n + 1); }}
        title={still ? undefined : "点击戳一戳互动"}
        aria-label={`与 ${bot.name} 形象互动`}
        className="crane-bot-hero-btn">
        {/* Keep the hover-lift wrapper off the managed figure, and off every reduced-motion face. */}
        <span className={`${felt || still || reduceMotion ? "" : "crane-bot-hero-inner"} flex h-full w-full items-center justify-center`}>
          <CraneBotAvatar seed={bot.id} name={bot.name} avatar={bot.avatar} shape={bot.avatarShape} color={bot.avatarColor}
            avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
            size={112} follow={plush ? false : "near"} still={still} gesture={plush ? greeting : undefined}
            thinking={!plush && running} poke={poke} greetOnMount={!felt} />
        </span>
      </button>
      <h2 className="crane-empty-title">和 {bot.name} 开始对话</h2>
      <div className="crane-starter-chips">
        {starters.map((prompt) => (
          <button key={prompt} type="button" className="crane-starter-chip" onClick={() => onStart(prompt)}>
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}

export function BotReply({ bot, event, perfCls, recent, visual, activity }: {
  bot: BotItem;
  event: ChatEvent;
  perfCls: string;
  recent: boolean;
  visual: Visual | null;
  activity: string;
}) {
  const plush = isPlushBot(bot);
  const owned = visual && event.type === "assistant" && event.id === visual.turn.source.requestId + ":reply" &&
    (!event.streaming || event.liveTurnId === visual.turn.streamId) ? visual : null;
  const turnKey = event.liveTurnId || event.stableTurnId || `bot:${bot.id}:${event.id}`;
  return (
    <div data-event-id={event.id} className={`crane-bot-turn ${perfCls}`} data-streaming={event.streaming ? "true" : undefined}>
      <CraneBotAvatar seed={bot.id} name={bot.name} shape={bot.avatarShape} color={bot.avatarColor} avatar={bot.avatar} size={28}
        avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
        gesture={plush ? owned?.view : undefined} follow={plush ? false : "near"}
        still={plush ? !owned || owned.still : !recent}
        thinking={!plush && Boolean(event.streaming) && !event.text} streaming={!plush && Boolean(event.streaming) && Boolean(event.text)}
        ring="var(--bc-bg)" className="crane-bot-turn-face" />
      <div className="crane-bot-turn-bubble min-w-0">
        <StreamingMessage turnId={turnKey} staticText={event.text} streaming={Boolean(event.streaming)} showPlaceholder={!owned} />
        {event.streaming && <p className="mt-1 text-xs text-[var(--fg-2)]" data-phase-label aria-hidden={owned ? true : undefined}>
          {owned ? (owned.view.phase === "tool" && activity || labels[owned.view.phase]) : "进行中"}
        </p>}
        {event.status === "cancelled" && !event.streaming && <p className="mt-1 text-xs text-[var(--fg-2)]">{event.text ? "已停止" : "已停止 · 未产生回复"}</p>}
        {event.status === "limit" && !event.streaming && <p className="mt-1 text-xs text-[var(--fg-2)]" role="status">回复达到模型输出上限，未写完；可以发「继续」接着写</p>}
        {event.type === "assistant" && !event.streaming && event.text && (
          <div className="crane-msg-toolbar">
            <CopyReplyButton text={event.text} />
          </div>
        )}
      </div>
    </div>
  );
}
