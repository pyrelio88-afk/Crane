/** Durable recovery index. The original receipt stays intact; an archive never grants another bulk restore. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Crane } from "./engine.ts";
import type { BotSessionRecord } from "./bots.ts";
import type { ProjectConfig } from "./projects.ts";
import type { ThreadWorktreeBinding } from "./worktrees.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { checkRoomTranscript, readRoomMeta, ROOM_ID, type ArchivedRoom } from "./room-files.ts";
import { redactText } from "./security/redact.ts";
import { sessionArchiveState, witnessed, type SessionWitness } from "./session-archive.ts";

export type CodeItem = {
  role: string; id: string; title: string; bindingCreatedAt?: number; bindingSha256?: string; witness?: SessionWitness;
};
export type Manifest = {
  version: 1 | 2; generation?: string; at: number; project: ProjectConfig;
  rooms: Array<{ id: string; title: string; transcriptSha256?: string | null }>; code: CodeItem[]; bot: BotSessionRecord[];
};
type Item = {
  kind: "room" | "code" | "bot"; title: string; context?: string; localReview?: string;
  history?: "missing" | "changed" | "unverified";
  state: "pending" | "unverified" | "active" | "detached" | "unavailable" | "separate" | "bound";
  canRestoreDetached?: true; canRestoreRoom?: true; canRestoreBound?: true;
};
type Row = {
  projectId: string; name: string; deletedAt: number; revision: string;
  state: "deleted" | "legacy" | "partial" | "conflict"; items: Item[]; targetName?: string;
  currentOnlyRooms?: number[];
};
const hash = (payload: unknown) => createHash("sha256").update(JSON.stringify(payload)).digest("hex");
export const bindingProof = (binding: ThreadWorktreeBinding) => hash(binding);
// Offline lookup hint: first half selects the receipt, second half binds one omitted item. Not a permission.
export const archiveHint = (file: string, digest: string, index: number) =>
  hash(["archive", file]).slice(0, 32) + hash([file, digest, index]).slice(0, 32);
const archiveDir = (home: string) => join(home, "state", "project-restore-missing");
const indexFile = (home: string, file: string) => join(home, "state", "project-restore-index", file);
export const botTrash = (home: string, rec: { botId: string; id: string }, generation?: string) =>
  join(home, "bots-trash", "sessions", `${rec.botId.replace(/[^\w.-]/g, "_")}--${rec.id.replace(/[^\w-]/g, "_")}${generation ? `--${generation}` : ""}.json`);

export function readReceipt(path: string): Manifest {
  const invalid = () => Object.assign(new Error("无法核对项目回收记录。"), { status: 409 });
  let m: Manifest;
  try { m = JSON.parse(readFileSync(path, "utf8")); } catch { throw invalid(); }
  const validItem = (item: { id: string; title: string }) =>
    typeof item?.id === "string" && Boolean(item.id) && typeof item.title === "string";
  if (typeof m?.project?.id !== "string" || !m.project.id || typeof m.project.name !== "string" || !Number.isSafeInteger(m.at)
    || (m.version !== 1 && m.version !== 2) || (m.version === 1 ? m.generation !== undefined : !/^\d+-[a-f0-9-]{36}$/.test(m.generation ?? ""))
    || !Array.isArray(m.rooms) || !m.rooms.every(r => validItem(r) && ROOM_ID.test(r.id))
    || !Array.isArray(m.code) || !m.code.every(c => validItem(c) && /^[\w-]+$/.test(c.id) && typeof c.role === "string")
    || !Array.isArray(m.bot) || !m.bot.every(b => validItem(b) && typeof b.botId === "string")) throw invalid();
  return m;
}

function roomState(crane: Crane, m: Manifest, { id, title, transcriptSha256 }: Manifest["rooms"][number], legacyLogs: Map<string, string>, partial: boolean): Item["state"] {
  if (existsSync(join(crane.rooms.dir, id + ".json"))) return "active";
  if (!m.generation) return "unverified";
  try {
    const trash = join(crane.home, "rooms-trash");
    const path = join(trash, id + ".json");
    if (partial && (!lstatSync(path).isFile() || lstatSync(join(crane.rooms.dir, id + ".json"), { throwIfNoEntry: false }))) return "unavailable";
    const meta = readRoomMeta<ArchivedRoom>(path, id);
    if (partial && (transcriptSha256 === undefined || meta.title !== title || meta.projectId !== undefined)) return "unverified";
    if (meta.projectId || meta.unfiledFrom?.generation !== m.generation || meta.unfiledFrom.projectId !== m.project.id) return "unverified";
    if (meta.unfiledFrom.transcriptSha256 !== transcriptSha256) return "unavailable";
    const digest = checkRoomTranscript(crane.rooms.dir, trash, id, transcriptSha256);
    if (transcriptSha256 === undefined && digest) legacyLogs.set(id, digest);
    return "pending";
  } catch { return "unavailable"; }
}

function codeState(crane: Crane, m: Manifest, item: CodeItem, members: Set<string>): Pick<Item, "state" | "history"> {
  const memory = crane.agents.get(item.role)?.memory;
  const key = `${item.role}/${item.id}`;
  if (!memory) return { state: "unavailable" };
  if (existsSync(memory.sessionPath(item.id))) return { state: "active" };
  if (!m.generation) return { state: "unverified" };
  if (!Number.isSafeInteger(item.bindingCreatedAt) || members.has(key) || crane.hasSession(item.role, item.id)
    || crane.isRunning(item.role, item.id) || [...crane.approvals.values()].some(a => a.roleId === item.role && a.sessionId === item.id))
    return { state: "unavailable" };
  const binding = crane.worktrees.getBinding(key);
  if (binding && ((binding.projectScope !== undefined && binding.projectScope !== "project-v1")
    || binding.projectId !== m.project.id || binding.createdAt !== item.bindingCreatedAt)) return { state: "unverified" };
  const history = sessionArchiveState(memory, item.id, m.generation, item.witness);
  if (history === "unverified") return { state: "unverified", history };
  if (history === "unavailable") return { state: "unavailable" };
  if (history !== "intact") return { state: "unavailable", history };
  return { state: binding ? "pending" : "detached" };
}

// This is not another bulk restore. Require the very project created by that restore
// and the complete original explicit binding. Never infer scope, promote or replace a binding.
function originalDestination(crane: Crane, m: Manifest, item: CodeItem) {
  const key = `${item.role}/${item.id}`;
  const binding = crane.worktrees.getBinding(key);
  return !!m.generation && !!item.bindingSha256 && witnessed(item.witness)
    && crane.projects.isRestoredFrom(m.project.id, m.generation) && !existsSync(crane.projects.trashPath(m.project.id))
    && binding?.threadKey === key && binding.projectScope === "project-v1" && binding.projectId === m.project.id
    && binding.createdAt === item.bindingCreatedAt && bindingProof(binding) === item.bindingSha256;
}

// Match the Web display, including collapsed whitespace and full-width text. The immutable
// receipt and omitted indices, not a display label or a row position, identify each session.
function distinguishCode(items: Item[], m: Manifest, omitted?: number[]) {
  const groups = new Map<string, number[]>();
  items.forEach((item, i) => {
    if (item.kind !== "code") return;
    const title = (item.title.trim() || "未命名会话").normalize("NFKC").replace(/\s+/g, " ").trim();
    const group = groups.get(title) ?? [];
    group.push(i);
    groups.set(title, group);
  });
  for (const indices of groups.values()) {
    if (indices.length < 2 || !indices.some(i => items[i].state === "pending" || items[i].state === "detached" || items[i].canRestoreBound)) continue;
    const records = indices.map(i => m.code[(omitted?.[i] ?? i) - m.rooms.length]);
    const use = (labels: string[]) => {
      if (labels.some(label => !label || redactText(label) !== label) || new Set(labels).size !== labels.length) return false;
      indices.forEach((i, n) => { items[i].context = labels[n]; });
      return true;
    };
    const roles = records.map(c => /^[a-zA-Z][\w-]{0,23}$/.test(c.role) ? c.role : "");
    if (use(roles)) continue;
    const times = records.map(c => {
      const iso = Number.isSafeInteger(c.bindingCreatedAt) && new Date(c.bindingCreatedAt!).toJSON();
      return iso ? "绑定于 " + iso.slice(0, 16).replace("T", " ") + " UTC" : "";
    });
    if (use(times)) continue;
    const mix = roles.every(Boolean) && new Set(roles).size > 1;
    const withRole = (labels: string[]) => labels.map((l, i) => l && mix ? roles[i] + " · " + l : l);
    if (mix && use(withRole(times))) continue;
    // Show only short suffixes of generated IDs. If still ambiguous, leave context absent
    // so Web can withhold individual actions without changing the Core restore contract.
    if (records.every(c => /^\d+-[a-f0-9]{8}$/.test(c.id))) {
      for (let n = 4; n <= 8; n++) if (use(withRole(records.map(c => "…" + c.id.slice(-n))))) break;
    }
  }
}

// Only namesakes across different Bots need an origin cue. Compare the whole receipt,
// not just today's omissions: a lone remaining session must keep the same Bot marker.
// Never pass through custom IDs, session keys, accounts, paths or transcript metadata.
function distinguishBots(crane: Crane, m: Manifest, all: Item[], items: Item[], omitted?: number[]) {
  if (m.bot.length < 2) return;
  const offset = m.rooms.length + m.code.length;
  const origins = new Map<string, Set<string>>();
  const titles = m.bot.map(({ botId }, n) => {
    const key = (all[offset + n].title.trim() || "未命名会话").normalize("NFKC").replace(/\s+/g, " ").trim();
    const group = origins.get(key) ?? new Set<string>();
    group.add(botId);
    origins.set(key, group);
    return key;
  });
  const labels = new Map<string, string>();
  items.forEach((item, i) => {
    if (item.kind !== "bot") return;
    const n = (omitted?.[i] ?? i) - offset;
    if (origins.get(titles[n])!.size < 2) return;
    const { botId } = m.bot[n];
    if (!labels.has(botId)) {
      const suffix = /^bot-([a-f0-9]{6})$/.exec(botId)?.[1];
      const marker = suffix && redactText(botId) === botId ? "尾号 " + suffix : "编号 " + hash(["bot", botId]).slice(0, 10);
      const bot = crane.bots.get(botId);
      const raw = bot && bot.createdAt <= m.at && typeof bot.name === "string" ? bot.name : "";
      const name = raw.normalize("NFKC").replace(/ +/g, " ").trim();
      const safe = name !== botId && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,23}$/u.test(name)
        && redactText(raw) === raw && redactText(name) === name;
      labels.set(botId, safe ? name + "（" + marker + "）" : marker);
    }
    item.context = labels.get(botId);
  });
}

// Only indexed, witnessed omissions can be individually restored. Disambiguate visible
// names using a short generated suffix; if that isn't enough, withhold the action.
function offerRooms(items: Item[], m: Manifest, omitted: number[]) {
  const names = new Map<string, number[]>();
  items.forEach((item, n) => {
    if (item.kind !== "room") return;
    const name = (item.title.trim() || "未命名会话").normalize("NFKC").replace(/\s+/g, " ").trim();
    const group = names.get(name) ?? [];
    group.push(n);
    names.set(name, group);
  });
  for (const indices of names.values()) {
    if (!indices.some(i => items[i].state === "separate")) continue;
    if (indices.length > 1) {
      const labels = indices.map(i => /^r\d+-([a-f0-9]{6})$/.exec(m.rooms[omitted[i]].id)?.[1]);
      if (labels.includes(undefined) || new Set(labels).size !== labels.length) continue;
      indices.forEach((i, n) => { items[i].context = "…" + labels[n]; });
    }
    for (const i of indices) if (items[i].state === "separate") items[i].canRestoreRoom = true;
  }
}

function snapshot(crane: Crane, m: Manifest, archive?: { file: string; omitted?: number[] }, legacyLogs = new Map<string, string>()): Row {
  const projectId = m.project.id;
  const live = crane.projects.get(projectId);
  // No V1 receipt identifies a deletion generation. A matching Bot record (or
  // an empty project) cannot tell us which deletion an old Undo refers to.
  // A digest observed today binds the review, not the original. An explicit null
  // is different: the writer witnessed that there was no transcript.
  const legacy = m.version === 1 || m.code.some(c => !witnessed(c.witness)) || m.rooms.some(r => r.transcriptSha256 === undefined);
  const state = archive ? "partial" : live ? "conflict" : legacy ? "legacy" : "deleted";
  const members = m.code.length ? crane.rooms.memberSessionKeys() : new Set<string>();
  const all: Item[] = [
    ...m.rooms.map((r): Item => ({ kind: "room", title: redactText(r.title), state: roomState(crane, m, r, legacyLogs, !!archive) })),
    ...m.code.map((c): Item => ({ kind: "code", title: redactText(c.title === c.id ? "新线程" : c.title), ...codeState(crane, m, c, members) })),
    ...m.bot.map((b): Item => ({ kind: "bot", title: redactText(b.title),
      state: crane.bots.getSession(b.botId, b.id) ? "active" : crane.bots.get(b.botId) && existsSync(botTrash(crane.home, b, m.generation)) ? "pending" : "unavailable" })),
  ];
  const items = !archive ? all : !archive.omitted ? all.map(({ kind, title }): Item => ({ kind, title, state: "unverified" }))
    : archive.omitted.map((n): Item => {
        const item = all[n];
        if (item.kind === "room" && item.state === "pending") return { ...item, state: "separate" };
        if (item.kind === "code" && item.state === "pending") {
          const same = originalDestination(crane, m, m.code[n - m.rooms.length]);
          return { ...item, state: "bound", ...(same && { canRestoreBound: true }) };
        }
        if (item.state === "detached") return { ...item, canRestoreDetached: true };
        return item.state === "pending" ? { ...item, state: "unavailable" } : item;
      });
  if (archive?.omitted) offerRooms(items, m, archive.omitted);
  const targetName = live && items.some(i => i.canRestoreBound) ? redactText(live.name) : undefined;
  // Only pre-witness v2 needs an observed digest outside the manifest.
  const revision = hash([m, state, archive, items, live?.createdAt, live?.updatedAt, ...legacyLogs, ...(targetName ? [targetName] : [])]);
  distinguishCode(items, m, archive?.omitted);
  distinguishBots(crane, m, all, items, archive?.omitted);
  if (m.version === 1 && archive?.omitted) {
    const digest = hash(m);
    archive.omitted.forEach((n, i) => {
      if (items[i].kind !== "bot" && items[i].state === "unverified")
        items[i].localReview = archiveHint(archive.file, digest, n);
    });
  }
  // Display-only positions in this preview; never expose transcript digests.
  const currentOnlyRooms = state === "legacy" && legacyLogs.size
    ? m.rooms.flatMap((r, i) => r.transcriptSha256 === undefined && items[i].state === "pending" ? [i] : []) : undefined;
  return { projectId, name: redactText(m.project.name), deletedAt: m.at, state, items, revision,
    ...(currentOnlyRooms && { currentOnlyRooms }), ...(targetName && { targetName }) };
}

export function trashPreview(crane: Crane, m: Manifest) {
  const legacyLogs = new Map<string, string>();
  return { ...snapshot(crane, m, undefined, legacyLogs), legacyLogs };
}

export function archivePartial(crane: Crane, m: Manifest, omitted: number[]) {
  const file = randomUUID() + ".json";
  mkdirSync(archiveDir(crane.home), { recursive: true });
  mkdirSync(join(crane.home, "state", "project-restore-index"), { recursive: true });
  writeJsonAtomic(indexFile(crane.home, file), { digest: hash(m), omitted });
  renameSync(crane.projects.trashPath(m.project.id), join(archiveDir(crane.home), file));
}

function archivedIndices(home: string, file: string, m: Manifest): number[] | undefined {
  const index = indexFile(home, file);
  if (!existsSync(index)) return; // Older partial results retained a full manifest but not which items failed.
  const { digest, omitted } = JSON.parse(readFileSync(index, "utf8"));
  const count = m.rooms.length + m.code.length + m.bot.length;
  if (digest !== hash(m) || !Array.isArray(omitted) || omitted.some(n => !Number.isInteger(n) || n < 0 || n >= count)
    || new Set(omitted).size !== omitted.length) throw new Error("无法核对项目恢复结果。");
  return omitted;
}

function receipts(crane: Crane, archived: boolean, projectId?: string) {
  const dir = archived ? archiveDir(crane.home) : join(crane.home, "state", "projects-trash");
  const rows: { row: Row; manifest: Manifest; file: string; omitted?: number[] }[] = [];
  let unreadable = 0;
  if (existsSync(dir)) for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = entry.name;
    if (!file.endsWith(".json") || !entry.isFile()) continue;
    try {
      const path = join(dir, file), manifest = readReceipt(path);
      if (projectId && manifest.project.id !== projectId) continue;
      if (!archived && crane.projects.trashPath(manifest.project.id) !== path) { unreadable++; continue; }
      const omitted = archived ? archivedIndices(crane.home, file, manifest) : undefined;
      if (omitted?.length === 0) continue;
      const row = snapshot(crane, manifest, archived ? { file, omitted } : undefined);
      rows.push({ row, manifest, file, omitted });
    } catch { unreadable++; }
  }
  return { rows, unreadable };
}

export function listProjectTrash(crane: Crane) {
  const pending = receipts(crane, false), archive = receipts(crane, true);
  // Only return the projected fields, never project config, log paths, internal metadata or messages.
  const projects = [...pending.rows, ...archive.rows].map(({ row }) => {
    // A custom ID can contain private text or differ only beyond a compact notice's final 16 characters.
    if (/^[\w-]{1,16}$/.test(row.projectId) && redactText(row.projectId) === row.projectId) return row;
    return { ...row, projectTag: hash(["project", row.projectId]).slice(0, 10) };
  });
  return { projects: projects.sort((a, b) => b.deletedAt - a.deletedAt), unreadable: pending.unreadable + archive.unreadable };
}

export const staleTrash = () => ({ status: 409, body: { code: "project_trash_changed", error: "项目回收记录已变化，请重新核对。" } });

/** A new choice, not a bulk retry. Never use the current Room at the same ID
 * without rechecking the archived generation and transcript at the move. */
