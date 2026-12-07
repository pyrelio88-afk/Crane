import { PlatformError, scrub } from "./http.ts";
import { RateLimited, type ChannelAdapter, type ChannelHandlers, type ChannelState, type PlatformLimits } from "./types.ts";

/** Errors from apps.connections.open that no retry can fix: the token is wrong, revoked or of the wrong kind. */
const FATAL = new Set(["invalid_auth", "not_authed", "not_allowed_token_type", "token_revoked", "token_expired", "account_inactive", "invalid_token", "missing_scope", "no_permission"]);
/** Message subtypes that are something a person wrote; everything else (joins, topic changes, edits…) is a system event. */
const USER_SUBTYPES = new Set(["file_share", "thread_broadcast", "me_message"]);
const RECONNECT_MIN_MS = 3000, RECONNECT_MAX_MS = 60_000;
const SEEN_MAX = 1000, SEEN_TTL_MS = 60 * 60_000;

/** Slack mrkdwn: `&`, `<`, `>` must be escaped, or `<!channel>`, `<@U…>`, `<url|label>` in model output become live mentions and disguised links. */
function slackEscape(text: string): string {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Zero-dependency Slack Socket Mode adapter built cleanly on Node >= 22 native global WebSocket + fetch.
 * Token format: "<xappToken>|<xoxbToken>" (or provide xappToken in token and botToken in options).
 * The app token (xapp-) only opens the socket; every post needs the bot token (xoxb-), so without one the channel reports an error.
 */
export class SlackSocketAdapter implements ChannelAdapter {
  readonly kind = "slack-socket" as const;
  readonly canEdit = true;
  readonly limits: PlatformLimits = { maxLen: 3800, minEditMs: 1000 };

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
  private attempts = 0;
  /** event_id and channel:ts seen recently (retries carry the same event_id; app_mention + message share channel:ts). */
  private seen = new Map<string, number>();

  constructor(opts: { token: string; botToken?: string; apiBase?: string; channelId?: string; threadTs?: string; fetch?: typeof fetch }) {
    const parts = opts.token.split("|");
    this.appToken = parts[0]?.trim() || "";
    this.botToken = opts.botToken?.trim() || parts[1]?.trim() || "";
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

  /** True when any key was seen within the TTL; records all of them either way. */
  private duplicate(keys: string[]): boolean {
    const now = Date.now();
    let dup = false;
    for (const k of keys) {
      const at = this.seen.get(k);
      if (at !== undefined && now - at < SEEN_TTL_MS) dup = true;
      this.seen.delete(k);
      this.seen.set(k, now);
    }
    while (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.keys().next().value!);
    return dup;
  }

  async handleEnvelope(rawData: string): Promise<Record<string, unknown> | null> {
    let env: any;
    try { env = JSON.parse(rawData); } catch { return null; }
    const ack = env?.envelope_id ? { envelope_id: env.envelope_id } : null;
    if (ack && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(ack));
    }
    if (env?.type === "hello") this.attempts = 0;
    else if (env?.type === "disconnect") this.renew();
    else if (env?.type === "events_api") {
      const ev = env.payload?.event;
      const kind = ev?.type;
      const userMessage = (kind === undefined || kind === "message" || kind === "app_mention") && (!ev?.subtype || USER_SUBTYPES.has(String(ev.subtype)));
      if (ev && userMessage && !ev.bot_id && typeof ev.text === "string" && ev.channel && ev.user) {
        const channel = String(ev.channel);
        const keys = [env.payload?.event_id ? `e:${env.payload.event_id}` : "", ev.ts ? `m:${channel}:${ev.ts}` : ""].filter(Boolean);
        if (keys.length && this.duplicate(keys)) return ack;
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
    this.attempts = 0;
    if (!this.appToken) return this.setState("error", "缺少 Slack 应用令牌（xapp-）");
    if (!this.botToken || this.botToken.startsWith("xapp-")) {
      return this.setState("error", "缺少 Slack Bot 令牌（xoxb-）：应用令牌只能建立连接，不能发消息。令牌写成 xapp-…|xoxb-…，或在选项里填 Bot 令牌");
    }
    await this.openSocket();
  }

  /** One reconnect at a time, exponential backoff with jitter (3 s → 60 s), reset once Slack says hello. */
  private scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(this.attempts, 10));
    this.attempts++;
    const delay = Math.round(base * (0.8 + Math.random() * 0.2));
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; void this.openSocket(); }, delay);
    this.reconnectTimer.unref?.();
  }

  /** Slack asked us to move (refresh / server rotation): open a new socket now, retire the old one quietly. */
  private renew() {
    const old = this.ws;
    this.ws = null;
    try { old?.close(); } catch {}
    if (this.closed || this.connectRequest || this.reconnectTimer) return;
    void this.openSocket();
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
      const data = await readJson(res);
      if (this.closed || this.connectRequest !== request) return;
      if (!data?.ok || typeof data.url !== "string") {
        const code = String(data?.error || "");
        if (FATAL.has(code)) { this.setState("error", `Slack 拒绝了应用令牌（${code}）`); return; }
        throw new Error(code || `apps.connections.open failed (${res.status})`);
      }
      const ws = new WebSocket(data.url);
      this.ws = ws;
      ws.addEventListener("open", () => { if (this.ws === ws) this.setState("connected"); });
      ws.addEventListener("message", (ev) => {
        void this.handleEnvelope(typeof ev.data === "string" ? ev.data : String(ev.data));
      });
      ws.addEventListener("close", () => {
        if (this.closed) {
          this.setState("off");
          return;
        }
        if (this.ws !== ws) return; // a retired socket, or a second close event for the same one
        this.ws = null;
        this.setState("offline");
        this.scheduleReconnect();
      });
      ws.addEventListener("error", () => {
        if (this.ws === ws) this.setState("error", "Slack WebSocket error");
      });
    } catch (err: any) {
      if (!this.closed && this.connectRequest === request) {
        this.setState("offline", scrub(err?.message || String(err), this.appToken));
        this.scheduleReconnect();
      }
    } finally {
      if (this.connectRequest === request) this.connectRequest = null;
    }
  }

  private async slackPost(method: string, body: Record<string, unknown>): Promise<any> {
    if (!this.botToken || this.botToken.startsWith("xapp-")) throw new PlatformError(401, "缺少 Slack Bot 令牌（xoxb-）");
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBase}/${method}`, {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${this.botToken}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new PlatformError(0, scrub(`network: ${(e as Error)?.message ?? e}`, this.botToken));
    }
    const data = await readJson(res);
    const retryAfter = () => { const s = Number(res.headers.get("retry-after") ?? 1); return Math.ceil((Number.isFinite(s) && s > 0 ? s : 1) * 1000); };
    if (res.status === 429 || data?.error === "ratelimited") throw new RateLimited(retryAfter());
    if (data === null) throw new PlatformError(res.status, `Slack HTTP ${res.status}（${method} 返回的不是 JSON）`);
    if (!res.ok || data?.ok === false) {
      throw new PlatformError(res.ok ? 400 : res.status, scrub(`Slack ${method}: ${data?.error || `HTTP ${res.status}`}`, this.botToken));
    }
    return data;
  }

  async sendDraft(chatId: string, text: string): Promise<string> {
    const data = await this.slackPost("chat.postMessage", { ...this.address(chatId), text: slackEscape(text || "...") });
    return String(data.ts || "");
  }

  async editDraft(chatId: string, messageId: string, text: string): Promise<void> {
    await this.slackPost("chat.update", { channel: this.address(chatId).channel, ts: messageId, text: slackEscape(text || "...") });
  }

  async finalize(chatId: string, messageId: string, text: string): Promise<void> {
    await this.editDraft(chatId, messageId, text);
  }

  async askApproval(chatId: string, p: { requestId: string; title: string; detail?: string }): Promise<string> {
    // The title and detail come from tool arguments (a shell command, a URL): escaped, the detail as a code block.
    const detail = p.detail ? `\n\`\`\`${slackEscape(p.detail).replace(/`{3,}/g, "ˋˋˋ")}\`\`\`` : "";
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: `*${slackEscape(p.title)}*${detail}` } },
      {
        type: "actions",
        elements: [
          { type: "button", text: { type: "plain_text", text: "允许一次" }, style: "primary", action_id: "approve_once", value: `once:${p.requestId}` },
          { type: "button", text: { type: "plain_text", text: "始终允许" }, action_id: "approve_always", value: `always:${p.requestId}` },
          { type: "button", text: { type: "plain_text", text: "拒绝" }, style: "danger", action_id: "approve_deny", value: `deny:${p.requestId}` },
        ],
      },
    ];
    const data = await this.slackPost("chat.postMessage", { ...this.address(chatId), text: slackEscape(p.title), blocks });
    return String(data.ts || "");
  }

  async settleApproval(chatId: string, messageId: string, p: { requestId: string; title: string }, outcome: string): Promise<void> {
    await this.slackPost("chat.update", { channel: this.address(chatId).channel, ts: messageId, text: slackEscape(`${p.title} — ${outcome}`), blocks: [] });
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

/** Read a body as JSON without throwing: a gateway's HTML error page gives null, not a SyntaxError. */
async function readJson(res: Response): Promise<any> {
  const text = await res.text().catch(() => "");
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}
