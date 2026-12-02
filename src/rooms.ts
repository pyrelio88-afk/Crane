/**
 * Rooms (群聊): one conversation with several roles.
 *
 * A room does not merge the roles' minds. Every member keeps its own session, memory, accounts,
 * tools and permissions; the room is only a shared transcript plus routing:
 *  - `@角色` (id or name) addresses one or more members, `@所有人` / `@all` addresses everyone;
 *  - with no mention, the member who spoke last answers (or the first member);
 *  - each addressed member gets, as its user message, what was said in the room since it last spoke.
 * Members answer one after another, so a later one can read the earlier answers of the same round.
 *
 * A room turn (one user message) may run more than one round: a member that @-mentions a teammate who has not
 * spoken or been asked in this room turn brings it into the next round; a reply that opens by addressing a member who already
 * spoke (its first @mention) asks that member back, so roles answer each other and not only the user. Every line records
 * who it is addressed to (`to`). A member with nothing to add replies `(pass)` and stays silent in the transcript.
 * A room turn ends when a round names nobody, after ROOM_MAX_ROUNDS rounds, after ROOM_MAX_REPLIES replies, or when a
 * reply repeats earlier content (room-talk.ts loopCheck) — a stop line in the transcript then says why.
 *
 * Layout: ~/.crane/rooms/<id>.json (meta) and ~/.crane/rooms/<id>.jsonl (transcript, one entry per line).
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync, readdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { assertStoreWritable, loadJsonStore, type CorruptStore } from "./store-guard.ts";
import { isPlainObject } from "./http-status.ts";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { Crane } from "./engine.ts";
import { allAgree, loopCheck, memberFailure, saysConclusion, stopLine, turnSpend, type RoomMemberIssue, type Spoken, type StopReason } from "./room-talk.ts";
import { redactLogText, redactText } from "./security/redact.ts";
import { applyFiling, type RoomForkSource } from "./filing.ts";

export interface FinalDeliverableSeal {
  id: string;
  from: string;
  title: string;
  content: string;
  sealedAt: number;
  entryId: number;
}

export function parseFinalDeliverable(text: string): { title: string; content: string } | null {
  const m = /(?:^|\n)\s*(?:\[FINAL\]|【FINAL】)[:：\s-]*(.*)$/is.exec(text ?? "");
  if (!m) return null;
  const body = m[1].trim() || (text ?? "").replace(/(?:\[FINAL\]|【FINAL】)/gi, "").trim();
  const firstLine = body.split(/\r?\n/)[0]?.replace(/^#+\s*/, "").trim() || "最终共识交付物";
  return { title: firstLine.slice(0, 80), content: body || "共识已达成" };
}

export type RoomMeta = {
  id: string;
  title: string;
  members: string[];
  sessions: Record<string, string>;
  created: number;
  discussion?: Discussion;
  seal?: FinalDeliverableSeal;
  vaultMountIds?: string[];
  mcpOverrides?: Record<string, { enabled: boolean }>;
  externalId?: string;
  mode?: "manual" | "auto";
  maxReplies?: number;
  /** R2a (ADR-0007): set when the room was started by adding a Bot to an existing conversation (P3 writes it). */
  forkedFrom?: RoomForkSource;
  pinned?: boolean;
  /** Reserved: rooms have their own sidebar section; the id is kept for a later project view. */
  projectId?: string;
};

/** 讨论 / 辩论: chosen members take turns on one topic until a stop condition or a guardrail ends it. */
export type DiscussionStop = "turns" | "agree" | "concluded";
export type Discussion = {
  id: string; topic: string; members: string[]; maxTurns: number; stop: DiscussionStop;
  tokenCap?: number; costCap?: number;
  state: "running" | "paused" | "done"; turn: number; speaker?: string;
  tokens: number; cost: number; reason?: StopReason; started: number; ended?: number;
};
export const DISCUSSION_MAX_TURNS = 40;
/** `to`: who a line is addressed to (member ids, or "user"); `from: "system"` lines carry a stop reason (`kind: "stop"`). */
export type RoomEntry = { id: number; ts: number; from: string; text: string; status?: "done" | "error" | "cancelled" | "interrupted"; sessionId?: string; issue?: RoomMemberIssue;
  externalId?: string;
  to?: string[]; kind?: "stop" | "topic"; reason?: StopReason; discussion?: string; maxTurns?: number };
/** Live updates: persisted entries, plus transient member events (`member`) forwarded while a member is answering. */
export type RoomUpdate = ({ type: "entry" } & RoomEntry) | { type: "member"; role: string; sessionId: string; event: any } | { type: "round"; running: boolean; stopping?: boolean; queue: string[]; round?: number }
  | { type: "pass"; role: string } | { type: "speaking"; role: string; to: string[] } | { type: "discussion"; discussion: Discussion } | { type: "seal"; seal: FinalDeliverableSeal };

type RoomActivity = { last?: Pick<RoomEntry, "id" | "ts" | "from" | "text">; running?: boolean; stopping?: boolean };

