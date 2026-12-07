/**
 * 频道管理：保存频道设置（令牌放进 Crane 的加密密钥库，不进 state 文件，更不进 git），
 * 连接适配器，配对（一次性 6 位码，私聊发给机器人），白名单，健康状态，
 * 以及把外部消息接进绑定角色的对话、再把回复流回去（排队、状态行、审批按钮）。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { readSecrets, writeSecrets } from "../security/secret-store.ts";
import { redactText } from "../security/redact.ts";
import type { AnyEvent } from "../session.ts";
import { DraftStreamer, statusFor, type StreamMode } from "./stream.ts";
import { ChatOutbox } from "./outbox.ts";
import { DELIVERY_FAILED, PAIR_BURNED, Pairing, parsePairing, registerChannelToken } from "./guard.ts";
export { parsePairing } from "./guard.ts";
export { outgoingOrder } from "./outbox.ts";
import { makeAdapter, type AdapterFactory } from "./index.ts";
import { CHANNEL_KINDS, type ApprovalPrompt, type ChannelAdapter, type ChannelKind, type ChannelState, type InboundMessage, type ActionEvent } from "./types.ts";

export interface Channel {
  id: string;
  kind: ChannelKind;
  name: string;
  /** The bound role id, or `room:<id>` for a group: the group's members answer (and discuss) in the chat. */
  role: string;
  enabled: boolean;
  mode: StreamMode;
  /** Non-secret settings (API base for tests / self-hosted gateways, webhook URL is a secret and lives with the token). */
  options: Record<string, string>;
  allow: { userId: string; name?: string; at: number }[];
  /** Chats this channel has talked in (newest last, at most 50), so replies keep flowing after a restart. */
  chats?: string[];
  created: number;
}
export interface ChannelHealth { state: ChannelState; error?: string; lastMessageAt?: number; lastFrom?: string }

/** The few engine calls a channel needs; the server passes Crane, tests pass a fake. */
export interface ChannelHost {
  roleExists(roleId: string): boolean;
  session(roleId: string, sid: string): { subscribe(fn: (e: AnyEvent) => void, since?: number): () => void; lastId: number };
  isRunning(roleId: string, sid: string): boolean;
  enqueue(roleId: string, sid: string, text: string): { started?: boolean; queued?: boolean; position?: number };
  decide(requestId: string, answer: { allow: boolean; scope: "once" | "always" }): boolean;
  onChange?(channelId: string): void;
  /** Groups (群组), for channels bound to `room:<id>`. Optional: without it only roles can be bound. */
  rooms?: {
    exists(id: string): boolean;
    subscribe(id: string, fn: (u: any) => void): () => void;
    /** A message from the chat: a new room turn, or an interjection while a discussion runs. Throws 409 while a turn runs. */
    post(id: string, text: string): unknown;
    isRunning(id: string): boolean;
    roleName(id: string): string;
  };
}
/** `room:<id>` → the group id, else null. */
export function boundRoom(target: string): string | null { const m = /^room:([\w-]+)$/.exec(target); return m ? m[1] : null; }

const PAIR_TTL = 10 * 60_000;
const OUTCOME: Record<string, string> = { once: "已允许一次", session: "本次对话内允许", always: "已设为总是允许" };

/** One conversation per (channel, chat): ch-<channel>-<chat>. */
export function channelSession(channelId: string, chatId: string) {
  return `ch-${channelId}-${chatId.replace(/[^\w-]/g, "_").slice(0, 64)}`;
}
function approvalPrompt(e: any): ApprovalPrompt {
  const call = e.call ?? {};
  const args = call.args && typeof call.args === "object" ? call.args : {};
  const first = args.command ?? args.path ?? args.url ?? args.query;
  return {
    requestId: e.requestId,
    title: e.kind === "plan" ? "执行这个计划" : `${call.name}${typeof first === "string" ? ` · ${first.slice(0, 80)}` : ""}`,
    detail: e.kind === "plan" ? String(e.plan ?? "").slice(0, 800) : (e.reason ? String(e.reason).slice(0, 300) : undefined),
  };
}

