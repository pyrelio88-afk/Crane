/**
 * 飞书 / Lark 机器人：事件订阅（HTTP 回调）收消息与卡片按钮，回复用消息卡片，
 * 流式时 PATCH 同一张卡片（底部一行「正在输入…」），定稿时去掉这一行；审批是带按钮的卡片。
 * 令牌格式：appId:appSecret:verificationToken。事件加密（Encrypt Key）暂不支持，会明确报错。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { callJson, PlatformError } from "./http.ts";
import { RateLimited } from "./types.ts";
import type { ApprovalChoice, ApprovalPrompt, ChannelAdapter, ChannelHandlers } from "./types.ts";

/** `seenFile`: where handled event ids are kept, so a retry after a restart is still recognised. */
export interface LarkOptions { token: string; apiBase?: string; region?: string; now?: () => number; seenFile?: string }
export interface HookReply { status: number; body: unknown }

export function parseLarkToken(t: string) {
  const [appId = "", appSecret = "", verify = ""] = t.split(":");
  return { appId, appSecret, verify };
}

/** Tenant token errors (invalid / expired / revoked): drop the cached token, fetch a new one, retry once. */
const TOKEN_CODES = new Set([99991661, 99991663, 99991664, 99991668]);
/** Lark retries an unanswered event for about 7 hours; ids are remembered a bit longer, and older events are refused. */
const SEEN_TTL_MS = 12 * 3600_000, SEEN_MAX = 5000;

/** Card markdown is model output: `<at id=all>` would @everyone and `[文字](url)` could hide where a link goes. */
function safeMarkdown(text: string): string {
  return String(text)
    .replace(/<(\/?)at\b/gi, "&lt;$1at")
    .replace(/\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g, (whole, label: string, url: string) => {
      let host = "";
      try { host = new URL(url).host; } catch { return whole; }
      return label.includes(host) ? whole : `[${label}（${host}）](${url})`;
    });
}
const sameSecret = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/** Text of a rich-text (`post`) message: its title, then each paragraph's text, links and code blocks. */
function postText(content: any): string {
  const body = Array.isArray(content?.content) ? content : Object.values(content ?? {}).find((v: any) => Array.isArray(v?.content)) as any;
  if (!body) return "";
  const lines = (body.content as unknown[]).map((para) => (Array.isArray(para) ? para : []).map((el: any) => {
    if (el?.tag === "code_block") return `\n\`\`\`${el.language ?? ""}\n${el.text ?? ""}\n\`\`\`\n`;
    if (el?.tag === "a") return el.href && el.text !== el.href ? `${el.text ?? ""} ${el.href}` : String(el.href ?? el.text ?? "");
    return el?.tag === "text" || el?.tag === "md" ? String(el.text ?? "") : "";
  }).join(""));
  return [body.title, ...lines].filter((x) => typeof x === "string" && x.trim()).join("\n").replace(/\n{3,}/g, "\n\n");
}

/** A message card: markdown body, plus a quiet "still writing" note while streaming. */
export function larkCard(text: string, streaming: boolean, extra: unknown[] = []) {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements: [
      { tag: "markdown", content: safeMarkdown(text) || " " },
      ...(streaming ? [{ tag: "note", elements: [{ tag: "plain_text", content: "正在输入…" }] }] : []),
      ...extra,
    ],
  };
}
export function larkApprovalCard(p: ApprovalPrompt, outcome?: string) {
  const btn = (label: string, choice: ApprovalChoice, type: string) => ({ tag: "button", text: { tag: "plain_text", content: label }, type, value: { ap: choice, rid: p.requestId } });
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: outcome ? "grey" : "orange", title: { tag: "plain_text", content: "需要你批准" } },
    elements: [
      { tag: "markdown", content: safeMarkdown([p.title, p.detail ?? ""].filter(Boolean).join("\n")) },
      outcome ? { tag: "note", elements: [{ tag: "plain_text", content: outcome }] }
        : { tag: "action", actions: [btn("允许一次", "once", "primary"), btn("总是允许", "always", "default"), btn("拒绝", "deny", "danger")] },
    ],
  };
}