function lastRoomEntry(file: string): RoomEntry | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code === "ENOENT") return;
    throw problem;
  }
  const parse = (line: Buffer): RoomEntry | undefined => {
    if (!line.length) return;
    try {
      const entry = JSON.parse(line.toString("utf8")) as RoomEntry | null;
      if (entry && Number.isSafeInteger(entry.id) && entry.id > 0 && typeof entry.text === "string") return entry;
    } catch {
      // A torn write may leave a partial trailing record.
    }
  };
  try {
    const bytes = Buffer.alloc(8192);
    const pieces: Buffer[] = [];
    for (let offset = fstatSync(fd).size; offset > 0;) {
      const count = Math.min(offset, bytes.length);
      offset -= count;
      const chunk = bytes.subarray(0, readSync(fd, bytes, 0, count, offset));
      for (let end = chunk.length; end > 0;) {
        const newline = chunk.lastIndexOf(10, end - 1);
        if (newline < 0) {
          pieces.push(Buffer.from(chunk.subarray(0, end)));
          break;
        }
        const fragment = chunk.subarray(newline + 1, end);
        const line = pieces.length ? Buffer.concat([fragment, ...pieces.reverse()]) : fragment;
        const entry = parse(line);
        if (entry) return entry;
        pieces.length = 0;
        end = newline;
      }
    }
    return parse(Buffer.concat(pieces.reverse()));
  } finally {
    closeSync(fd);
  }
}

const ALL = new Set(["all", "所有人", "大家", "everyone"]);
export const ROOM_MAX_ROUNDS = 3;
export const ROOM_MAX_REPLIES = 10;
/** "(pass)", "（pass）", "(跳过)" or a bare "pass" / "跳过": the member has nothing to add. */
export function isPass(text: string): boolean {
  return /^\s*[(（]?\s*(pass|跳过|略过)\s*[)）]?\s*[。.!！]?\s*$/i.test(text ?? "");
}

export class Rooms {
  dir: string;
  private subs = new Map<string, Set<(u: RoomUpdate) => void>>();
  private running = new Map<string, string[]>(); // room id → members still to answer this round
  private stopping = new Set<string>();
  private roundSignals = new Map<string, AbortController>();
  private cache = new Map<string, RoomEntry[]>();
  private rosterChanges = new Map<string, RoomActivity>();
  private rosterStatus = new Map<string, "running" | "stopping">();
  /** Live control of a running discussion: pause / resume / stop, and who an interjection hands the word to. */
  private talks = new Map<string, { d: Discussion; resume?: () => void; stop?: boolean; next?: string; heard?: boolean }>();

  private crane: Crane;
  private onRosterActivity?: (id: string, change: RoomActivity) => void;
  constructor(crane: Crane, onRosterActivity?: (id: string, change: RoomActivity) => void) {
    this.crane = crane;
    this.onRosterActivity = onRosterActivity;
    this.dir = join(crane.home, "rooms");
  }

  private metaPath(id: string) { return join(this.dir, `${id}.json`); }
  private logPath(id: string) { return join(this.dir, `${id}.jsonl`); }
  private check(id: string) { if (!/^[\w-]+$/.test(id)) throw Object.assign(new Error("bad room id"), { status: 400 }); }

  list(): (RoomMeta & { updated: number; last?: RoomEntry; running: boolean; stopping: boolean })[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((f) => f.endsWith(".json")).map((f) => {
      const meta = this.get(f.slice(0, -5));
      const log = this.cache.get(meta.id);
      // Initial roster uses the last complete line without hydrating every transcript.
      const last = log ? log.at(-1) : lastRoomEntry(this.logPath(meta.id));
      return { ...meta, updated: last?.ts ?? meta.created, last, running: this.running.has(meta.id), stopping: this.stopping.has(meta.id) };
    }).sort((a, b) => b.updated - a.updated);
  }

  get(id: string): RoomMeta {
    this.check(id);
    if (!existsSync(this.metaPath(id))) throw Object.assign(new Error(`no such room ${id}`), { status: 404 });
    return JSON.parse(readFileSync(this.metaPath(id), "utf8"));
  }

  private isValidMember(id: string): boolean {
    if (this.crane.agents.has(id)) return true;
    const bot = this.crane.bots?.get(id);
    return Boolean(bot && (bot.transport === "native" || (bot.roleId && this.crane.agents.has(bot.roleId))));
  }

  create(members: string[], title?: string): RoomMeta {
    const ids = [...new Set(members)].filter((m) => this.isValidMember(m));
    if (ids.length < 2) throw Object.assign(new Error("a room needs at least two roles"), { status: 400 });
    mkdirSync(this.dir, { recursive: true });
    const names = ids.map((m) => this.roleName(m));
    // RB2 BU-10: the relay mode is written at creation (auto, what a room without mode always ran as).
    const meta: RoomMeta = { id: `r${Date.now()}-${randomUUID().slice(0, 6)}`, title: (title || names.join("、")).slice(0, 80), members: ids, sessions: {}, created: Date.now(), mode: "auto" };
    this.save(meta);
    return meta;
  }

  importBotArk(source: { id: string; localId?: string; title: string; members: string[]; mode?: RoomMeta["mode"]; maxReplies?: number;
    messages: Array<{ id: string; from: string; text: string; ts?: number }>;
    seal?: { entryId: string; from: string; title: string; content: string; sealedAt: number } }) {
    const previous = this.list().find((room) => room.externalId === source.id || room.id === source.localId);
    if (previous?.running) return { room: previous, added: 0 };
    const meta: RoomMeta = previous ? this.get(previous.id) : {
      id: `r${Date.now()}-${randomUUID().slice(0, 6)}`, title: source.title.trim().slice(0, 80), members: [],
      sessions: {}, created: Date.now(), externalId: source.id, mode: source.mode,
      maxReplies: typeof source.maxReplies === "number" ? Math.max(1, Math.min(ROOM_MAX_REPLIES, source.maxReplies)) : undefined,
    };
    meta.members = [...new Set([...meta.members, ...source.members])];
    mkdirSync(this.dir, { recursive: true });
    this.save(meta);
    const entries = this.entries(meta.id);
    const ids = new Set(entries.flatMap((entry) => entry.externalId ? [entry.externalId] : []));
    let added = 0;
    for (const entry of source.messages) {
      if (ids.has(entry.id)) continue;
      if (source.localId === meta.id && entries.some((local) => String(local.id) === entry.id && local.text === entry.text && local.from === entry.from)) continue;
      this.append(meta.id, { from: entry.from, text: entry.text, externalId: entry.id }, entry.ts);
      ids.add(entry.id);
      added++;
    }
    const room = this.get(meta.id);
    if (source.seal && (!room.seal || source.seal.sealedAt >= room.seal.sealedAt)) {
      const seal = source.seal;
      const entry = this.entries(room.id).find((entry) => entry.externalId === seal.entryId
        || (room.id === source.localId && String(entry.id) === seal.entryId));
      if (entry && entry.from === seal.from && entry.text.startsWith("[FINAL]")) {
        room.seal = { ...seal, id: `seal-${entry.id}`, entryId: entry.id };
        this.save(room);
      }
    }
    return { room, added };
  }

