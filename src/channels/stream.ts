/**
 * 流式回复到聊天软件：先发一条占位，再按节流（默认约每秒一次）原地改这一条，最后定稿。
 * 超过平台长度上限时在段落 / 换行 / 句末 / 空格处干净地切开（代码块切开时补上收尾和开头），
 * 前面的段定稿，后面的继续流。工具和思考只显示成最后一行短短的状态行。
 * Pure logic with an injectable timer, so tests drive it without real time or a network.
 */
import type { AnyEvent } from "../session.ts";
import { PlatformError } from "./http.ts";
import { RateLimited, type PlatformLimits } from "./types.ts";

export type StreamMode = "edit" | "final";

const FENCE = /^```([\w+-]*)/gm;

/** Split text into chunks of at most `max` characters at the cleanest break available. */
export function splitMessage(text: string, max: number): string[] {
  if (max < 16) throw new Error("max too small");
  const out: string[] = [];
  let rest = text;
  let reopen = "";
  while (rest.length) {
    rest = reopen + rest;
    reopen = "";
    if (rest.length <= max) { out.push(rest); break; }
    const room = max - 4; // keep space to close an open code fence
    const window = rest.slice(0, room);
    const min = Math.floor(room * 0.5);
    const at = (re: RegExp) => { let best = -1; for (const m of window.matchAll(re)) if (m.index! + m[0].length >= min) best = m.index! + m[0].length; return best; };
    let cut = at(/\n\n/g);
    if (cut < 0) cut = at(/\n/g);
    if (cut < 0) cut = at(/[。！？!?；;]|\.(?=\s)/g);
    if (cut < 0) cut = at(/[ \t]/g);
    if (cut < 0) cut = room;
    let head = rest.slice(0, cut).replace(/\s+$/, "");
    let tail = rest.slice(cut).replace(/^\s*\n/, "");
    const fences = [...head.matchAll(FENCE)];
    if (fences.length % 2 === 1) {
      head += "\n```";
      reopen = "```" + fences[fences.length - 1][1] + "\n";
    }
    if (!head.trim()) { head = rest.slice(0, room); tail = rest.slice(room); }
    out.push(head);
    rest = tail;
  }
  return out;
}

/** One short status line for live-only and tool events, or null when the event says nothing worth showing. */
export function statusFor(e: AnyEvent, zh = true): string | null {
  if (e.type === "thought") return zh ? "思考中…" : "Thinking…";
  if (e.type === "status") return e.text.slice(0, 80);
  if (e.type === "tool_call") return (zh ? "正在用 " : "Using ") + e.call.name;
  if (e.type === "approval") return zh ? "等你批准" : "Waiting for your approval";
  if (e.type === "attempt_failed") return zh ? "换一个号继续" : "Switching account";
  if (e.type === "compaction") return zh ? "整理上下文" : "Compacting context";
  return null;
}

export interface DraftTarget {
  /** `final` = this message will not change again (cards can skip their "writing" look). */
  send(text: string, final: boolean): Promise<string>;
  edit(id: string, text: string): Promise<void>;
  finalize(id: string, text: string): Promise<void>;
}
type Timer = (fn: () => void, ms: number) => () => void;
const realTimer: Timer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); };

export interface StreamerOptions {
  mode?: StreamMode;
  now?: () => number;
  timer?: Timer;
  /** Shown while nothing has been written yet. */
  placeholder?: string;
  /** Nothing is posted before this resolves: messages queued for the chat earlier (an approval, a system line) go first. */
  gate?: Promise<void>;
  /** Told once, after finish(): null when the reply reached the chat, else why it did not (so the channel can show it). */
  onDelivery?: (error: string | null) => void;
}

/** Streams one reply into one chat. update() as text grows, status() for tools, finish() once. */
export class DraftStreamer {
  readonly messages: { id: string; text: string }[] = [];
  errors = 0;
  lastError = "";
  /** The last flush gave up: the chat does not have the full reply. */
  failed = false;
  private text = "";
  private line = "";
  private dirty = false;
  private lastFlush = -Infinity;
  private notBefore = 0;
  private cancel: (() => void) | null = null;
  private inflight: Promise<void> = Promise.resolve();
  private done = false;
  private target: DraftTarget;
  private limits: PlatformLimits;
  private mode: StreamMode;
  private now: () => number;
  private timer: Timer;
  private placeholder: string;
  private gate: Promise<void>;
  private onDelivery?: (error: string | null) => void;

