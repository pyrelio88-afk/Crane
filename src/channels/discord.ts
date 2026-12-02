/**
 * Discord 机器人：网关（WebSocket）收消息和按钮点击，REST 发消息、PATCH 原地改写。
 * 审批是一行 components 按钮；点击后先回 deferred update（type 6），再把按钮换成结果。
 * 网关连接可注入，测试用内存里的假网关，不连真服务器。
 */
import { callJson, PlatformError } from "./http.ts";
import type { ApprovalChoice, ApprovalPrompt, ChannelAdapter, ChannelHandlers } from "./types.ts";
import { approvalText } from "./telegram.ts";

/** The slice of a WebSocket the gateway client needs. */
export interface GatewaySocket {
  send(data: string): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export interface DiscordOptions { token: string; apiBase?: string; gatewayUrl?: string; openSocket?: (url: string) => GatewaySocket; retryMs?: number }

// GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
export const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

export function approvalComponents(requestId: string, disabled = false) {
  const b = (label: string, c: ApprovalChoice, style: number) => ({ type: 2, style, label, custom_id: `ap:${c}:${requestId}`, disabled });
  return [{ type: 1, components: [b("允许一次", "once", 1), b("总是允许", "always", 2), b("拒绝", "deny", 4)] }];
}

export class DiscordAdapter implements ChannelAdapter {
  readonly kind = "discord" as const;
  readonly limits = { maxLen: 2000, minEditMs: 1100 };
  private opts: DiscordOptions;
  private ws: GatewaySocket | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private seq: number | null = null;
  private closed = false;
  private failures = 0;
  botId = "";
  constructor(opts: DiscordOptions) { this.opts = opts; }

  private rest(path: string, method = "GET", body?: unknown) {
    const base = (this.opts.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
    return callJson(`${base}${path}`, { method, body, headers: { authorization: `Bot ${this.opts.token}` }, secret: this.opts.token });
  }

  async connect(h: ChannelHandlers): Promise<void> {
    h.onState("connecting");
    try {
      const me = await this.rest("/users/@me");
      this.botId = String(me?.id ?? "");
    } catch (e) {
      const err = e as PlatformError;
      h.onState(err.status === 0 ? "offline" : "error", err.message);
      if (err.status === 401) return;
      return this.retry(h);
    }
    this.open(h);
  }

  private retry(h: ChannelHandlers) {
    if (this.closed) return;
    this.failures++;
    const t = setTimeout(() => { void this.connect(h); }, Math.min(60_000, (this.opts.retryMs ?? 2000) * 2 ** Math.min(this.failures - 1, 5)));
    t.unref?.();
  }

  private open(h: ChannelHandlers) {
    if (this.closed) return;
    const url = this.opts.gatewayUrl ?? "wss://gateway.discord.gg/?v=10&encoding=json";
    const ws = this.opts.openSocket ? this.opts.openSocket(url) : (new WebSocket(url) as unknown as GatewaySocket);
    this.ws = ws;
    ws.onmessage = (ev) => {
      let p: any;
      try { p = JSON.parse(String(ev.data)); } catch { return; }
      if (typeof p.s === "number") this.seq = p.s;
      if (p.op === 10) {
        if (this.beat) clearInterval(this.beat);
        this.beat = setInterval(() => ws.send(JSON.stringify({ op: 1, d: this.seq })), Number(p.d?.heartbeat_interval) || 41_250);
        this.beat.unref?.();
        ws.send(JSON.stringify({ op: 2, d: { token: this.opts.token, intents: DISCORD_INTENTS, properties: { os: process.platform, browser: "crane", device: "crane" } } }));
      } else if (p.op === 1) ws.send(JSON.stringify({ op: 1, d: this.seq }));
      else if (p.op === 0 && p.t === "READY") { this.failures = 0; h.onState("connected"); }
      else if (p.op === 0 && p.t === "MESSAGE_CREATE") {
        const m = p.d;
        if (!m?.author || m.author.bot || typeof m.content !== "string" || !m.content.trim()) return;
        // In servers, only messages that mention the bot; in DMs, everything.
        const dm = !m.guild_id;
        const mention = new RegExp(`<@!?${this.botId}>`, "g");
        if (!dm && !(this.botId && mention.test(m.content))) return;
        h.onMessage({ chatId: String(m.channel_id), userId: String(m.author.id), userName: m.author.username, text: m.content.replace(mention, "").trim(), dm });
      } else if (p.op === 0 && p.t === "INTERACTION_CREATE") {
        const it = p.d;
        const pick = /^ap:(once|always|deny):([\w-]{1,64})$/.exec(String(it?.data?.custom_id ?? ""));
        void this.rest(`/interactions/${it.id}/${it.token}/callback`, "POST", { type: 6 }).catch(() => {});
        const user = it?.member?.user ?? it?.user;
        if (pick && user) h.onAction({ chatId: String(it.channel_id), userId: String(user.id), choice: pick[1] as ApprovalChoice, requestId: pick[2] });
      } else if (p.op === 7 || p.op === 9) ws.close();
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      if (this.beat) { clearInterval(this.beat); this.beat = null; }
      if (this.closed) return;
      // 4004 = bad token, 4014 = intents not enabled in the developer portal: stop and say so.
      if (ev?.code === 4004 || ev?.code === 4014) return h.onState("error", ev.code === 4004 ? "token rejected" : "Message Content intent is not enabled for this bot");
      h.onState("offline", "gateway closed");
      this.retry(h);
    };
  }

  async sendDraft(chatId: string, text: string) {
    const r = await this.rest(`/channels/${chatId}/messages`, "POST", { content: text, allowed_mentions: { parse: [] } });
    return String(r.id);
  }
  async editDraft(chatId: string, messageId: string, text: string) {
    await this.rest(`/channels/${chatId}/messages/${messageId}`, "PATCH", { content: text, allowed_mentions: { parse: [] } });
  }
  finalize(chatId: string, messageId: string, text: string) { return this.editDraft(chatId, messageId, text); }
  async askApproval(chatId: string, p: ApprovalPrompt) {
    const r = await this.rest(`/channels/${chatId}/messages`, "POST", { content: approvalText(p), components: approvalComponents(p.requestId), allowed_mentions: { parse: [] } });
    return String(r.id);
  }
  async settleApproval(chatId: string, messageId: string, p: ApprovalPrompt, outcome: string) {
    await this.rest(`/channels/${chatId}/messages/${messageId}`, "PATCH", { content: approvalText(p, outcome), components: [] });
  }
  async close() {
    this.closed = true;
    if (this.beat) clearInterval(this.beat);
    this.ws?.close();
  }
}