  update(id: string, patch: { title?: string; members?: string[]; mode?: "manual" | "auto"; maxReplies?: number; pinned?: boolean; projectId?: string | null }): RoomMeta {
    const meta = this.get(id);
    applyFiling(meta, { pinned: patch.pinned, projectId: patch.projectId });
    if (typeof patch.title === "string" && patch.title.trim()) meta.title = patch.title.trim().slice(0, 80);
    if (Array.isArray(patch.members)) {
      const ids = [...new Set(patch.members)].filter((m) => this.isValidMember(m));
      if (ids.length < 2) throw Object.assign(new Error("a room needs at least two roles"), { status: 400 });
      meta.members = ids;
    }
    if (patch.mode === "auto" || patch.mode === "manual") meta.mode = patch.mode;
    if (Number.isInteger(patch.maxReplies) && patch.maxReplies! >= 1 && patch.maxReplies! <= ROOM_MAX_REPLIES) meta.maxReplies = patch.maxReplies;
    this.save(meta);
    return meta;
  }

  private save(meta: RoomMeta) { writeJsonAtomic(this.metaPath(meta.id), meta); }

  entries(id: string, since = 0): RoomEntry[] { return this.log(id).filter((e) => e.id > since); }

  entriesPage(
    id: string,
    opts: { limit?: number; before?: number; since?: number } = {},
  ): { entries: RoomEntry[]; hasMore: boolean; oldestId: number | null; latestId: number | null; total: number } {
    const all = this.log(id);
    const total = all.length;
    const latestId = all.length ? all[all.length - 1].id : null;
    let slice = all;
    if (typeof opts.since === "number" && opts.since > 0) {
      slice = slice.filter((e) => e.id > opts.since!);
    }
    if (typeof opts.before === "number" && opts.before > 0) {
      slice = slice.filter((e) => e.id < opts.before!);
    }
    const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(200, Math.floor(opts.limit))
      : undefined;
    const page = limit && slice.length > limit ? slice.slice(-limit) : slice;
    const firstId = page.length ? page[0].id : null;
    const hasMore = firstId !== null ? all.some((e) => e.id < firstId) : false;
    return {
      entries: page,
      hasMore,
      oldestId: firstId,
      latestId,
      total,
    };
  }