interface ChatBridge {
  unsub: () => void;
  streamer: DraftStreamer | null;
  committed: string[];
  partial: string;
  error: string;
  approvals: Map<string, { msgId: Promise<string>; prompt: ApprovalPrompt }>;
  /** One-off messages to this chat (approvals, their outcomes, group system lines) go out one at a time, in event order. */
  out: ChatOutbox;
}
interface Live { adapter: ChannelAdapter; chats: Map<string, ChatBridge>; nagged: Map<string, number>; waiting?: Map<string, string[]> }

export class ChannelManager {
  readonly home: string;
  private host: ChannelHost;
  private factory: AdapterFactory;
  private file: string;
  private secretsFile: string;
  private channels: Channel[] = [];
  private live = new Map<string, Live>();
  private health = new Map<string, ChannelHealth>();
  private pairing = new Pairing();
  private stopped = false;
  private generation = 0;

  constructor(home: string, host: ChannelHost, factory: AdapterFactory = makeAdapter) {
    this.home = home; this.host = host; this.factory = factory;
    this.file = join(home, "state", "channels.json");
    this.secretsFile = join(home, "secrets", "channels.json");
    try { if (existsSync(this.file)) this.channels = (JSON.parse(readFileSync(this.file, "utf8")) as Channel[]).filter((c) => c && CHANNEL_KINDS.includes(c.kind)); } catch { this.channels = []; }
    this.migrateSlackTokens();
    try { const s = readSecrets(this.secretsFile); for (const c of this.channels) registerChannelToken(c.kind, s[c.id], s[`${c.id}:bot`]); } catch { /* unreadable store: start() reports it */ }
  }

  list() { return this.channels; }
  private targetExists(t: unknown) {
    if (typeof t !== "string") return false;
    const room = boundRoom(t);
    return room ? !!this.host.rooms?.exists(room) : this.host.roleExists(t);
  }
  get(id: string) { return this.channels.find((c) => c.id === id); }
  private save() { mkdirSync(dirname(this.file), { recursive: true }); writeJsonAtomic(this.file, this.channels); }
  private token(id: string) { return readSecrets(this.secretsFile)[id] ?? ""; }
  private setTokens(id: string, kind: ChannelKind, primary?: string | null, botToken?: string | null) {
    registerChannelToken(kind, primary ?? undefined, botToken ?? undefined);
    const s = readSecrets(this.secretsFile);
    if (primary === null) delete s[id]; else if (primary !== undefined) s[id] = primary;
    if (botToken === null) delete s[`${id}:bot`]; else if (botToken !== undefined) s[`${id}:bot`] = botToken;
    writeSecrets(this.secretsFile, s);
  }

  private migrateSlackTokens() {
    const legacy = this.channels.filter((c) => c.kind === "slack-socket" && typeof c.options?.botToken === "string");
    if (!legacy.length) return;
    try {
      const secrets = readSecrets(this.secretsFile);
      for (const c of legacy) {
        const key = `${c.id}:bot`;
        const token = c.options.botToken.trim();
        if (token && !secrets[key]) secrets[key] = token;
      }
      writeSecrets(this.secretsFile, secrets);
      for (const c of legacy) c.options = cleanOptions(c.kind, c.options);
      this.save();
    } catch {
      for (const c of legacy) this.health.set(c.id, { state: "error", error: "Slack credential migration could not be saved" });
    }
  }

  /** What the UI sees: never the token, only whether one is saved. */
  view(c: Channel) {
    const hook = c.kind === "lark" || c.kind === "webhook" ? `/api/hooks/channels/${c.id}/${this.hookKey(c.id)}` : null;
    const options = cleanOptions(c.kind, c.options);
    return { ...c, options, hasToken: !!this.token(c.id), hook, health: this.health.get(c.id) ?? { state: c.enabled ? "connecting" : "off" }, pairing: this.pairing.view(c.id) };
  }

