import type { ChannelAdapter, ChannelHandlers, ChannelState, PlatformLimits } from "./types.ts";

/**
 * Zero-dependency Slack Socket Mode adapter built cleanly on Node >= 22 native global WebSocket + fetch.
 * Token format: "<xappToken>|<xoxbToken>" (or provide xappToken in token and botToken in options).
 */
export class SlackSocketAdapter implements ChannelAdapter {
  readonly kind = "slack-socket" as const;
  readonly canEdit = true;
  readonly limits: PlatformLimits = { maxLen: 3800, minEditMs: 800 };

  private appToken: string;
  private botToken: string;
  private apiBase: string;
  private channelId?: string;
  private threadTs?: string;
  private fetchImpl: typeof fetch;
  private ws: WebSocket | null = null;
  private closed = false;
  private handlers: ChannelHandlers | null = null;
  private connectRequest: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: { token: string; botToken?: string; apiBase?: string; channelId?: string; threadTs?: string; fetch?: typeof fetch }) {
    const parts = opts.token.split("|");
    this.appToken = parts[0]?.trim() || "";
    this.botToken = opts.botToken?.trim() || parts[1]?.trim() || this.appToken;
    this.apiBase = (opts.apiBase || "https://slack.com/api").replace(/\/+$/, "");
    this.channelId = opts.channelId || undefined;
    this.threadTs = opts.threadTs || undefined;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private setState(state: ChannelState, err?: string) {
    this.handlers?.onState(state, err);
  }

  private accepts(channel: string, thread?: string) {
    return (!this.channelId || channel === this.channelId) && (!this.threadTs || thread === this.threadTs);
  }

  private address(chatId: string) {
    const [channel, thread] = chatId.split("@", 2);
    return { channel, ...(thread ? { thread_ts: thread } : {}) };
  }

  async handleEnvelope(rawData: string): Promise<Record<string, unknown> | null> {
    let env: any;
    try { env = JSON.parse(rawData); } catch { return null; }
    const ack = env?.envelope_id ? { envelope_id: env.envelope_id } : null;
    if (ack && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(ack));
    }
    if (env?.type === "events_api") {
      const ev = env.payload?.event;
      if (ev && !ev.bot_id && typeof ev.text === "string" && ev.channel && ev.user) {
        const channel = String(ev.channel);
        const thread = typeof ev.thread_ts === "string" ? ev.thread_ts : this.threadTs === ev.ts ? this.threadTs : undefined;
        if (!this.accepts(channel, thread)) return ack;
        this.handlers?.onMessage({
          chatId: thread ? `${channel}@${thread}` : channel,
          userId: String(ev.user),
          text: String(ev.text),
          dm: String(ev.channel_type || "") === "im",
        });
      }
    } else if (env?.type === "interactive" && env.payload?.type === "block_actions") {
      const act = env.payload.actions?.[0];
      if (act?.action_id && act?.value) {
        const [choice, requestId] = String(act.value).split(":");
        if ((choice === "once" || choice === "always" || choice === "deny") && requestId) {
          const channel = String(env.payload.channel?.id || "");
          const thread = env.payload.message?.thread_ts ?? env.payload.container?.thread_ts;
          if (!this.accepts(channel, thread)) return ack;
          this.handlers?.onAction({
            chatId: thread ? `${channel}@${thread}` : channel,
            userId: String(env.payload.user?.id || ""),
            requestId,
            choice,
          });
        }
      }
    }
    return ack;
  }

  async connect(h: ChannelHandlers): Promise<void> {
    this.handlers = h;
    this.closed = false;
    await this.openSocket();
  }

  private async openSocket() {
    if (this.closed) return;
    const request = new AbortController();
    this.connectRequest = request;
    this.setState("connecting");
    try {
      const res = await this.fetchImpl(`${this.apiBase}/apps.connections.open`, {
        method: "POST",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
        headers: {
          authorization: `Bearer ${this.appToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
      });
      const data = await res.json() as any;
      if (this.closed || this.connectRequest !== request) return;
      if (!data?.ok || typeof data.url !== "string") {
        throw new Error(data?.error || `apps.connections.open failed (${res.status})`);
      }
      const ws = new WebSocket(data.url);
      this.ws = ws;
      ws.addEventListener("open", () => this.setState("connected"));
      ws.addEventListener("message", (ev) => {
        void this.handleEnvelope(typeof ev.data === "string" ? ev.data : String(ev.data));
      });
      ws.addEventListener("close", () => {
        if (this.closed) {
          this.setState("off");
          return;
        }
        this.setState("offline");
        this.reconnectTimer = setTimeout(() => { void this.openSocket(); }, 3000);
        this.reconnectTimer.unref?.();
      });
      ws.addEventListener("error", () => {
        this.setState("error", "Slack WebSocket error");
      });
    } catch (err: any) {
      if (!this.closed && this.connectRequest === request) this.setState("error", err?.message || String(err));
    } finally {
      if (this.connectRequest === request) this.connectRequest = null;
    }
  }

  private async slackPost(method: string, body: Record<string, unknown>): Promise<any> {
    const res = await this.fetchImpl(`${this.apiBase}/${method}`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${this.botToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    const data = await res.json() as any;
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || `Slack ${method} failed (${res.status})`);
    }
    return data;
  }

  async sendDraft(chatId: string, text: string): Promise<string> {
    const data = await this.slackPost("chat.postMessage", { ...this.address(chatId), text: text || "..." });
    return String(data.ts || "");
  }

  async editDraft(chatId: string, messageId: string, text: string): Promise<void> {
    await this.slackPost("chat.update", { channel: this.address(chatId).channel, ts: messageId, text: text || "..." });
  }

  async finalize(chatId: string, messageId: string, text: string): Promise<void> {
    await this.editDraft(chatId, messageId, text);
  }

  async askApproval(chatId: string, p: { requestId: string; title: string; detail?: string }): Promise<string> {
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: `*${p.title}*\n${p.detail || ""}` } },
      {
        type: "actions",
        elements: [
          { type: "button", text: { type: "plain_text", text: "允许一次" }, style: "primary", action_id: "approve_once", value: `once:${p.requestId}` },
          { type: "button", text: { type: "plain_text", text: "始终允许" }, action_id: "approve_always", value: `always:${p.requestId}` },
          { type: "button", text: { type: "plain_text", text: "拒绝" }, style: "danger", action_id: "approve_deny", value: `deny:${p.requestId}` },
        ],
      },
    ];
    const data = await this.slackPost("chat.postMessage", { ...this.address(chatId), text: p.title, blocks });
    return String(data.ts || "");
  }

  async settleApproval(chatId: string, messageId: string, p: { requestId: string; title: string }, outcome: string): Promise<void> {
    await this.slackPost("chat.update", { channel: this.address(chatId).channel, ts: messageId, text: `${p.title} — ${outcome}`, blocks: [] });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connectRequest?.abort();
    this.connectRequest = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { this.ws?.close(); } catch {}
    this.ws = null;
    this.setState("off");
  }
}
