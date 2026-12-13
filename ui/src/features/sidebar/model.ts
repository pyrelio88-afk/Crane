/*
 * The unified sidebar's list builder (R2a, ADR-0007). One pure function turns the three stores that stay separate
 * on disk — Code sessions, Bot conversations, rooms — plus the project list into what the column shows, top down:
 *   Bot   the user's Bots, one row each (its own conversation), pinned first then in roster order (user, 2026-11-30 14:15);
 *   项目  projects (activity order), each holding its Code sessions, Bot conversations and sessions with members
 *         (rooms, iter-1203 群聊并入项目 — there is no 群聊 section any more) mixed by time;
 *   会话  every other conversation filed under no (existing) project.
 * No item is ever listed twice (user, 2026-12-03): a Bot's own conversation is its row under Bot, even when it
 * carries a projectId from older builds; projects hold Code sessions and derived Bot conversations only.
 * Nothing here is persisted and no record is merged: an entry only points back at its source by kind + id.
 * Input shapes are structural so this module never imports modes/* (depcruise `ui-sidebar-no-modes`).
 */
import { sessionAttention, type Attention } from "../../lib/attention.ts";
import { botApprovalSessionId } from "../../lib/bot-approval.ts";
import type { AvatarStyle } from "../../lib/bot-appearance.ts";
import { FILTER_ATTENTION, filterNarrows, type SessionFilter } from "./filter.ts";
import { plainPreview } from "./preview.ts";

/** Fields of a Code session summary the sidebar reads (modes/agent ThreadSummaryItem fits this shape). */
export interface CodeThreadInput {
  key: string;
  roleId: string;
  sessionId: string;
  title: string;
  updated: number;
  running: boolean;
  failed?: boolean;
  corrupt?: boolean;
  pendingApprovals?: number;
  pinned?: boolean;
  snoozedUntil?: number;
  projectId?: string;
  /** Where the session runs; only `mode` is read (the 环境 filter). */
  worktree?: { mode?: string };
}
export interface ProjectInput { id: string; name: string; color?: string; monogram?: string }
/** A Code role; an external runtime (`{ kind: "external", agent: "codex" }`) names the agent whose official icon leads the row. */
export interface RoleInput { id: string; runtime?: unknown }
/** A Bot face: what CraneBotAvatar needs (frozen asset; the sidebar only passes these through). */
export interface BotFace extends AvatarStyle {
  id: string;
  name: string;
  avatar?: string;
  avatarShape?: string;
  avatarColor?: string;
}
interface BotSessionInput { id: string; botId: string; title: string; updatedAt: number; lastActivityAt?: number; projectId?: string; pinned?: boolean }
export interface BotInput extends BotFace {
  kind: string;
  roleId?: string;
  presetId?: string;
  pinned?: boolean;
  archivedAt?: number;
  projectId?: string;
  lastActivityAt?: number;
  /** The last message (Markdown); the Bot row shows it as a one-line plain preview. */
  lastActivity?: string;
  updatedAt?: number;
  derivedSessions?: BotSessionInput[];
}
export interface RoomInput { id: string; title: string; members: string[]; created: number; updated?: number; running?: boolean; pinned?: boolean; projectId?: string }

export type EntryKind = "code" | "bot" | "bot-session" | "room";
/** Who the row is with: a Code agent (official brand icon), one Bot (plush avatar) or a room (avatar cluster). */
export type EntryLead =
  | { type: "agent"; brand: string }
  | { type: "bot"; face: BotFace; presetId?: string }
  | { type: "room"; faces: BotFace[] };
export interface SidebarEntry {
  /** Stable across kinds: `code:<roleId/sessionId>`, `bot:<botId>`, `bot-session:<botId>::<sessionId>`, `room:<roomId>`. */
  key: string;
  kind: EntryKind;
  id: string;
  botId?: string;
  roleId?: string;
  sessionId?: string;
  title: string;
  updated: number;
  pinned: boolean;
  projectId?: string;
  attention: Attention;
  /** A reply is being generated (a Code session cannot be deleted then, whatever its attention says). */
  running?: boolean;
  /** A Bot's own row only: activity since the Bot was last opened (the 「未读」 filter). */
  unread?: boolean;
  /** A Bot's own row only: its last message as plain text (Markdown stripped), shown as one truncated line. */
  preview?: string;
  lead: EntryLead;
}
export interface ProjectGroup { project: ProjectInput; entries: SidebarEntry[]; updated: number }
interface SidebarModel { bots: SidebarEntry[]; projects: ProjectGroup[]; recents: SidebarEntry[] }