export function restoreOmittedRoom(crane: Crane, pid: string, by: string, match?: string, index?: number) {
  if (!match || index === undefined || !Number.isSafeInteger(index) || index < 0) return staleTrash();
  const found = receipts(crane, true, pid).rows.find(r => match === `"${r.row.revision}"`);
  if (!found?.omitted || !found.row.items[index]?.canRestoreRoom) return staleTrash();
  const { manifest, omitted, file } = found;
  const room = manifest.rooms[omitted[index]];
  if (!manifest.generation || !room || room.transcriptSha256 === undefined) return staleTrash();
  const roomId = room.id;
  try {
    crane.rooms.restore(roomId, {
      projectId: pid, generation: manifest.generation, transcriptSha256: room.transcriptSha256, unfiled: { title: room.title },
    });
  } catch (problem) {
    const status = (problem as { status?: number }).status;
    if (status === 404 || status === 409) return staleTrash();
    throw problem;
  }
  // Retain the immutable receipt. A live Room or a consumed generation also blocks
  // replay if indexing is interrupted after the move.
  writeJsonAtomic(indexFile(crane.home, file), { digest: hash(manifest), omitted: omitted.filter((_, n) => n !== index) });
  crane.audit.append("room_restored", { roomId, by });
  return { status: 200, body: { ok: true, roomId } };
}

