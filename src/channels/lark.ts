/**
 * 飞书 / Lark 机器人：事件订阅（HTTP 回调）收消息与卡片按钮，回复用消息卡片，
 * 流式时 PATCH 同一张卡片（底部一行「正在输入…」），定稿时去掉这一行；审批是带按钮的卡片。
 * 令牌格式：appId:appSecret:verificationToken。事件加密（Encrypt Key）暂不支持，会明确报错。
 */
import { callJson, PlatformError } from "./http.ts";
import { RateLimited } from "./types.ts";
import type { ApprovalChoice, ApprovalPrompt, ChannelAdapter, ChannelHandlers } from "./types.ts";

export interface LarkOptions { token: string; apiBase?: string; region?: string; now?: () => number }
export interface HookReply { status: number; body: unknown }

export function parseLarkToken(t: string) {
  const [appId = "", appSecret = "", verify = ""] = t.split(":");
  return { appId, appSecret, verify };
}

/** A message card: markdown body, plus a quiet "still writing" note while streaming. */
export function larkCard(text: string, streaming: boolean, extra: unknown[] = []) {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements: [
      { tag: "markdown", content: text || " " },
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
      { tag: "markdown", content: [p.title, p.detail ?? ""].filter(Boolean).join("\n") },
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
  private seen: string[] = [];
  constructor(opts: LarkOptions) { this.opts = opts; this.cred = parseLarkToken(opts.token); }

  private base() { return (this.opts.apiBase ?? (this.opts.region === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn")).replace(/\/$/, ""); }
  private now() { return (this.opts.now ?? Date.now)(); }

  private async auth(): Promise<string> {
    if (this.tenant.token && this.tenant.expires - 5 * 60_000 > this.now()) return this.tenant.token;
    const r = await callJson(`${this.base()}/open-apis/auth/v3/tenant_access_token/internal`, { body: { app_id: this.cred.appId, app_secret: this.cred.appSecret }, secret: this.cred.appSecret });
    if (r?.code !== 0 || !r.tenant_access_token) throw new PlatformError(401, `飞书拒绝了应用凭证（code ${r?.code ?? "?"}）`);
    this.tenant = { token: r.tenant_access_token, expires: this.now() + Number(r.expire ?? 7200) * 1000 };
    return this.tenant.token;
  }
  private async api(path: string, method: string, body: unknown) {
    const tok = await this.auth();
    const r = await callJson(`${this.base()}${path}`, { method, body, headers: { authorization: `Bearer ${tok}` }, secret: tok });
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
    if (!this.cred.verify || token !== this.cred.verify) return { status: 403, body: { error: "verification token mismatch" } };
    if (body.type === "url_verification") return { status: 200, body: { challenge: body.challenge } };
    const id = body.header?.event_id;
    if (id) { if (this.seen.includes(id)) return { status: 200, body: {} }; this.seen = [...this.seen.slice(-199), id]; }
    const type = body.header?.event_type, ev = body.event ?? {};
    if (type === "im.message.receive_v1" && ev.message?.message_type === "text" && ev.sender?.sender_type !== "app") {
      let text = "";
      try { text = String(JSON.parse(ev.message.content).text ?? ""); } catch { /* not text */ }
      text = text.replace(/@_user_\d+/g, "").trim();
      if (text) this.h?.onMessage({ chatId: String(ev.message.chat_id), userId: String(ev.sender?.sender_id?.open_id ?? ""), text, dm: ev.message.chat_type === "p2p" });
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