interface SidebarInput {
  threads: readonly CodeThreadInput[];
  projects: readonly ProjectInput[];
  bots: readonly BotInput[];
  rooms: readonly RoomInput[];
  /** Bot ids with a reply in flight; derived sessions as `<botId>::<sessionId>`. */
  running?: readonly string[];
  approvals?: readonly { botId?: string; sessionId: string }[];
  roles?: readonly RoleInput[];
  /** Ids hidden while their delete can still be undone. */
  hidden?: readonly string[];
  /** Bots with activity since they were last opened (main conversation shows 需要你, as the old roster dot did). */
  unread?: readonly string[];
  /** The restored conversation filter: status applies to every row, 环境 only Code sessions have, 按时间 drops grouping. */
  filter?: SessionFilter;
  search?: string;
  now: number;
}

/** Case- and width-insensitive (NFKC: full-width Ａ/１ match a/1) text used by every list search. */
export function normalizeSearch(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Every space-separated word of the query appears in one of the texts (so 「登录 修复」 finds 「修复登录页」). */
function matchesWords(words: readonly string[], texts: ReadonlyArray<string | undefined>): boolean {
  const hay = texts.filter((text): text is string => Boolean(text)).map(normalizeSearch);
  return words.every((word) => hay.some((text) => text.includes(word)));
}

/** Pinned first, then most recent first; ties keep a stable order by key. */
function byPinThenRecent(a: SidebarEntry, b: SidebarEntry): number {
  return Number(b.pinned) - Number(a.pinned) || b.updated - a.updated || a.key.localeCompare(b.key);
}

function brandOf(role: RoleInput): string {
  const agent = (role.runtime as { agent?: unknown } | null | undefined)?.agent;
  return typeof role.runtime === "object" && typeof agent === "string" ? agent : role.id;
}

function codeEntry(thread: CodeThreadInput, brands: ReadonlyMap<string, string>): SidebarEntry {
  return {
    key: `code:${thread.key}`, kind: "code", id: thread.key, roleId: thread.roleId, sessionId: thread.sessionId, title: thread.title || "新线程",
    updated: thread.updated, pinned: Boolean(thread.pinned), projectId: thread.projectId, running: thread.running,
    attention: sessionAttention(thread), lead: { type: "agent", brand: brands.get(thread.roleId) ?? thread.roleId },
  };
}

function botEntries(bot: BotInput, running: ReadonlySet<string>, unread: ReadonlySet<string>, pending?: ReadonlySet<string>): SidebarEntry[] {
  // Waiting for input changes attention, not the underlying run or unread marker.
  function attention(sessionId?: string): Attention {
    if (pending?.has(botApprovalSessionId(bot.id, sessionId))) return "needsYou";
    if (running.has(sessionId ? `${bot.id}::${sessionId}` : bot.id)) return "running";
    return !sessionId && unread.has(bot.id) ? "needsYou" : "idle";
  }
  const lead: EntryLead = { type: "bot", face: bot, presetId: bot.kind === "platform" ? bot.presetId : undefined };
  const main: SidebarEntry = {
    key: `bot:${bot.id}`, kind: "bot", id: bot.id, botId: bot.id, title: bot.name, updated: bot.lastActivityAt ?? bot.updatedAt ?? 0,
    pinned: Boolean(bot.pinned), projectId: bot.projectId, lead, preview: plainPreview(bot.lastActivity) || undefined,
    attention: attention(), running: running.has(bot.id),
    unread: unread.has(bot.id) || undefined,
  };
  return [main, ...(bot.derivedSessions ?? []).map((session): SidebarEntry => ({
    key: `bot-session:${bot.id}::${session.id}`, kind: "bot-session", id: session.id, botId: bot.id, title: session.title,
    updated: session.lastActivityAt ?? session.updatedAt, pinned: Boolean(session.pinned), projectId: session.projectId,
    attention: attention(session.id), lead,
  }))];
}

function roomEntry(room: RoomInput, faces: (id: string) => BotFace): SidebarEntry {
  return {
    key: `room:${room.id}`, kind: "room", id: room.id, title: room.title, updated: room.updated ?? room.created,
    pinned: Boolean(room.pinned), projectId: room.projectId, attention: room.running ? "running" : "idle", running: Boolean(room.running), lead: { type: "room", faces: room.members.map(faces) },
  };
}

/**
 * Whether an entry passes the status and 环境 filters. 状态 applies to every row (the list does not tell Code from Bot);
 * 环境 only narrows what has an environment — Code sessions — so a Bot conversation or room is never hidden by it
 * (the old Code-only filter never touched the Bot list; a saved env must not empty the Bot section after upgrading).
 */
function passesFilter(entry: SidebarEntry, filter: SessionFilter | undefined, envOf: (entry: SidebarEntry) => string | undefined): boolean {
  if (!filter) return true;
  // 未读 is the Bot's own unread mark (the dot the Bot row shows); every other status reads the attention state.
  if (filter.status === "unread" ? !entry.unread : filter.status !== "all" && !FILTER_ATTENTION[filter.status].includes(entry.attention)) return false;
  return filter.env === "all" || entry.kind !== "code" || envOf(entry) === filter.env;
}

/** Builds the sections. Pure: same input, same output; nothing is read from storage or the clock. */
export function buildSidebar(input: SidebarInput): SidebarModel {
  const hidden = new Set(input.hidden ?? []);
  const running = new Set(input.running ?? []);
  const unread = new Set(input.unread ?? []);
  const pending = new Map<string, Set<string>>();
  for (const { botId, sessionId } of input.approvals ?? []) {
    if (!botId || !sessionId) continue;
    const sessions = pending.get(botId) ?? new Set<string>();
    sessions.add(sessionId);
    pending.set(botId, sessions);
  }
  const filter = input.filter;
  const envs = new Map(input.threads.map((thread) => [`code:${thread.key}`, thread.worktree?.mode === "worktree" ? "worktree" : "local"]));
  const filtered = (entry: SidebarEntry) => passesFilter(entry, filter, (item) => envs.get(item.key));
  const words = normalizeSearch(input.search ?? "").split(" ").filter(Boolean);
  const narrowing = words.length > 0 || Boolean(filter && filterNarrows(filter));
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  const brands = new Map((input.roles ?? []).map((role) => [role.id, brandOf(role)]));
  const projectName = (entry: SidebarEntry) => entry.projectId ? projectById.get(entry.projectId)?.name : undefined;

  const visibleBots = input.bots.filter((bot) => bot.kind !== "persona" && !bot.archivedAt && !hidden.has(bot.id));
  const all = [
    ...input.threads.filter((thread) => !(thread.snoozedUntil && thread.snoozedUntil > input.now) && !hidden.has(thread.key))
      .map((thread) => codeEntry(thread, brands)),
    ...visibleBots.flatMap((bot) => botEntries(bot, running, unread, pending.get(bot.id))),
  ].filter((entry) => matchesWords(words, [entry.title, projectName(entry)]) && filtered(entry));
  // Bot rows keep the roster's order: pinned first, otherwise as the user arranged them (no reshuffling by activity).
  const bots = all.filter((entry) => entry.kind === "bot")
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const conversations = all.filter((entry) => entry.kind !== "bot");

  // Sessions with members (rooms) are conversations like any other: filed under their project, else under 会话.
  const faceOf = (id: string): BotFace => input.bots.find((bot) => bot.id === id || bot.roleId === id) ?? { id, name: id };
  const sessions = input.rooms.filter((room) => !hidden.has(room.id)).map((room) => roomEntry(room, faceOf))
    .filter((entry) => matchesWords(words, [entry.title, projectName(entry), ...entry.lead.type === "room" ? entry.lead.faces.map((face) => face.name) : []]) && filtered(entry));
  conversations.push(...sessions);

  // A projectId that names no existing project (deleted, or not loaded yet) falls back to 「最近」, never disappears.
  // 按时间 (filter.group "recent"): no project grouping, every conversation in one list by time (Bots keep their section).
  if (filter?.group === "recent") return { bots, projects: [], recents: [...conversations].sort(byPinThenRecent) };
  const filed = new Map<string, SidebarEntry[]>();
  const recents: SidebarEntry[] = [];
  for (const entry of conversations) {
    if (entry.projectId && projectById.has(entry.projectId)) filed.set(entry.projectId, [...filed.get(entry.projectId) ?? [], entry]);
    else recents.push(entry);
  }
  const projects = input.projects.flatMap((project, order) => {
    const entries = (filed.get(project.id) ?? []).sort(byPinThenRecent);
    // While searching or filtering, a project shows when it holds a match (or, searching, its name matches); otherwise every project shows.
    if (narrowing && !entries.length && !(words.length && matchesWords(words, [project.name]))) return [];
    return [{ project, entries, updated: Math.max(0, ...entries.map((entry) => entry.updated)), order }];
  }).sort((a, b) => b.updated - a.updated || a.order - b.order).map(({ order: _order, ...group }) => group);

  return { bots, projects, recents: recents.sort(byPinThenRecent) };
}