  private log(id: string): RoomEntry[] {
    this.check(id);
    let log = this.cache.get(id);
    if (!log) {
      log = existsSync(this.logPath(id))
        ? readFileSync(this.logPath(id), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
        : [];
      this.cache.set(id, log);
    }
    return log;
  }

  isRunning(id: string) { return this.running.has(id); }
  isStopping(id: string) { return this.stopping.has(id); }

  subscribe(id: string, fn: (u: RoomUpdate) => void) {
    let set = this.subs.get(id);
    if (!set) this.subs.set(id, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  private emit(id: string, u: RoomUpdate) {
    for (const fn of this.subs.get(id) ?? []) { try { fn(u); } catch {} }
    if (!this.onRosterActivity) return;
    if (u.type === "entry") {
      this.queueRosterActivity(id, { last: { id: u.id, ts: u.ts, from: u.from, text: redactText(u.text).slice(0, 240) } });
    } else if (u.type === "round") {
      const status = !u.running ? undefined : u.stopping ? "stopping" : "running";
      if (status === this.rosterStatus.get(id)) return;
      if (status) this.rosterStatus.set(id, status);
      else this.rosterStatus.delete(id);
      this.queueRosterActivity(id, { running: u.running, stopping: status === "stopping" });
    }
  }

  private queueRosterActivity(id: string, change: RoomActivity) {
    if (!this.rosterChanges.size) queueMicrotask(() => {
      const pending = this.rosterChanges;
      this.rosterChanges = new Map();
      for (const [roomId, update] of pending) this.onRosterActivity?.(roomId, update);
    });
    this.rosterChanges.set(id, { ...this.rosterChanges.get(id), ...change });
  }

  private append(id: string, e: Omit<RoomEntry, "id" | "ts">, ts = Date.now()): RoomEntry {
    const log = this.log(id);
    const entry: RoomEntry = { ...e, id: (log[log.length - 1]?.id ?? 0) + 1, ts };
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.logPath(id), JSON.stringify(entry) + "\n");
    log.push(entry);
    this.emit(id, { type: "entry", ...entry });
    const parsedSeal = e.from !== "user" && e.from !== "system" ? parseFinalDeliverable(e.text) : null;
    if (parsedSeal) {
      const seal: FinalDeliverableSeal = {
        id: `seal-${entry.id}`,
        from: e.from,
        title: parsedSeal.title,
        content: parsedSeal.content,
        sealedAt: entry.ts,
        entryId: entry.id,
      };
      const meta = this.get(id);
      meta.seal = seal;
      this.save(meta);
      this.emit(id, { type: "seal", seal });
    }
    return entry;
  }

  setVaultMounts(id: string, mountIds: string[]): RoomMeta {
    const meta = this.get(id);
    meta.vaultMountIds = [...new Set(mountIds.filter((x) => typeof x === "string" && x.trim()))];
    this.save(meta);
    return meta;
  }

  setMcpOverrides(id: string, overrides: Record<string, { enabled: boolean }>): RoomMeta {
    const meta = this.get(id);
    meta.mcpOverrides = overrides;
    this.save(meta);
    return meta;
  }

  sealDeliverable(id: string, input: { from?: string; title?: string; content: string }): FinalDeliverableSeal {
    const content = input.content.trim();
    if (!content) throw Object.assign(new Error("seal content required"), { status: 400 });
    const entry = this.append(id, {
      from: input.from || "system",
      text: `[FINAL] ${input.title ? `${input.title}\n` : ""}${content}`,
    });
    const meta = this.get(id);
    if (meta.seal) return meta.seal;
    const seal: FinalDeliverableSeal = {
      id: `seal-${entry.id}`,
      from: input.from || "system",
      title: input.title?.trim() || "最终共识交付物",
      content,
      sealedAt: entry.ts,
      entryId: entry.id,
    };
    meta.seal = seal;
    this.save(meta);
    this.emit(id, { type: "seal", seal });
    return seal;
  }

  /** Members a text @-mentions, in mention order (supports space-containing names like @Grok Bot & explicit mentionIds); every member for @所有人 / @all. */
  mentions(meta: RoomMeta, text: string, explicitMentionIds?: string[]): string[] {
    const found: string[] = [];
    const add = (id: string) => {
      if (meta.members.includes(id) && !found.includes(id)) found.push(id);
    };
    const body = text ?? "";
    if (/@(all|所有人|everyone)(?=[\s@,，。.!！?？:：]|$)/i.test(body)) {
      return [...meta.members];
    }
    if (Array.isArray(explicitMentionIds)) {
      for (const id of explicitMentionIds) {
        if (typeof id === "string") add(id);
      }
    }
    // Match sorted member names/IDs (longest first so `@Grok Bot` wins over `@Grok`)
    const candidates = meta.members
      .flatMap((id) => {
        const name = this.roleName(id);
        const list = [{ label: name, id }];
        if (id !== name) list.push({ label: id, id });
        return list;
      })
      .filter((c) => c.label.length > 0)
      .sort((a, b) => b.label.length - a.label.length);
    const matches: Array<{ pos: number; id: string }> = [];
    let scanIdx = 0;
    while (scanIdx < body.length) {
      const atIdx = body.indexOf("@", scanIdx);
      if (atIdx < 0) break;
      const rest = body.slice(atIdx + 1);
      const hit = candidates.find((c) => {
        if (!rest.startsWith(c.label)) return false;
        const nextChar = rest[c.label.length];
        return !nextChar || /[\s@,，。.!！?？:：;；)）\]]/.test(nextChar);
      });
      if (hit) {
        matches.push({ pos: atIdx, id: hit.id });
        scanIdx = atIdx + 1 + hit.label.length;
        continue;
      }
      const wordMatch = /^([^\s@,，。.!！?？:：]+)/.exec(rest);
      if (wordMatch) {
        const w = wordMatch[1];
        if (ALL.has(w.toLowerCase())) return [...meta.members];
        const fallbackHit = meta.members.find((id) => id === w || this.roleName(id) === w);
        if (fallbackHit) matches.push({ pos: atIdx, id: fallbackHit });
      }
      scanIdx = atIdx + 1;
    }
    for (const m of matches) add(m.id);
    return found;
  }

  /** Who answers a message: mentioned members (in mention order), everyone for @所有人, else the last speaker / first member. */
  targets(meta: RoomMeta, text: string, explicitMentionIds?: string[]): string[] {
    const found = this.mentions(meta, text, explicitMentionIds);
    if (found.length) return found;
    const lastRole = [...this.entries(meta.id)].reverse().find((e) =>
      e.from !== "user" && (!e.status || e.status === "done") && meta.members.includes(e.from));
    const fallback = lastRole?.from ?? meta.members[0];
    return fallback ? [fallback] : [];
  }

