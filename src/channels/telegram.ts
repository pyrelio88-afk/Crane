/**
 * Telegram 机器人（Bot API）：长轮询 getUpdates 收消息，sendMessage 发占位，editMessageText 原地流式改写，
 * 审批用 inline keyboard，按下后 answerCallbackQuery 并把按钮换成结果。纯文本发送（不开 parse_mode），
 * 免得模型写出的符号把消息弄坏。apiBase 可换成测试里的假服务器。
 */
import { callJson, PlatformError } from "./http.ts";
import type { ApprovalPrompt, ChannelAdapter, ChannelHandlers, ApprovalChoice } from "./types.ts";

export interface TelegramOptions { token: string; apiBase?: string; pollTimeoutSec?: number; retryMs?: number }

export function approvalKeyboard(requestId: string, zh = true) {
  const b = (text: string, c: ApprovalChoice) => ({ text, callback_data: `ap:${c}:${requestId}` });
  return { inline_keyboard: [[b(zh ? "允许一次" : "Allow once", "once"), b(zh ? "总是允许" : "Always", "always"), b(zh ? "拒绝" : "Deny", "deny")]] };
}
export function parseCallback(data: unknown): { choice: ApprovalChoice; requestId: string } | null {
  const m = typeof data === "string" ? /^ap:(once|always|deny):([\w-]{1,64})$/.exec(data) : null;
  return m ? { choice: m[1] as ApprovalChoice, requestId: m[2] } : null;
}
export function approvalText(p: ApprovalPrompt, outcome?: string) {
  return [`需要你批准：${p.title}`, p.detail ? p.detail.slice(0, 800) : "", outcome ? `→ ${outcome}` : ""].filter(Boolean).join("\n");
}

export class TelegramAdapter implements ChannelAdapter {
  readonly kind = "telegram" as const;
  readonly limits = { maxLen: 4096, minEditMs: 1000 };
  private opts: TelegramOptions;
  private ac = new AbortController();
  private offset = 0;
  constructor(opts: TelegramOptions) { this.opts = opts; }

  private api(method: string, body?: unknown, signal?: AbortSignal) {
    const base = (this.opts.apiBase ?? "https://api.telegram.org").replace(/\/$/, "");
    // fetch keeps its abort listener on a signal after a failed connect, so each request gets its own child signal and the
    // forwarding listener on the long-lived one is removed when the request settles (no pile-up over a long outage)
    const child = signal && new AbortController(), forward = () => child?.abort(signal?.reason);
    if (signal) { if (signal.aborted) forward(); else signal.addEventListener("abort", forward, { once: true }); }
    return callJson(`${base}/bot${this.opts.token}/${method}`, { body: body ?? {}, signal: child?.signal, secret: this.opts.token })
      .then((d) => d?.result).finally(() => signal?.removeEventListener("abort", forward));
  }

  async connect(h: ChannelHandlers): Promise<void> {
    h.onState("connecting");
    try { await this.api("getMe"); h.onState("connected"); }
    catch (e) { h.onState((e as PlatformError).status === 0 ? "offline" : "error", (e as Error).message); }
    void this.loop(h);
  }

  private async loop(h: ChannelHandlers) {
    let failures = 0;
    while (!this.ac.signal.aborted) {
      try {
        const updates: any[] = await this.api("getUpdates", { offset: this.offset, timeout: this.opts.pollTimeoutSec ?? 25, allowed_updates: ["message", "callback_query"] }, this.ac.signal);
        if (failures) h.onState("connected");
        failures = 0;
        for (const u of updates ?? []) {
          this.offset = Math.max(this.offset, Number(u.update_id) + 1);
          const m = u.message;
          if (m && typeof m.text === "string" && m.chat && m.from && !m.from.is_bot) {
            h.onMessage({ chatId: String(m.chat.id), userId: String(m.from.id), userName: m.from.username ?? m.from.first_name, text: m.text, dm: m.chat.type === "private" });
          }
          const q = u.callback_query;
          const pick = q && parseCallback(q.data);
          if (q) void this.api("answerCallbackQuery", { callback_query_id: q.id }).catch(() => {});
          if (pick && q.message?.chat) h.onAction({ chatId: String(q.message.chat.id), userId: String(q.from.id), ...pick });
        }
      } catch (e) {
        if (this.ac.signal.aborted) break;
        failures++;
        const err = e as PlatformError;
        h.onState(err.status === 0 ? "offline" : "error", err.message);
        // 401/404 mean a bad token: stop instead of hammering the API.
        if (err.status === 401 || err.status === 404) break;
        const wait = Math.min(60_000, (this.opts.retryMs ?? 2000) * 2 ** Math.min(failures - 1, 5));
        // the abort listener is removed when the timer fires too, so a long outage does not pile listeners on the signal
        await new Promise<void>((r) => { const s = this.ac.signal, stop = () => { clearTimeout(t); s.removeEventListener("abort", stop); r(); }, t = setTimeout(stop, wait); s.addEventListener("abort", stop, { once: true }); });
      }
    }
  }

  async sendDraft(chatId: string, text: string) {
    const r = await this.api("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true });
    return String(r.message_id);
  }
  async editDraft(chatId: string, messageId: string, text: string, reply_markup?: unknown) {
    try { await this.api("editMessageText", { chat_id: chatId, message_id: Number(messageId), text, disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) }); }
    catch (e) { if (!/not modified/i.test((e as Error).message)) throw e; }
  }
  finalize(chatId: string, messageId: string, text: string) { return this.editDraft(chatId, messageId, text); }
  async askApproval(chatId: string, p: ApprovalPrompt) {
    const r = await this.api("sendMessage", { chat_id: chatId, text: approvalText(p), reply_markup: approvalKeyboard(p.requestId) });
    return String(r.message_id);
  }
  settleApproval(chatId: string, messageId: string, p: ApprovalPrompt, outcome: string) {
    return this.editDraft(chatId, messageId, approvalText(p, outcome), { inline_keyboard: [] });
  }
  async close() { this.ac.abort(); }
}
