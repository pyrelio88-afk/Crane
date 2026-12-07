/**
 * 通用 webhook 频道：给 Slack / 企业微信 / 钉钉的群机器人，或任何能收发 HTTP 的系统用。
 * 进：平台（或你自己的脚本）把 {chatId, userId, userName?, text, dm?} POST 到 Crane 的回调路径。
 * 出：回复 POST 到你填的地址（令牌就是这个地址，存在密钥库里）。这类机器人大多不能改已发的消息，
 * 所以只发最终回复；审批没有按钮，就用一句话回答：「批准 a1b2c3」「总是 a1b2c3」「拒绝 a1b2c3」。
 */
import { callJson, PlatformError } from "./http.ts";
import type { ApprovalChoice, ApprovalPrompt, ChannelAdapter, ChannelHandlers } from "./types.ts";

export type WebhookFormat = "json" | "slack" | "wecom" | "dingtalk";
export interface WebhookOptions { url: string; format?: string }

export function webhookPayload(format: WebhookFormat, chatId: string, text: string) {
  if (format === "slack") return { text };
  if (format === "wecom" || format === "dingtalk") return { msgtype: "text", text: { content: text } };
  return { chatId, text };
}
const WORDS: Record<string, ApprovalChoice> = { 批准: "once", 允许: "once", approve: "once", allow: "once", 总是: "always", 总是允许: "always", always: "always", 拒绝: "deny", deny: "deny" };
/** "批准 a1b2c3" → a choice and the short id of the approval it answers. */
export function parseApprovalReply(text: string): { choice: ApprovalChoice; ref: string } | null {
  const m = /^\s*(总是允许|总是|批准|允许|拒绝|approve|allow|always|deny)\s+([0-9a-f]{6,36})\s*$/i.exec(text);
  return m ? { choice: WORDS[m[1].toLowerCase()] ?? WORDS[m[1]], ref: m[2].toLowerCase() } : null;
}

export class WebhookAdapter implements ChannelAdapter {
  readonly kind = "webhook" as const;
  readonly limits = { maxLen: 3500, minEditMs: 1000 };
  readonly canEdit = false;
  private opts: WebhookOptions;
  private format: WebhookFormat;
  private h: ChannelHandlers | null = null;
  private n = 0;
  constructor(opts: WebhookOptions) {
    this.opts = opts;
    this.format = (["json", "slack", "wecom", "dingtalk"].includes(String(opts.format)) ? opts.format : "json") as WebhookFormat;
  }

  async connect(h: ChannelHandlers) {
    this.h = h;
    let ok = false;
    try { ok = /^https?:$/.test(new URL(this.opts.url).protocol); } catch { ok = false; }
    h.onState(ok ? "connected" : "error", ok ? undefined : "回复地址要是 http(s) 链接");
  }

  handleWebhook(body: any) {
    if (!body || typeof body !== "object" || typeof body.text !== "string" || !body.text.trim() || body.chatId === undefined || body.userId === undefined)
      return { status: 400, body: { error: "expected {chatId, userId, text}" } };
    const chatId = String(body.chatId).slice(0, 128), userId = String(body.userId).slice(0, 128);
    const ap = parseApprovalReply(body.text);
    if (ap) this.h?.onAction({ chatId, userId, choice: ap.choice, requestId: ap.ref });
    else this.h?.onMessage({ chatId, userId, userName: typeof body.userName === "string" ? body.userName.slice(0, 60) : undefined, text: body.text.slice(0, 20_000), dm: body.dm !== false });
    return { status: 200, body: { ok: true } };
  }

  private async post(chatId: string, text: string) {
    const r = await callJson(this.opts.url, { body: webhookPayload(this.format, chatId, text), secret: this.opts.url });
    // 企业微信 / 钉钉 answer 200 with an errcode.
    if (r && typeof r === "object" && typeof r.errcode === "number" && r.errcode !== 0) throw new PlatformError(400, `webhook: errcode ${r.errcode}`);
    return `w${++this.n}`;
  }
  sendDraft(chatId: string, text: string) { return this.post(chatId, text); }
  async editDraft() { /* cannot edit: the streamer runs in final-only mode for this adapter */ }
  async finalize() { /* nothing to finalize */ }
  askApproval(chatId: string, p: ApprovalPrompt) {
    const ref = p.requestId.replace(/-/g, "").slice(0, 6).toLowerCase();
    return this.post(chatId, [`需要你批准：${p.title}`, p.detail ?? "", `回复「批准 ${ref}」「总是 ${ref}」或「拒绝 ${ref}」`].filter(Boolean).join("\n"));
  }
  async settleApproval(chatId: string, _id: string, p: ApprovalPrompt, outcome: string) { await this.post(chatId, `${p.title} → ${outcome}`); }
  async close() { this.h = null; }
}