  /** What a member is told: everything said in the room since it last spoke (its own lines excluded). */
  promptFor(meta: RoomMeta, role: string): string {
    const log = this.entries(meta.id);
    let start = 0;
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].from === role && (!log[i].status || log[i].status === "done")) { start = i + 1; break; }
    }
    const name = (from: string) => this.roleName(from);
    const others = meta.members.filter((m) => m !== role).map(name).join("、");
    // a teammate's line addressed to this member is marked, so it knows it is being asked
    const toYou = (e: RoomEntry) => e.from !== "user" && e.to?.includes(role) ? "（对你）" : "";
    const lines = log.slice(start).filter((e) => e.from !== role && e.from !== "system" && e.status !== "error" && e.text)
      .map((e) => `${name(e.from)}${toYou(e)}：${e.text}`);
    const expanded = this.crane.workspaceVault
      ? this.crane.workspaceVault.expandVaultMentions(lines.join("\n\n"), meta.vaultMountIds ?? []).expandedText
      : lines.join("\n\n");
    return `[群聊「${meta.title}」，成员：你、${others}。下面是你上次发言之后群里的消息，最后一条是轮到你回答的原因。只代表你自己回答，不要替其他角色发言。需要某位成员接手时写 @名字；达成最终共识交付物时以 [FINAL] 标题 开头；没有要补充的就只回复 (pass)。]\n\n${expanded}`;
  }

  /** Post a user message; the addressed members answer in the background, one after another. */
  post(id: string, text: string, opts?: { mentionIds?: string[] }): { entry: RoomEntry; targets: string[]; interjected?: boolean } {
    const meta = this.get(id);
    const talk = this.talks.get(id);
    if (talk && !talk.stop) {
      // 插话: the line joins the discussion; the next speaker reads it, and an @mention hands that member the word.
      const named = this.mentions(meta, text, opts?.mentionIds).filter((m) => talk.d.members.includes(m));
      if (named.length) talk.next = named[0];
      talk.heard = true;
      const entry = this.append(id, { from: "user", text, to: named.length ? named : [...talk.d.members], discussion: talk.d.id });
      return { entry, targets: named, interjected: true };
    }
    if (this.running.has(id) && !this.stopping.has(id)) throw Object.assign(new Error("this room is still answering"), { status: 409 });
    const targets = this.targets(meta, text, opts?.mentionIds);
    const entry = this.append(id, { from: "user", text, to: targets });
    if (!targets.length) return { entry, targets };
    this.stopping.delete(id);
    const queue = [...targets];
    const controller = new AbortController();
    this.roundSignals.set(id, controller);
    this.running.set(id, queue);
    this.emit(id, { type: "round", running: true, stopping: false, queue: [...queue] });
    void this.round(meta, targets, queue, controller);
    return { entry, targets };
  }

  private async round(meta: RoomMeta, targets: string[], queue: string[], controller: AbortController) {
    // A round owns the room only while its own queue is the running one: after a cancel, a new post may start the
    // next round while this one is still unwinding, and this one must then neither run on nor touch the new queue.
    const mine = () => this.running.get(meta.id) === queue;
    const asked = new Set(targets);   // spoke or was asked in this room turn
    const askedBy = new Map<string, string>(targets.map((t) => [t, "user"]));
    const said: Spoken[] = [];
    let replies = 0, stop: StopReason | null = null, stopBy = "", skipped: string[] = [];
    const maxReplies = meta.maxReplies ?? ROOM_MAX_REPLIES;
    try {
      for (let round = 1; round <= ROOM_MAX_ROUNDS && targets.length && mine() && !stop && !this.stopping.has(meta.id); round++) {
        const next: string[] = [];
        for (const role of targets) {
          if (!mine() || stop || this.stopping.has(meta.id)) break; // cancelled, superseded by a newer round, or a guardrail fired
          if (replies >= maxReplies) break;
          const fresh = this.get(meta.id);
          const by = askedBy.get(role) ?? "user";
          if (fresh.members.includes(role) && this.isValidMember(role)) this.emit(meta.id, { type: "speaking", role, to: [by] });
          const { text, status, sid, issue } = await this.speak(fresh, role, this.promptFor(fresh, role), controller.signal);
          if (!mine()) break;
          if (this.stopping.has(meta.id) || status === "cancelled" || controller.signal.aborted) {
            if (text.trim() && !isPass(text)) {
              this.append(meta.id, { from: role, text, status: "cancelled", sessionId: sid, to: [by] });
            }
            break;
          }
          if (status === "done") replies++;
          if (status === "done" && isPass(text)) this.emit(meta.id, { type: "pass", role });
          else {
            const named = status === "done" ? this.mentions(fresh, text).filter((m) => m !== role) : [];
            this.append(meta.id, { from: role, text, status, sessionId: sid, to: named.length ? named : [by], ...(issue ? { issue } : {}) });
          }
          if (fresh.mode !== "manual" && status === "done" && !isPass(text)) {
            said.push({ from: role, text });
            const loop = loopCheck(said);
            if (loop) { stop = loop; stopBy = role; }
            const named = this.mentions(fresh, text).filter((m) => m !== role);
            for (const [i, m] of named.entries()) {
              // a newcomer joins on any mention; someone who already spoke is asked back only when the reply opens on them
              if (next.includes(m) || (asked.has(m) && i > 0)) continue;
              asked.add(m); askedBy.set(m, role); next.push(m);
            }
          }
          if (mine()) { queue.shift(); this.emit(meta.id, { type: "round", running: true, stopping: this.stopping.has(meta.id), queue: [...queue], round }); }
        }
        if (!mine() || stop || this.stopping.has(meta.id)) break;
        // RB2 BU-11: addressed members the reply cap cut off are named in the stop line, not skipped silently.
        const unheard = targets.filter((m) => queue.includes(m));
        if (replies >= maxReplies && unheard.length) { stop = "replies"; skipped = unheard; break; }
        if (next.length && (replies >= maxReplies || round === ROOM_MAX_ROUNDS)) { stop = "replies"; break; }
        if (replies >= maxReplies || round === ROOM_MAX_ROUNDS) break;
        targets = next;
        queue.push(...next);
        if (next.length) this.emit(meta.id, { type: "round", running: true, stopping: this.stopping.has(meta.id), queue: [...queue], round: round + 1 });
      }
      if (stop && mine() && !this.stopping.has(meta.id)) {
        this.stopEntry(meta.id, stop, { by: stopBy ? this.roleName(stopBy) : undefined,
          ...(stop === "replies" ? { maxReplies, skipped: skipped.map((m) => this.roleName(m)) } : {}) });
      }
    } finally {
      if (mine()) {
        this.stopping.delete(meta.id);
        this.running.delete(meta.id);
      }
      if (this.roundSignals.get(meta.id) === controller) this.roundSignals.delete(meta.id);
      if (!this.running.has(meta.id)) this.emit(meta.id, { type: "round", running: false, stopping: false, queue: [] });
    }
  }

  roleName(id: string) {
    if (id === "user") return "用户";
    if (this.crane.agents.has(id)) return this.crane.agent(id).role.name;
    const bot = this.crane.bots?.get(id);
    return bot?.name ?? id;
  }

  /** A system line saying why the talk stopped (the UI shows it as a quiet note, channels as one short line). */
  private stopEntry(id: string, reason: StopReason, d: Parameters<typeof stopLine>[1] = {}) {
    return this.append(id, { from: "system", kind: "stop", reason, text: stopLine(reason, d) });
  }

  /** One member's turn in the room: its own session, its tokens forwarded live. */
  private async speak(meta: RoomMeta, role: string, prompt: string, signal?: AbortSignal): Promise<{ text: string; status: RoomEntry["status"]; sid?: string; events: any[]; issue?: RoomMemberIssue }> {
    if (!meta.members.includes(role) || !this.isValidMember(role)) {
      return { text: "该成员已不可用，请检查群聊成员设置。", status: "error", events: [] };
    }
    const bot = !this.crane.agents.has(role) ? this.crane.bots?.get(role) : undefined;
    if (bot?.archivedAt) return { ...memberFailure(bot), status: "error", events: [] };

    if (bot) {
      let sid = meta.sessions[role];
      if (!sid) { sid = this.crane.newSessionId(); meta.sessions[role] = sid; this.save(meta); }
      let partial = "";
      const events: any[] = []; // RB2 BL-08: the member's assistant steps (with usage) count toward discussion caps
      try {
        const text = await this.crane.runStandaloneBotTurn(bot.id, prompt, (d) => {
          if (d.type === "text" && d.text) partial += d.text;
          this.emit(meta.id, {
            type: "member",
            role,
            sessionId: sid!,
            event: { type: d.type === "reasoning" ? "thought" : "delta", text: d.text },
          });
        }, signal, { scope: `room:${meta.id}`, emit: (event) => { if (event.type === "assistant") events.push(event); } });
        return { text, status: signal?.aborted ? "cancelled" : "done", sid, events };
      } catch (e: any) {
        if (signal?.aborted) return { text: partial, status: "cancelled", sid, events };
        return { ...memberFailure(bot, e), status: "error", sid, events }; // names the Bot and what it is missing
      }
    }

    const targetRole = role;
    let sid = meta.sessions[role];
    if (!sid) { sid = this.crane.newSessionId(); meta.sessions[role] = sid; this.save(meta); }
    const log = this.crane.session(targetRole, sid);
    const from = log.lastId;
    const unsub = log.subscribe((e: any) => this.emit(meta.id, { type: "member", role, sessionId: sid!, event: e }), from);
    let text = "", status: RoomEntry["status"] = "done";
    try {
      text = await this.crane.runCollaboratorTurn(targetRole, sid, prompt, { signal, roomId: meta.id });
      const done = [...log.since(0)].reverse().find((e: any) => e.type === "done") as any;
      if (done?.status && done.status !== "done") status = done.status;
    } catch (e: any) {
      if (signal?.aborted) { status = "cancelled"; text = log.partialText || ""; }
      else { text = redactLogText(String(e?.message ?? e)); status = "error"; }
    } finally { unsub(); }
    return { text: status === "error" ? (redactLogText(text) || "此成员无法回复，请检查账号或运行配置。") : text, status, sid, events: [...log.since(from)] };
  }

  /** The discussion running (or last run) in this room, if any. */
  discussion(id: string): Discussion | undefined { return this.talks.get(id)?.d ?? this.get(id).discussion; }

  /** Start a discussion: members take turns on the topic; tokens stream like any room reply. */
  discuss(id: string, opts: { members?: unknown; topic?: unknown; maxTurns?: unknown; stop?: unknown; tokenCap?: unknown; costCap?: unknown }): Discussion {
    const meta = this.get(id);
    if (this.running.has(id)) throw Object.assign(new Error("this room is still answering"), { status: 409 });
    const bad = (m: string) => Object.assign(new Error(m), { status: 400 });
    const members = [...new Set(Array.isArray(opts.members) ? opts.members.filter((m): m is string => typeof m === "string") : meta.members)].filter((m) => meta.members.includes(m));
    if (members.length < 2) throw bad("a discussion needs at least two members of this group");
    const topic = typeof opts.topic === "string" ? opts.topic.trim() : "";
    if (!topic) throw bad("topic required");
    if (topic.length > 2000) throw bad("topic must be at most 2000 characters");
    const maxTurns = opts.maxTurns === undefined ? 8 : Number(opts.maxTurns);
    if (!Number.isInteger(maxTurns) || maxTurns < 2 || maxTurns > DISCUSSION_MAX_TURNS) throw bad(`maxTurns must be 2–${DISCUSSION_MAX_TURNS}`);
    const stop = opts.stop === undefined ? "turns" : opts.stop;
    if (stop !== "turns" && stop !== "agree" && stop !== "concluded") throw bad("stop must be turns, agree or concluded");
    const cap = (v: unknown, min: number, what: string) => {
      if (v === undefined || v === null || v === "" || v === 0) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min) throw bad(`${what} must be at least ${min}`);
      return n;
    };
    const tokenCap = cap(opts.tokenCap, 1000, "tokenCap"), costCap = cap(opts.costCap, 0.0001, "costCap");
    const d: Discussion = {
      id: `d${Date.now().toString(36)}`, topic, members, maxTurns, stop, tokenCap, costCap,
      state: "running", turn: 0, tokens: 0, cost: 0, started: Date.now(),
    };
    const queue = [...members];
    this.running.set(id, queue);
    this.talks.set(id, { d });
    meta.discussion = d; this.save(meta);
    this.append(id, { from: "user", text: topic, to: members, kind: "topic", discussion: d.id, maxTurns: d.maxTurns }); // the opening rule says the cap
    this.emit(id, { type: "discussion", discussion: { ...d } });
    this.emit(id, { type: "round", running: true, queue: [...queue] });
    void this.runDiscussion(id, d, queue);
    return { ...d };
  }

  /** Pause after the current speaker, resume, or stop now (the speaker is cancelled). */
  control(id: string, action: "pause" | "resume" | "stop"): boolean {
    const t = this.talks.get(id);
    if (!t) return false;
    if (action === "pause") { if (t.d.state !== "running") return false; t.d.state = "paused"; }
    else if (action === "resume") { if (t.d.state !== "paused") return false; t.d.state = "running"; const r = t.resume; t.resume = undefined; r?.(); }
    else {
      t.stop = true;
      this.stopping.add(id);
      const r = t.resume; t.resume = undefined; r?.();
      this.roundSignals.get(id)?.abort();
      const sid = t.d.speaker ? this.get(id).sessions[t.d.speaker] : undefined;
      if (sid && t.d.speaker) this.crane.cancel(t.d.speaker, sid);
      else if (t.d.speaker && this.crane.hermesBots?.isRunning(t.d.speaker)) {
        void this.crane.hermesBots.action(t.d.speaker, { action: "stop" }).catch(() => {});
      }
      this.emit(id, { type: "round", running: true, stopping: true, queue: t.d.speaker ? [t.d.speaker] : [] });
    }
    this.emit(id, { type: "discussion", discussion: { ...t.d } });
    return true;
  }

  private discussionPrompt(meta: RoomMeta, d: Discussion, role: string): string {
    const name = (x: string) => this.roleName(x);
    const others = d.members.filter((m) => m !== role).map(name).join("、");
    const rule = d.stop === "agree" ? "如果你同意目前形成的结论，在末尾写【同意】；不同意就说清楚分歧。"
      : d.stop === "concluded" ? "讨论已经可以收尾时，写出结论，并以【结论】开头。" : "";
    const head = `[讨论「${d.topic.slice(0, 200)}」· 第 ${d.turn}/${d.maxTurns} 轮 · 和你讨论的是：${others}。轮到你发言：回应上一位的观点，补充新的论据或提出反驳；不要重复已经说过的话，200 字以内。${rule}没有新内容就只回复 (pass)。]`;
    return head + "\n\n" + this.promptFor(meta, role).replace(/^\[[^\]]*\]\n\n/, "");
  }

  private async runDiscussion(id: string, d: Discussion, queue: string[]) {
    const t = this.talks.get(id)!;
    const mine = () => this.running.get(id) === queue;
    const controller = new AbortController();
    this.roundSignals.set(id, controller);
    const said: Spoken[] = [];
    let i = 0, passes = 0, last = "user", by = "";
    let reason: StopReason | null = null;
    const publish = () => { const m = this.get(id); m.discussion = { ...d }; this.save(m); this.emit(id, { type: "discussion", discussion: { ...d } }); };
    try {
      while (!reason) {
        if (d.state === "paused" && !t.stop) { publish(); await new Promise<void>((r) => { t.resume = r; }); }
        if (t.stop || !mine()) { reason = "user"; break; }
        if (d.turn >= d.maxTurns) { reason = "turns"; break; }
        const speaker = t.next && d.members.includes(t.next) ? t.next : d.members[i++ % d.members.length];
        t.next = undefined;
        d.turn++; d.speaker = speaker;
        if (t.heard) { t.heard = false; last = "user"; } // the user just interjected: the next speaker answers them
        const to = last === "user" ? (d.turn === 1 ? d.members.filter((m) => m !== speaker) : ["user"]) : last === speaker ? ["user"] : [last];
        queue.splice(0, queue.length, speaker, ...d.members.filter((m) => m !== speaker));
        this.emit(id, { type: "round", running: true, stopping: this.stopping.has(id), queue: [...queue], round: d.turn });
        this.emit(id, { type: "speaking", role: speaker, to });
        publish();
        const meta = this.get(id);
        const r = await this.speak(meta, speaker, this.discussionPrompt(meta, d, speaker), controller.signal);
        d.speaker = undefined;
        const spend = turnSpend(r.events, (e) => e.usage ? this.crane.ledger.cost({ accountId: e.accountId, model: e.model ?? "", usage: e.usage } as any) : null);
        d.tokens += spend.tokens; d.cost = Math.round((d.cost + spend.cost) * 1e6) / 1e6;
        if (t.stop || r.status === "cancelled" || controller.signal.aborted) {
          if (r.text.trim() && !isPass(r.text)) this.append(id, { from: speaker, text: r.text, status: "cancelled", sessionId: r.sid, to, discussion: d.id });
          reason = "user";
          break;
        }
        if (r.status !== "done") { this.append(id, { from: speaker, text: r.text, status: r.status, sessionId: r.sid, to, discussion: d.id, ...(r.issue ? { issue: r.issue } : {}) }); reason = "error"; break; }
        if (isPass(r.text)) {
          this.emit(id, { type: "pass", role: speaker });
          if (++passes >= d.members.length) { reason = "quiet"; break; }
        } else {
          passes = 0;
          const named = this.mentions(meta, r.text).filter((m) => m !== speaker && d.members.includes(m));
          this.append(id, { from: speaker, text: r.text, status: "done", sessionId: r.sid, to: named.length ? named : to, discussion: d.id });
          said.push({ from: speaker, text: r.text }); last = speaker;
          if (named.length && !t.next) t.next = named[0]; // a direct question gets its answer next
          const loop = loopCheck(said);
          if (loop) { reason = loop; by = speaker; break; }
          if (d.stop === "agree" && allAgree(d.members, said)) { reason = "agree"; break; }
          if (parseFinalDeliverable(r.text)) { reason = "concluded"; by = speaker; break; }
          if (d.stop === "concluded" && saysConclusion(r.text)) { reason = "concluded"; by = speaker; break; }
        }
        if (d.tokenCap && d.tokens >= d.tokenCap) { reason = "tokens"; break; }
        if (d.costCap && d.cost >= d.costCap) { reason = "cost"; break; }
      }
    } catch (e: any) {
      reason = "error";
      this.append(id, { from: "system", text: String(e?.message ?? e).slice(0, 300), kind: "stop", reason: "error", discussion: d.id });
    } finally {
      if (this.roundSignals.get(id) === controller) this.roundSignals.delete(id);
      d.state = "done"; d.speaker = undefined; d.reason = reason ?? "error"; d.ended = Date.now();
      if (reason && reason !== "error") this.append(id, { from: "system", kind: "stop", reason, discussion: d.id, text: stopLine(reason, { maxTurns: d.maxTurns, tokenCap: d.tokenCap, costCap: d.costCap, by: by ? this.roleName(by) : undefined }) });
      else if (reason === "error" && !this.log(id).some((e) => e.discussion === d.id && e.kind === "stop")) this.append(id, { from: "system", kind: "stop", reason: "error", discussion: d.id, text: stopLine("error") });
      if (this.talks.get(id) === t) this.talks.delete(id);
      publish();
      if (mine()) {
        this.stopping.delete(id);
        this.running.delete(id);
      }
      if (!this.running.has(id)) this.emit(id, { type: "round", running: false, stopping: false, queue: [] });
    }
  }

  /** Stop the round: cancel the member answering now and skip the rest. */
  cancel(id: string): boolean {
    if (this.talks.has(id)) return this.control(id, "stop");
    const q = this.running.get(id);
    if (!q) return false;
    const meta = this.get(id);
    const now = q[0];
    this.stopping.add(id);
    q.splice(1);
    this.emit(id, { type: "round", running: true, stopping: true, queue: [...q] });
    this.roundSignals.get(id)?.abort();
    if (now && meta.sessions[now]) this.crane.cancel(now, meta.sessions[now]);
    if (now && this.crane.hermesBots?.isRunning(now)) {
      void this.crane.hermesBots.action(now, { action: "stop" }).catch(() => {});
    }
    return true;
  }
}