export class LarkAdapter implements ChannelAdapter {
  readonly kind = "lark" as const;
  readonly limits = { maxLen: 8000, minEditMs: 1000 };
  private opts: LarkOptions;
  private cred: { appId: string; appSecret: string; verify: string };
  private tenant = { token: "", expires: 0 };
  private h: ChannelHandlers | null = null;
  private authing: Promise<string> | null = null;
  private seen = new Map<string, number>();
  private hinted = new Set<string>();
  constructor(opts: LarkOptions) {
    this.opts = opts; this.cred = parseLarkToken(opts.token);
    try {
      const saved = opts.seenFile && existsSync(opts.seenFile) ? JSON.parse(readFileSync(opts.seenFile, "utf8")) : null;
      if (saved && typeof saved === "object") for (const [k, at] of Object.entries(saved)) if (typeof at === "number") this.seen.set(k, at);
    } catch { /* unreadable: start empty */ }
  }

  private base() { return (this.opts.apiBase ?? (this.opts.region === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn")).replace(/\/$/, ""); }
  private now() { return (this.opts.now ?? Date.now)(); }

  private auth(): Promise<string> {
    if (this.tenant.token && this.tenant.expires - 5 * 60_000 > this.now()) return Promise.resolve(this.tenant.token);
    // Calls that arrive together while the token is being fetched share one request.
    this.authing ??= this.fetchTenant().finally(() => { this.authing = null; });
    return this.authing;
  }
  private async fetchTenant(): Promise<string> {
    const r = await callJson(`${this.base()}/open-apis/auth/v3/tenant_access_token/internal`, { body: { app_id: this.cred.appId, app_secret: this.cred.appSecret }, secret: this.cred.appSecret });
    if (r?.code !== 0 || !r.tenant_access_token) throw new PlatformError(401, `飞书拒绝了应用凭证（code ${r?.code ?? "?"}）`);
    this.tenant = { token: r.tenant_access_token, expires: this.now() + Number(r.expire ?? 7200) * 1000 };
    return this.tenant.token;
  }
  private async api(path: string, method: string, body: unknown, retried = false): Promise<any> {
    const tok = await this.auth();
    const r = await callJson(`${this.base()}${path}`, { method, body, headers: { authorization: `Bearer ${tok}` }, secret: tok });
    if (TOKEN_CODES.has(r?.code) && !retried) {
      if (this.tenant.token === tok) this.tenant = { token: "", expires: 0 };
      return this.api(path, method, body, true);
    }
    if (r?.code === 99991400 || r?.code === 230020) throw new RateLimited(1000);
    if (r && r.code !== 0) throw new PlatformError(400, `飞书：${String(r.msg ?? r.code).slice(0, 120)}`);
    return r?.data;
  }

  async connect(h: ChannelHandlers): Promise<void> {
    this.h = h;
    h.onState("connecting");
    if (!this.cred.appId || !this.cred.appSecret || !this.cred.verify) return h.onState("error", "令牌要写成 appId:appSecret:verificationToken");
    try { await this.auth(); h.onState("connected"); }
    catch (e) { const err = e as PlatformError; h.onState(err.status === 0 ? "offline" : "error", err.message); }
  }

  /** One event callback from Lark (URL verification, a message, or a card button). */
  handleWebhook(body: any): HookReply {
    if (!body || typeof body !== "object") return { status: 400, body: { error: "bad body" } };
    if (body.encrypt) return { status: 400, body: { error: "encrypted events are not supported: clear the Encrypt Key in the app's event settings" } };
    const token = body.token ?? body.header?.token;
    if (!this.cred.verify || typeof token !== "string" || !sameSecret(token, this.cred.verify)) return { status: 403, body: { error: "verification token mismatch" } };
    if (body.type === "url_verification") return { status: 200, body: { challenge: body.challenge } };
    const type = body.header?.event_type, ev = body.event ?? {};
    // Replays: an event older than the retry window is refused; an event (or message) already handled is acknowledged and dropped.
    const created = Number(body.header?.create_time);
    if (Number.isFinite(created) && created > 0 && this.now() - (created < 1e12 ? created * 1000 : created) > SEEN_TTL_MS) return { status: 200, body: {} };
    const keys = [body.header?.event_id && `e:${body.header.event_id}`, type === "im.message.receive_v1" && ev.message?.message_id && `m:${ev.message.message_id}`].filter(Boolean) as string[];
    if (keys.length && this.remember(keys)) return { status: 200, body: {} };
    if (type === "im.message.receive_v1" && ev.sender?.sender_type !== "app" && ev.message) {
      const chatId = String(ev.message.chat_id), dm = ev.message.chat_type === "p2p";
      let text = "";
      try {
        const content = JSON.parse(ev.message.content);
        text = ev.message.message_type === "text" ? String(content.text ?? "") : ev.message.message_type === "post" ? postText(content) : "";
      } catch { /* unreadable content */ }
      text = text.replace(/@_user_\d+/g, "").trim();
      if (text) this.h?.onMessage({ chatId, userId: String(ev.sender?.sender_id?.open_id ?? ""), text, dm });
      else if (dm && ev.message.message_type !== "text" && !this.hinted.has(chatId)) {
        this.hinted.add(chatId); // images, files, stickers…: say so once per chat instead of going quiet
        void this.sendDraft(chatId, "暂时只支持文字和富文本消息。", true).catch(() => {});
      }
      return { status: 200, body: {} };
    }
    if (type === "card.action.trigger") {
      const v = ev.action?.value ?? {};
      if (/^(once|always|deny)$/.test(v.ap) && /^[\w-]{1,64}$/.test(String(v.rid)))
        this.h?.onAction({ chatId: String(ev.context?.open_chat_id ?? ""), userId: String(ev.operator?.open_id ?? ""), choice: v.ap, requestId: String(v.rid) });
      return { status: 200, body: { toast: { type: "info", content: "已收到" } } };
    }
    return { status: 200, body: {} };
  }

  /** True when any key was handled within the window; records them all, and keeps them on disk when a file is set. */
  private remember(keys: string[]): boolean {
    const now = this.now();
    const dup = keys.some((k) => { const at = this.seen.get(k); return at !== undefined && now - at < SEEN_TTL_MS; });
    for (const k of keys) { this.seen.delete(k); this.seen.set(k, now); }
    for (const [k, at] of this.seen) { if (this.seen.size <= SEEN_MAX && now - at < SEEN_TTL_MS) break; this.seen.delete(k); }
    if (!dup && this.opts.seenFile) try { writeJsonAtomic(this.opts.seenFile, Object.fromEntries(this.seen)); } catch { /* memory still dedupes */ }
    return dup;
  }

  async sendDraft(chatId: string, text: string, final = false) {
    const d = await this.api("/open-apis/im/v1/messages?receive_id_type=chat_id", "POST", { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(larkCard(text, !final)) });
    return String(d?.message_id ?? "");
  }
  async editDraft(_chatId: string, messageId: string, text: string) {
    await this.api(`/open-apis/im/v1/messages/${messageId}`, "PATCH", { content: JSON.stringify(larkCard(text, true)) });
  }
  async finalize(_chatId: string, messageId: string, text: string) {
    await this.api(`/open-apis/im/v1/messages/${messageId}`, "PATCH", { content: JSON.stringify(larkCard(text, false)) });
  }
  async askApproval(chatId: string, p: ApprovalPrompt) {
    const d = await this.api("/open-apis/im/v1/messages?receive_id_type=chat_id", "POST", { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(larkApprovalCard(p)) });
    return String(d?.message_id ?? "");
  }
  async settleApproval(_chatId: string, messageId: string, p: ApprovalPrompt, outcome: string) {
    await this.api(`/open-apis/im/v1/messages/${messageId}`, "PATCH", { content: JSON.stringify(larkApprovalCard(p, outcome)) });
  }
  async close() { this.h = null; }
}