  create(input: any): Channel {
    const kind = input?.kind;
    if (!CHANNEL_KINDS.includes(kind)) throw Object.assign(new Error("kind must be telegram, discord, lark, slack-socket or webhook"), { status: 400 });
    if (!this.targetExists(input.role)) throw Object.assign(new Error("role must be an existing role id (or room:<group id>)"), { status: 400 });
    if (typeof input.token !== "string" || input.token.trim().length < 8) throw Object.assign(new Error("token required"), { status: 400 });
    const c: Channel = {
      id: randomBytes(4).toString("hex"), kind, role: input.role,
      name: typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 40) : kind,
      enabled: input.enabled !== false, mode: input.mode === "final" ? "final" : "edit",
      options: cleanOptions(kind, input.options), allow: [], created: Date.now(),
    };
    this.setTokens(c.id, kind, input.token.trim(), slackBotToken(kind, input.options));
    this.channels.push(c); this.save();
    if (c.enabled) void this.start(c.id);
    return c;
  }

  update(id: string, input: any): Channel {
    const c = this.get(id);
    if (!c) throw Object.assign(new Error("no such channel"), { status: 404 });
    if (input?.role !== undefined && !this.targetExists(input.role)) throw Object.assign(new Error("role must be an existing role id (or room:<group id>)"), { status: 400 });
    const token = typeof input?.token === "string" && input.token.trim().length >= 8 ? input.token.trim() : undefined;
    const botToken = slackBotToken(c.kind, input?.options);
    if (token !== undefined || botToken !== undefined) this.setTokens(id, c.kind, token, botToken ?? (c.kind === "slack-socket" && token?.includes("|") ? null : undefined));
    if (input?.role !== undefined) c.role = input.role;
    if (typeof input?.name === "string" && input.name.trim()) c.name = input.name.trim().slice(0, 40);
    if (input?.mode === "edit" || input?.mode === "final") c.mode = input.mode;
    if (typeof input?.enabled === "boolean") c.enabled = input.enabled;
    if (input?.options !== undefined) c.options = cleanOptions(c.kind, input.options);
    if (typeof input?.removeAllow === "string") c.allow = c.allow.filter((a) => a.userId !== input.removeAllow);
    this.save();
    void this.stop(id).then(() => c.enabled ? this.start(id) : this.setHealth(id, { state: "off" }));
    return c;
  }

  async remove(id: string) {
    const c = this.get(id);
    if (!c) return false;
    await this.stop(id);
    this.channels = this.channels.filter((x) => x.id !== id); this.save();
    this.setTokens(id, c.kind, null, null);
    const sec = readSecrets(this.secretsFile);
    if (sec[`${id}:hook`]) { delete sec[`${id}:hook`]; writeSecrets(this.secretsFile, sec); }
    this.health.delete(id); this.pairing.delete(id);
    return true;
  }

  /** A one-time 6-digit code; DM it to the bot to add yourself to the allowlist. */
  pair(id: string) {
    if (!this.get(id)) throw Object.assign(new Error("no such channel"), { status: 404 });
    return this.pairing.issue(id);
  }

  async startAll() {
    this.stopped = false;
    const generation = ++this.generation;
    for (const c of this.channels) {
      if (generation !== this.generation) return;
      if (c.enabled) await this.start(c.id);
    }
  }

  async stopAll() {
    this.stopped = true;
    this.generation++;
    await Promise.all([...this.live.keys()].map((id) => this.stop(id)));
  }

  /** A reply (or approval card) that never reached the chat shows on the channel; the next one that lands clears it. */
  private delivered(id: string, error: string | null) { if (error) this.setHealth(id, { error: redactText(DELIVERY_FAILED + error).slice(0, 200) }); else if (this.health.get(id)?.error?.startsWith(DELIVERY_FAILED)) this.setHealth(id, { error: undefined }); }
  private setHealth(id: string, h: Partial<ChannelHealth>) {
    this.health.set(id, { ...(this.health.get(id) ?? { state: "off" }), ...h });
    this.host.onChange?.(id);
  }

  async start(id: string) {
    const c = this.get(id);
    if (!c || this.stopped || this.live.has(id)) return;
    let adapter: ChannelAdapter;
    try {
      const secrets = readSecrets(this.secretsFile);
      const botToken = c.kind === "slack-socket" ? secrets[`${id}:bot`] ?? slackBotToken(c.kind, c.options) : undefined;
      const options = { ...cleanOptions(c.kind, c.options), ...(botToken ? { botToken } : {}), ...(c.kind === "lark" ? { seenFile: join(this.home, "state", `lark-seen-${id}.json`) } : {}) };
      adapter = this.factory(c.kind, secrets[id] ?? "", options);
    } catch (e) { this.setHealth(id, { state: "error", error: redactText((e as Error).message) }); return; }
    const live: Live = { adapter, chats: new Map(), nagged: new Map() };
    this.live.set(id, live);
    const current = () => this.live.get(id) === live;
    try {
      await adapter.connect({
        onState: (state, error) => { if (current()) this.setHealth(id, { state, error: error ? redactText(error) : undefined }); },
        onMessage: (m) => {
          if (current()) void this.inbound(id, m).catch((e) => {
            if (current()) this.setHealth(id, { error: redactText(String(e?.message ?? e)).slice(0, 200) });
          });
        },
        onAction: (a) => { if (current()) this.action(id, a); },
      });
    } catch (error) {
      if (current()) {
        await this.stop(id);
        if (!this.stopped && !this.live.has(id)) this.setHealth(id, { state: "error", error: redactText(String(error)) });
      }
      return;
    }
    // Re-attach to the chats this channel already talks in: a queued message, a pending approval or a reply
    // started from the web UI after a restart still reaches the chat.
    if (current()) for (const chatId of c.chats ?? []) {
      const room = boundRoom(c.role);
      if (room) this.roomBridge(c, live, chatId, room); else this.bridge(c, live, chatId, channelSession(id, chatId));
    }
  }

  async stop(id: string) {
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    for (const b of live.chats.values()) b.unsub();
    await Promise.allSettled([...live.chats.values()].map((b) => b.streamer?.finish()));
    await live.adapter.close().catch(() => {});
  }

  /** The capability path platforms post events to: /api/hooks/channels/<id>/<key>. */
  hookKey(id: string) {
    const s = readSecrets(this.secretsFile);
    if (!s[`${id}:hook`]) { s[`${id}:hook`] = randomBytes(18).toString("base64url"); writeSecrets(this.secretsFile, s); }
    return s[`${id}:hook`];
  }

  /** An event a platform pushed to this channel's hook URL. Unknown channel or wrong key → 404, nothing said. */
  async webhook(id: string, key: string, body: unknown | (() => Promise<unknown>), headers: Record<string, string | string[] | undefined>) {
    const c = this.get(id), live = this.live.get(id), want = c ? readSecrets(this.secretsFile)[`${id}:hook`] ?? "" : "";
    const a = Buffer.from(String(key)), b = Buffer.from(want);
    if (!c || !want || a.length !== b.length || !timingSafeEqual(a, b)) return { status: 404, body: { error: "not found" } };
    if (!live?.adapter.handleWebhook) return { status: 503, body: { error: "channel is not running" } };
    return live.adapter.handleWebhook(typeof body === "function" ? await body() : body, headers); // body read only after the key check
  }

  private allowed(c: Channel, userId: string) { return c.allow.some((a) => a.userId === userId); }

  /** Exposed for tests and the webhook adapter: handle one inbound message. */
  async inbound(id: string, m: InboundMessage) {
    const c = this.get(id), live = this.live.get(id);
    if (!c || !live) return;
    this.setHealth(id, { lastMessageAt: Date.now(), lastFrom: m.userName ?? m.userId });
    if (!this.allowed(c, m.userId)) {
      const code = parsePairing(m.text), verdict = m.dm && code ? this.pairing.check(id, code) : "none";
      if (verdict === "burned") this.setHealth(id, { error: PAIR_BURNED });
      if (verdict === "ok") {
        c.allow.push({ userId: m.userId, name: m.userName, at: Date.now() });
        this.save(); this.host.onChange?.(id);
        await live.adapter.sendDraft(m.chatId, `已配对。之后在这里说的话会交给「${c.name}」绑定的角色。`);
        return;
      }
      // Strangers get one short hint per 10 minutes in a DM, and silence in groups.
      const last = live.nagged.get(m.userId) ?? 0;
      if (m.dm && Date.now() - last > PAIR_TTL) {
        live.nagged.set(m.userId, Date.now());
        await live.adapter.sendDraft(m.chatId, "这个机器人还没和你配对。在 Crane 的「频道」里点「配对」，把 6 位配对码发给我。");
      }
      return;
    }
    if (!(c.chats ?? []).includes(m.chatId)) { c.chats = [...(c.chats ?? []), m.chatId].slice(-50); this.save(); }
    const room = boundRoom(c.role);
    if (room) return this.roomInbound(c, live, m, room);
    const sid = channelSession(id, m.chatId);
    this.bridge(c, live, m.chatId, sid);
    const running = this.host.isRunning(c.role, sid);
    const r = this.host.enqueue(c.role, sid, m.text);
    if (running && r.queued) await live.adapter.sendDraft(m.chatId, `排队中（前面还有 ${Math.max(0, (r.position ?? 1) - 1)} 条）。这一条回复完再接着处理。`);
  }

  private action(id: string, a: ActionEvent) {
    const c = this.get(id), live = this.live.get(id);
    if (!c || !live || !this.allowed(c, a.userId)) return;
    const b = live.chats.get(a.chatId);
    if (!b) return;
    // Buttons carry the full id; typed answers ("批准 a1b2c3") carry a short one that must match exactly one approval.
    let rid = b.approvals.has(a.requestId) ? a.requestId : "";
    if (!rid && /^[0-9a-f]{6,}$/.test(a.requestId)) {
      const hits = [...b.approvals.keys()].filter((k) => k.replace(/-/g, "").toLowerCase().startsWith(a.requestId));
      if (hits.length === 1) rid = hits[0];
    }
    if (!rid) return;
    this.host.decide(rid, { allow: a.choice !== "deny", scope: a.choice === "always" ? "always" : "once" });
  }

  /** A message to a group-bound channel: post it to the group (a discussion takes it as an interjection);
   *  while an ordinary group turn runs it waits and is posted when the turn ends. */
  private async roomInbound(c: Channel, live: Live, m: InboundMessage, room: string) {
    const rooms = this.host.rooms;
    if (!rooms?.exists(room)) { await live.adapter.sendDraft(m.chatId, "绑定的群组已不存在。在 Crane 的「频道」里换一个绑定。"); return; }
    this.roomBridge(c, live, m.chatId, room);
    try { rooms.post(room, m.text); }
    catch (e) {
      if ((e as { status?: number }).status !== 409) throw e;
      const q = (live.waiting ??= new Map()).get(m.chatId) ?? [];
      q.push(m.text); live.waiting.set(m.chatId, q);
      await live.adapter.sendDraft(m.chatId, `排队中（前面还有 ${q.length - 1} 条）。群组这一轮说完再接着处理。`);
    }
  }

  /** Mirror a group into a chat: each member's reply streams as its own message, headed 「名字 → 名字」;
   *  stop reasons are one short line; approvals inside members' turns arrive as buttons. */
  private roomBridge(c: Channel, live: Live, chatId: string, room: string) {
    if (live.chats.has(chatId) || !this.host.rooms) return;
    const rooms = this.host.rooms, a = live.adapter;
    const b: ChatBridge = { unsub: () => {}, streamer: null, committed: [], partial: "", error: "", approvals: new Map(), out: new ChatOutbox() };
    live.chats.set(chatId, b);
    const mode: StreamMode = (a as { canEdit?: boolean }).canEdit === false ? "final" : c.mode;
    let who = "", head = "";
    const header = (from: string, to?: string[]) => `【${rooms.roleName(from)}${to?.length ? " → " + to.map((x) => x === "user" ? "你" : rooms.roleName(x)).join("、") : ""}】`;
    const text = () => [head, [...b.committed, b.partial].filter((x) => x.trim()).join("\n\n")].filter(Boolean).join("\n");
    const open = (role: string, to: string[]) => {
      void b.streamer?.finish(text());
      who = role; head = header(role, to); b.committed = []; b.partial = ""; b.error = "";
      b.streamer = new DraftStreamer({
        send: (t, final) => a.sendDraft(chatId, t, final), edit: (id, t) => a.editDraft(chatId, id, t), finalize: (id, t) => a.finalize(chatId, id, t),
      }, a.limits, { mode, placeholder: `${head}\n…`, gate: b.out.barrier(), onDelivery: (err) => this.delivered(c.id, err) });
      void b.streamer.start();
    };
    const close = (final?: string): Promise<unknown> => { const s = b.streamer; b.streamer = null; who = ""; return s ? s.finish(final).catch(() => {}) : Promise.resolve(); };
    b.unsub = rooms.subscribe(room, (u: any) => {
      if (u.type === "speaking") { open(u.role, u.to); return; }
      if (u.type === "member") {
        const e = u.event as AnyEvent;
        const key = { stream: `member:${u.sessionId}`, seq: (e as { id?: number }).id, ts: (e as { ts?: number }).ts };
        if (e.type === "approval") {
          const prompt = approvalPrompt(e); prompt.title = `${rooms.roleName(u.role)} · ${prompt.title}`;
          // the button goes out after what this member has said so far, and after anything queued before it
          const s = u.role === who ? b.streamer : null;
          b.approvals.set(e.requestId, { prompt, msgId: b.out.push(key, async () => { await s?.flushNow(); return a.askApproval(chatId, prompt); }).catch((err) => { this.delivered(c.id, String(err?.message ?? err)); return ""; }) });
        }
        if (e.type === "approval_decision") {
          const ap = b.approvals.get(e.requestId);
          if (ap) { b.approvals.delete(e.requestId); const outcome = e.by === "expired" ? "已过期" : e.allow ? OUTCOME[e.scope] ?? "已允许" : "已拒绝"; void b.out.push(key, async () => { const mid = await ap.msgId; if (mid) await a.settleApproval(chatId, mid, ap.prompt, outcome); }).catch(() => {}); }
        }
        const s = b.streamer;
        if (!s || u.role !== who) return;
        if (e.type === "delta") { b.partial = e.snapshot ? e.text : b.partial + e.text; s.update(text()); return; }
        if (e.type === "assistant") { if (e.text?.trim()) b.committed.push(e.text); b.partial = ""; s.update(text()); }
        if (e.type === "tool_result" || e.type === "approval_decision") s.status(null);
        const line = statusFor(e);
        if (line) s.status(line);
        return;
      }
      if (u.type === "pass") { if (u.role === who) void close(`【${rooms.roleName(u.role)}】没有补充。`); return; }
      if (u.type === "entry") {
        const key = { stream: "room", seq: u.id, ts: u.ts };
        if (u.from === "system") { const closing = close(); void b.out.push(key, async () => { await closing; return a.sendDraft(chatId, `· ${u.text}`); }).catch(() => {}); return; }
        if (u.from === "user") { if (u.kind === "topic") void b.out.push(key, () => a.sendDraft(chatId, `【讨论】${u.text}`)).catch(() => {}); return; }
        const note = !u.status || u.status === "done" ? "" : u.status === "cancelled" ? "（已停止）" : `（没有完成：${u.status}）`;
        const body = [header(u.from, u.to), [u.text, note].filter(Boolean).join("\n\n")].join("\n");
        if (u.from === who) void close(body); else void b.out.push(key, () => a.sendDraft(chatId, body)).catch(() => {});
        return;
      }
      if (u.type === "round" && !u.running) {
        void close();
        // the turn is over: post what this chat said while it ran, one message (posting starts the next turn)
        const q = live.waiting?.get(chatId);
        if (q?.length && !rooms.isRunning(room)) { live.waiting!.delete(chatId); try { rooms.post(room, q.join("\n\n")); } catch { live.waiting!.set(chatId, q); } }
      }
    });
  }

  /** Follow the conversation's event log and mirror each turn into the chat. */
  private bridge(c: Channel, live: Live, chatId: string, sid: string) {
    if (live.chats.has(chatId)) return;
    const a = live.adapter;
    const b: ChatBridge = { unsub: () => {}, streamer: null, committed: [], partial: "", error: "", approvals: new Map(), out: new ChatOutbox() };
    live.chats.set(chatId, b);
    const text = () => [...b.committed, b.partial].filter((s) => s.trim()).join("\n\n");
    const mode: StreamMode = (a as { canEdit?: boolean }).canEdit === false ? "final" : c.mode;
    const log = this.host.session(c.role, sid);
    b.unsub = log.subscribe((e: AnyEvent) => {
      if (e.type === "user") {
        void b.streamer?.finish(text());
        b.committed = []; b.partial = ""; b.error = "";
        b.streamer = new DraftStreamer({
          send: (t, final) => a.sendDraft(chatId, t, final), edit: (id, t) => a.editDraft(chatId, id, t), finalize: (id, t) => a.finalize(chatId, id, t),
        }, a.limits, { mode, placeholder: "…", gate: b.out.barrier(), onDelivery: (err) => this.delivered(c.id, err) });
        void b.streamer.start();
        return;
      }
      const s = b.streamer;
      if (!s) return;
      if (e.type === "delta") { b.partial = e.snapshot ? e.text : b.partial + e.text; s.update(text()); return; }
      if (e.type === "assistant") { if (e.text?.trim()) b.committed.push(e.text); b.partial = ""; s.update(text()); }
      if (e.type === "tool_result") s.status(null);
      const line = statusFor(e);
      if (line) s.status(line);
      // approvals and their outcomes go out in event order (seq, then time), each after the text streamed before it
      const key = { stream: sid, seq: (e as { id?: number }).id, ts: (e as { ts?: number }).ts };
      if (e.type === "approval") {
        const prompt = approvalPrompt(e);
        b.approvals.set(e.requestId, { prompt, msgId: b.out.push(key, async () => { await s.flushNow(); return a.askApproval(chatId, prompt); }).catch((err) => { this.delivered(c.id, String(err?.message ?? err)); return ""; }) });
      }
      if (e.type === "approval_decision") {
        const ap = b.approvals.get(e.requestId);
        if (ap) {
          b.approvals.delete(e.requestId);
          const outcome = e.by === "expired" ? "已过期" : e.allow ? OUTCOME[e.scope] ?? "已允许" : "已拒绝";
          void b.out.push(key, async () => { const mid = await ap.msgId; if (mid) await a.settleApproval(chatId, mid, ap.prompt, outcome); }).catch(() => {});
        }
        s.status(null);
      }
      if (e.type === "error") b.error = e.text;
      if (e.type === "done") {
        const note = e.status === "done" ? "" : e.status === "cancelled" ? "（已停止）" : `（${b.error ? b.error.slice(0, 200) : "没有完成：" + e.status}）`;
        const body = text() || e.text;
        b.streamer = null;
        void s.finish([body, note].filter(Boolean).join("\n\n"));
      }
    }, log.lastId);
  }
}

const CHANNEL_OPTIONS: Record<ChannelKind, string[]> = {
  telegram: ["apiBase"],
  discord: ["apiBase", "gatewayUrl"],
  lark: ["apiBase", "region"],
  "slack-socket": ["apiBase", "channelId", "threadTs"],
  webhook: ["format"],
};

function slackBotToken(kind: ChannelKind, options: unknown): string | undefined {
  if (kind !== "slack-socket" || !options || typeof options !== "object" || !Object.hasOwn(options, "botToken")) return;
  const value = (options as { botToken: unknown }).botToken;
  if (typeof value === "string" && value.trim() && value.length <= 300) return value.trim();
}

function cleanOptions(kind: ChannelKind, o: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (o && typeof o === "object" && !Array.isArray(o))
    for (const [k, v] of Object.entries(o)) if (CHANNEL_OPTIONS[kind].includes(k) && typeof v === "string" && v.length <= 300) out[k] = v;
  return out;
}
