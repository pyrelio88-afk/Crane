/**
 * 频道（IM channels）：把一个角色绑到外部聊天软件里的一个机器人上。
 * 每个平台实现同一个适配器接口；流式回复、分段、节流和状态行都由 stream.ts 统一处理，
 * 适配器只管「发一条 / 改一条 / 定稿 / 发审批按钮」这些平台动作。
 * Patterns studied from OpenClaw's channel docs and Codync's discord bridge; reimplemented here.
 */
export type ChannelKind = "telegram" | "discord" | "lark" | "slack-socket" | "webhook";
export const CHANNEL_KINDS: ChannelKind[] = ["telegram", "discord", "lark", "slack-socket", "webhook"];

/** What a platform allows: the longest message, and how often one chat may be edited. */
export interface PlatformLimits { maxLen: number; minEditMs: number }

export interface InboundMessage {
  chatId: string;
  userId: string;
  userName?: string;
  text: string;
  /** Direct message with the bot (pairing codes are only accepted here). */
  dm: boolean;
}

export interface ApprovalPrompt { requestId: string; title: string; detail?: string }
export type ApprovalChoice = "once" | "always" | "deny";
export interface ActionEvent { chatId: string; userId: string; requestId: string; choice: ApprovalChoice }

export type ChannelState = "off" | "connecting" | "connected" | "error" | "offline";
export interface ChannelHandlers {
  onMessage(m: InboundMessage): void;
  onAction(a: ActionEvent): void;
  onState(state: ChannelState, error?: string): void;
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  readonly limits: PlatformLimits;
  /** Start receiving (long polling, gateway, webhook…). Resolves once the first connection attempt settles. */
  connect(h: ChannelHandlers): Promise<void>;
  /** Post a new message; resolves with the platform's message id. */
  sendDraft(chatId: string, text: string, final?: boolean): Promise<string>;
  /** Replace the text of a message the bot posted. */
  editDraft(chatId: string, messageId: string, text: string): Promise<void>;
  /** Last edit of a streamed message (platforms with cards drop the "still writing" look here). */
  finalize(chatId: string, messageId: string, text: string): Promise<void>;
  /** Post an approval with buttons (inline keyboard / components / interactive card). */
  askApproval(chatId: string, p: ApprovalPrompt): Promise<string>;
  /** Replace the buttons with the outcome once answered. */
  settleApproval(chatId: string, messageId: string, p: ApprovalPrompt, outcome: string): Promise<void>;
  close(): Promise<void>;
  /** Platforms that push events over HTTP (Lark, generic webhooks) take them here. */
  handleWebhook?(body: unknown, headers: Record<string, string | string[] | undefined>): { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
  /** False for platforms that cannot edit a posted message: replies are sent once, at the end. */
  readonly canEdit?: boolean;
}

/** Thrown by an adapter when the platform says "slow down". The streamer waits and tries again. */
export class RateLimited extends Error {
  retryAfterMs: number;
  constructor(retryAfterMs: number) { super(`rate limited for ${retryAfterMs} ms`); this.name = "RateLimited"; this.retryAfterMs = retryAfterMs; }
}