/** Per-thread flags the sidebar needs: pinned to the top, settled (栖) out of the way. */
export class ThreadFlags {
  private path: string;
  private data: Record<string, { pinned?: boolean; settled?: boolean; section?: string }>;
  private corrupt?: CorruptStore;
  constructor(home: string) {
    this.path = join(home, "threads.json");
    // BC-10: an unreadable file is backed up and never saved over in this process (missing → empty, as before).
    const loaded = loadJsonStore(this.path, isPlainObject);
    if (loaded.state === "corrupt") this.corrupt = loaded.corrupt;
    this.data = loaded.state === "ok" ? loaded.value as Record<string, { pinned?: boolean; settled?: boolean; section?: string }> : {};
  }
  get(key: string) { return this.data[key] ?? {}; }
  set(key: string, patch: { pinned?: boolean; settled?: boolean; section?: unknown }) {
    const cur = { ...this.get(key) };
    if (typeof patch.pinned === "boolean") cur.pinned = patch.pinned;
    if (typeof patch.settled === "boolean") cur.settled = patch.settled;
    // a sidebar section (分组) of the user's own naming; "" takes the thread out
    if (typeof patch.section === "string") { const s = patch.section.replace(/\s+/g, " ").trim().slice(0, 24); if (s) cur.section = s; else delete cur.section; }
    assertStoreWritable(this.corrupt);
    this.data[key] = cur;
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeJsonAtomic(this.path, this.data); // temp + rename: a reader in another process never sees half a file (RB1 S-2)
    return cur;
  }
}