/** Explicit choice of one destination. The two routes cannot substitute for one another. */
export function restoreOmittedCode(crane: Crane, pid: string, by: string, route: "restore-bound" | "restore-detached", match?: string, index?: number) {
  if (!match || index === undefined || !Number.isSafeInteger(index) || index < 0) return staleTrash();
  const bound = route === "restore-bound";
  const found = receipts(crane, true, pid).rows.find(r => match === `"${r.row.revision}"`);
  const choice = found?.row.items[index];
  if (!found?.omitted || !(bound ? choice?.canRestoreBound : choice?.canRestoreDetached)) return staleTrash();
  const { manifest, omitted, file } = found;
  const item = manifest.code[omitted[index] - manifest.rooms.length];
  if (!item || !manifest.generation) return staleTrash();
  const { role: roleId, id: sessionId } = item;
  crane.worktrees.assertBindingIdle(`${roleId}/${sessionId}`);
  const memory = crane.agents.get(roleId)?.memory;
  const consume = () => {
    // Run inside the archive move: a failed destination check or index write rolls the files back.
    if (bound) {
      const saved = readReceipt(join(archiveDir(crane.home), file));
      if (!originalDestination(crane, manifest, item) || hash(saved) !== hash(manifest)
        || JSON.stringify(archivedIndices(crane.home, file, manifest)) !== JSON.stringify(omitted)) {
        throw Object.assign(new Error("项目恢复记录已变化"), { status: 409 });
      }
    }
    writeJsonAtomic(indexFile(crane.home, file), { digest: hash(manifest), omitted: omitted.filter((_, n) => n !== index) });
  };
  try {
    if (!memory?.restoreSession(sessionId, manifest.generation, item.title, item.witness, consume)) return staleTrash();
  } catch (error) {
    if ((error as { status?: number }).status === 409) return staleTrash();
    return { status: 500, body: { error: "无法确认 Code 会话恢复结果，请刷新回收区核对。" } };
  }
  crane.audit.append(bound ? "session_restored_bound" : "session_restored_detached", { roleId, sessionId, by, projectId: pid });
  return { status: 200, body: { ok: true, roleId, sessionId, ...(bound && { projectId: pid }) } };
}
