/**
 * 频道的两道防线（BX-H09 / BX-H14 / BX-H04）：
 *  - 配对码：一次性 6 位码，常量时间比较；同一个码累计输错 5 次就作废，频道健康里提示有人在试；
 *  - 频道令牌登记为已知密钥：会话日志、审计、溢出文件落盘时脱敏，子进程环境里也会被滤掉；
 *  - 回复投递失败写进频道健康，下一次投递成功时清掉。
 */
import { randomInt, timingSafeEqual } from "node:crypto";
import { registerSecret } from "../security/redact.ts";
import type { ChannelKind } from "./types.ts";

const PAIR_TTL = 10 * 60_000;
const PAIR_MAX_FAILS = 5;
export const PAIR_BURNED = "配对码已作废：有人连续输错了 5 次。确认是你自己后，在「频道」里重新点「配对」。";
export const DELIVERY_FAILED = "回复没发出去：";

export function parsePairing(text: string): string | null {
  const m = /^\s*\/?(?:start|pair|配对)?\s*(\d{6})\s*$/i.exec(text);
  return m ? m[1] : null;
}

export class Pairing {
  private codes = new Map<string, { code: string; expires: number; fails: number }>();
  issue(id: string) {
    const p = { code: String(randomInt(0, 1_000_000)).padStart(6, "0"), expires: Date.now() + PAIR_TTL, fails: 0 };
    this.codes.set(id, p);
    return { code: p.code, expires: p.expires };
  }
  view(id: string) { const p = this.codes.get(id); return p && p.expires > Date.now() ? { code: p.code, expires: p.expires } : null; }
  delete(id: string) { this.codes.delete(id); }
  /** A code typed in a DM: "ok" pairs (and spends the code), "burned" means this guess used up the last try. */
  check(id: string, code: string): "ok" | "wrong" | "burned" | "none" {
    const p = this.codes.get(id);
    if (!p || p.expires <= Date.now()) return "none";
    const a = Buffer.from(code), b = Buffer.from(p.code);
    if (a.length === b.length && timingSafeEqual(a, b)) { this.codes.delete(id); return "ok"; }
    if (++p.fails < PAIR_MAX_FAILS) return "wrong";
    this.codes.delete(id);
    return "burned";
  }
}

/** Every secret part of a channel token: Slack "xapp|xoxb", Lark "appId:appSecret:verify" (the app id is not secret), others whole. */
export function registerChannelToken(kind: ChannelKind, token?: string, botToken?: string) {
  if (token) {
    registerSecret(token, "channel");
    const parts = kind === "slack-socket" ? token.split("|") : kind === "lark" ? token.split(":").slice(1) : [];
    for (const p of parts) registerSecret(p, "channel");
  }
  registerSecret(botToken, "channel");
}