/** Marks (盖章): one small monochrome seal per message, chosen from a fixed set. Stored per thread in marks.json.
 *  A message is named by its position among the thread's messages plus a short hash of its words, so a mark never
 *  lands on a different message after the thread changes. */
export const MARKS = ["阅", "好", "存", "疑"] as const;
export class ThreadMarks {
  private path: string;
  private data: Record<string, Record<string, string>>;
  private corrupt?: CorruptStore;
  constructor(home: string) {
    this.path = join(home, "marks.json");
    // BC-10: an unreadable file is backed up and never saved over in this process (missing → empty, as before).
    const loaded = loadJsonStore(this.path, isPlainObject);
    if (loaded.state === "corrupt") this.corrupt = loaded.corrupt;
    this.data = loaded.state === "ok" ? loaded.value as Record<string, Record<string, string>> : {};
  }
  get(key: string): Record<string, string> { return { ...(this.data[key] ?? {}) }; }
  /** Set or clear (mark null) one message's seal. Returns the thread's marks, or null for a bad id / mark. */
  set(key: string, id: string, mark: string | null): Record<string, string> | null {
    if (typeof id !== "string" || !/^\d{1,5}:[0-9a-z]{1,10}$/.test(id)) return null;
    if (mark !== null && !(MARKS as readonly string[]).includes(mark)) return null;
    assertStoreWritable(this.corrupt);
    const cur = { ...(this.data[key] ?? {}) };
    if (mark === null) delete cur[id]; else cur[id] = mark;
    const ids = Object.keys(cur);
    if (ids.length > 500) for (const x of ids.slice(0, ids.length - 500)) delete cur[x];
    if (ids.length) this.data[key] = cur; else delete this.data[key];
    if (!Object.keys(cur).length) delete this.data[key];
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeJsonAtomic(this.path, this.data); // temp + rename: a reader in another process never sees half a file (RB1 S-2)
    return cur;
  }
}