  constructor(target: DraftTarget, limits: PlatformLimits, opts: StreamerOptions = {}) {
    this.target = target; this.limits = limits;
    this.mode = opts.mode ?? "edit";
    this.now = opts.now ?? Date.now;
    this.timer = opts.timer ?? realTimer;
    this.placeholder = opts.placeholder ?? "…";
    this.gate = opts.gate ?? Promise.resolve();
    this.onDelivery = opts.onDelivery;
  }

  /** Post the placeholder right away (edit mode), so the chat sees the bot is on it. */
  start(): Promise<void> {
    if (this.mode === "edit") { this.dirty = true; return this.run(false); }
    return Promise.resolve();
  }
  update(fullText: string) { if (fullText !== this.text) { this.text = fullText; this.poke(); } }
  status(line: string | null) { const l = line ?? ""; if (l !== this.line) { this.line = l; this.poke(); } }

  /** Last flush: drop the status line, finalize every message. Safe to call once. */
  async finish(finalText?: string): Promise<{ id: string; text: string }[]> {
    if (this.done) return this.messages;
    this.done = true;
    if (finalText !== undefined && finalText.trim()) this.text = finalText;
    this.line = "";
    this.cancel?.(); this.cancel = null;
    await this.inflight;
    const wait = this.notBefore - this.now();
    if (wait > 0) await new Promise<void>((r) => this.timer(r, wait));
    this.dirty = true;
    await this.run(true);
    try { this.onDelivery?.(this.failed ? this.lastError || "发送失败" : null); } catch { /* reporting must not break the reply */ }
    return this.messages;
  }

  /** Post what has streamed so far right now (skipping the edit throttle), so a message sent after it lands after it. */
  flushNow(): Promise<void> {
    if (this.done || this.mode === "final") return this.inflight;
    this.cancel?.(); this.cancel = null;
    if (this.dirty) return this.run(false);
    return this.inflight;
  }

  private poke() {
    if (this.done || this.mode === "final") return;
    this.dirty = true;
    if (this.cancel) return;
    const wait = Math.max(0, this.lastFlush + this.limits.minEditMs - this.now(), this.notBefore - this.now());
    this.cancel = this.timer(() => { this.cancel = null; void this.run(false); }, wait);
  }

  private run(final: boolean): Promise<void> {
    this.inflight = this.inflight.then(() => this.gate).then(() => this.flush(final)).catch(() => {});
    return this.inflight;
  }

  private render(final: boolean): string[] {
    const status = !final && this.line ? `\n\n· ${this.line}` : "";
    const body = this.text.trim();
    if (!body) return [final ? "" : (this.line ? `· ${this.line}` : this.placeholder)];
    // Same width while streaming and at the end, so chunk boundaries never move under the reader.
    const chunks = splitMessage(body, this.limits.maxLen - Math.min(84, Math.floor(this.limits.maxLen / 4)));
    chunks[chunks.length - 1] += status;
    return chunks;
  }

  private async flush(final: boolean): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    this.lastFlush = this.now();
    const chunks = this.render(final).filter((c, i, all) => c || all.length === 1);
    if (final && chunks.length === 1 && !chunks[0]) chunks[0] = "（没有文字回复）";
    try {
      for (let i = 0; i < chunks.length; i++) {
        const want = chunks[i];
        const have = this.messages[i];
        const settled = final;
        if (!have) {
          const id = await this.target.send(want, settled);
          this.messages.push({ id, text: want });
        } else if (have.text !== want || (final && i === chunks.length - 1)) {
          if (final) await this.target.finalize(have.id, want); else await this.target.edit(have.id, want);
          have.text = want;
        }
      }
    } catch (e) {
      this.errors++;
      this.lastError = String((e as Error)?.message ?? e).slice(0, 200);
      this.dirty = true;
      if (e instanceof RateLimited) this.notBefore = this.now() + e.retryAfterMs;
      // A 4xx other than a rate limit (not in the chat, no permission, bad request) will not change on retry.
      const permanent = e instanceof PlatformError && e.status >= 400 && e.status < 500;
      if (final && this.errors < 5 && !permanent) {
        await new Promise<void>((r) => this.timer(r, Math.max(50, this.notBefore - this.now())));
        return this.flush(true);
      }
      if (final) this.failed = true;
      else this.poke();
    }
  }
}
