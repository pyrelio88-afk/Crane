/**
 * iter-1203 · 删除项目连同其中的会话（用户决定 2026-12-04，取代 BX-R09 的「退回最近」）。server.ts 只路由到这里：
 *  GET    /api/projects/:id/contents   删除前确认框用的清单与数量（群聊/多成员会话、Code 会话、Bot 派生会话）
 *  DELETE /api/projects/:id            项目与其中全部会话一起删除；什么都不销毁：
 *                                        群聊/多成员会话 → rooms-trash/（POST /api/rooms/:id/restore 可单个还原，落在「最近」）
 *                                        Code 会话       → 角色的 sessions-trash/（与单个删除同一机制）
 *                                        Bot 派生会话    → bots-trash/sessions/（记录 + 消息）
 *                                      清单写在 state/projects-trash/<id>.json。有会话在运行、有待审批时整体拒绝（409），一项不动。
 *  POST   /api/projects/:id/restore    从回收区把项目与它的会话按清单一起还原（还原后仍归在该项目下）。
 * 回收区里的群聊写入 `unfiledFrom`（Rooms.unfileProject），启动迁移不会把它们再归档，用户删掉的「群聊（已迁移）」不重建；
 * 群聊成员的会话在回收区里仍算群聊成员会话（BX-R03 的索引含 rooms-trash/），不会以私聊出现在 /api/threads 与搜索里。
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Crane } from "./engine.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { captureRoomTranscript } from "./room-files.ts";
import { captureSession } from "./session-archive.ts";
import type { ProjectConfig } from "./projects.ts";
import type { BotSessionRecord } from "./bots.ts";
import {
  archivePartial, bindingProof, botTrash, readReceipt, restoreOmittedCode, restoreOmittedRoom, staleTrash, trashPreview,
  type CodeItem, type Manifest,
} from "./project-trash.ts";

type Reply = { status: number; body: unknown };
type Broadcast = (type: string, data?: Record<string, unknown>) => void;
type DeleteOptions = { ifMatch?: string; index?: number; isBotRunning?: (botId: string, scope: string) => boolean };

/** Everything filed under the project: rooms (any member count), its Code sessions (worktree bindings) and Bot conversations. */
function projectContents(crane: Crane, project: ProjectConfig) {
  const pid = project.id;
  const inRooms = crane.rooms.memberSessionKeys(); // a room member's session belongs to its room, never listed on its own
  const rooms = crane.rooms.list().filter((r) => r.projectId === pid);
  const code: Array<CodeItem & { busy: boolean; lastEventId?: number }> = [];
  const byRole = new Map<string, Map<string, { title?: string; pendingApprovals?: number; lastEventId: number }>>();
  let rewinding = false;
  for (const binding of crane.worktrees.listBindings(pid)) {
    const [role, id] = binding.threadKey.split("/");
    const agent = role && id ? crane.agents.get(role) : undefined;
    if (!agent || binding.threadKey !== `${role}/${id}` || inRooms.has(binding.threadKey) || !/^[\w-]+$/.test(id)) continue;
    // A direct binding may start a rewind before its first log exists.
    if (crane.isRewinding(role, id)) rewinding = true;
    if (!existsSync(agent.memory.sessionPath(id))) continue;
    if (!byRole.has(role)) byRole.set(role, new Map(crane.sessions(role).map((s) => [s.id, s])));
    const row = byRole.get(role)?.get(id);
    code.push({ role, id, title: row?.title ?? id, bindingCreatedAt: binding.createdAt,
      bindingSha256: binding.projectScope === "project-v1" ? bindingProof(binding) : undefined,
      lastEventId: row?.lastEventId, busy: crane.isRunning(role, id) || (row?.pendingApprovals ?? 0) > 0 });
  }
  const bot = (crane.bots?.list() ?? []).flatMap((b) => crane.bots.listSessions(b.id)).filter((s) => s.projectId === pid);
  // Namespaced identities, not just counts. Neither roster order nor transient busy flags are consent.
  const revision = createHash("sha256").update(JSON.stringify([
    [pid, project.createdAt, project.updatedAt, project.name],
    rooms.map((r) => JSON.stringify([r.id, r.title, [...r.members].sort()])).sort(),
    code.map((s) => JSON.stringify([s.role, s.id, s.title, s.bindingCreatedAt, s.bindingSha256])).sort(),
    bot.map((s) => JSON.stringify([s.botId, s.id, s.title])).sort(),
  ])).digest("hex");
  return { rooms, code, bot, revision, rewinding };
}

function contentsReply(crane: Crane, project: ProjectConfig): Reply {
  const { rooms, code, bot, revision } = projectContents(crane, project);
  return { status: 200, body: { projectId: project.id, projectName: project.name, revision, count: rooms.length + code.length + bot.length, rooms: rooms.map((r) => ({ id: r.id, title: r.title, members: r.members.length })),
    sessions: code.map(({ role, id, title }) => ({ role, id, title })), botSessions: bot.map((s) => ({ botId: s.botId, id: s.id, title: s.title })) } };
}

function remove(crane: Crane, pid: string, by: string, broadcast: Broadcast, opts: DeleteOptions): Reply {
  const project = crane.projects.get(pid);
  if (!project) return { status: 404, body: { ok: false } };
  const { rooms, code, bot, revision, rewinding } = projectContents(crane, project);
  // Legacy clients may omit If-Match; a supplied value must match the single, quoted preview exactly.
  if (opts.ifMatch !== undefined && opts.ifMatch !== `"${revision}"`) {
    return { status: 409, body: { ok: false, code: "project_contents_changed", error: "项目内容已更改，请重新确认后再删除。" } };
  }
  if (rewinding) return { status: 409, body: { ok: false, error: "工作区正在恢复，请稍后重试。" } };
  const pending = new Set([...crane.approvals.values()].map((a) => `${a.roleId}/${a.sessionId}`));
  const busy = [
    ...rooms.filter((r) => r.running || r.stopping || Object.entries(r.sessions).some(([role, sid]) =>
      pending.has(`${role}/${sid}`) || crane.isRunning(role, sid))).map((r) => r.title),
    ...code.filter((c) => c.busy).map((c) => c.title),
    ...bot.filter((s) => opts.isBotRunning?.(s.botId, s.scope)).map((s) => s.title),
  ];
  if (busy.length) return { status: 409, body: { ok: false, error: `项目里有正在运行或等待审批的会话，先停止再删除：${busy.join("、")}` } };
  if (existsSync(crane.projects.trashPath(pid))) return { status: 409, body: { ok: false, error: "回收区已有项目记录，请先核对。" } };
  const transcripts = new Map(rooms.map(r => [r.id, captureRoomTranscript(crane.rooms.dir, r.id, r.last?.id)]));
  const sessions = code.map(({ role, id, title, bindingCreatedAt, bindingSha256, lastEventId }) => ({
    role, id, title, bindingCreatedAt, bindingSha256, witness: captureSession(crane.agent(role).memory, id, lastEventId),
  }));
  const at = Date.now(), generation = `${at}-${randomUUID()}`;
  const manifest: Manifest = { version: 2, generation, at, project, rooms: [], code: [], bot: [] };
  const save = () => writeJsonAtomic(crane.projects.trashPath(pid), manifest);
  mkdirSync(join(crane.home, "state", "projects-trash"), { recursive: true });
  save(); // written before anything moves, so a failure halfway still leaves what went to the 回收区 restorable
  try {
    for (const room of rooms) {
      crane.rooms.remove(room.id);
      manifest.rooms.push({ id: room.id, title: room.title, transcriptSha256: transcripts.get(room.id) });
      save();
      crane.audit.append("room_deleted", { roomId: room.id, by, project: pid });
    }
    for (const item of sessions) {
      if (!crane.deleteSession(item.role, item.id, generation).ok) {
        throw Object.assign(new Error("Code 会话记录已变化，请重新核对。"), { status: 409 });
      }
      manifest.code.push(item);
      save();
      crane.audit.append("session_deleted", { role: item.role, session: item.id, by, project: pid });
    }
    for (const rec of bot) {
      mkdirSync(join(crane.home, "bots-trash", "sessions"), { recursive: true });
      writeJsonAtomic(botTrash(crane.home, rec, generation), { version: 2, generation, record: rec, messages: crane.bots.getMessages(rec.botId, rec.scope) });
      crane.bots.deleteSession(rec.botId, rec.id); manifest.bot.push(rec); save();
    }
  } catch (problem) {
    broadcast("projects_updated", { projectId: pid });
    return { status: (problem as { status?: number }).status ?? 500, body: { ok: false, error: (problem as Error).message, moved: { rooms: manifest.rooms.length, sessions: manifest.code.length, botSessions: manifest.bot.length } } };
  }
  crane.projects.remove(pid);
  crane.retireDormantBindings(pid);
  crane.rooms.unfileProject(pid, generation, transcripts); // BX-R09: clear dangling ids; the receipt is consumed on any room restore
  crane.audit.append("project_deleted", { projectId: pid, by, rooms: manifest.rooms.length, sessions: manifest.code.length, botSessions: manifest.bot.length });
  broadcast("projects_updated", { projectId: pid, removed: true });
  if (manifest.rooms.length || manifest.code.length) broadcast("thread_updated", { kind: "project", projectId: pid, deleted: true });
  if (manifest.bot.length) broadcast("bots_updated", { projectId: pid, removed: true });
  return { status: 200, body: { ok: true, trashRevision: trashPreview(crane, manifest).revision, deleted: { rooms: manifest.rooms.length, sessions: manifest.code.length, botSessions: manifest.bot.length } } };
}

function restore(crane: Crane, pid: string, by: string, broadcast: Broadcast, match?: string): Reply {
  const path = crane.projects.trashPath(pid);
  if (!existsSync(path)) return match === undefined ? { status: 404, body: { error: `no deleted project ${pid}` } } : staleTrash();
  if (crane.projects.get(pid)) return match === undefined ? { status: 409, body: { error: `project ${pid} already exists` } } : staleTrash();
  const manifest = readReceipt(path);
  if (manifest.project.id !== pid) return staleTrash();
  const preview = trashPreview(crane, manifest);
  if (match !== undefined && match !== `"${preview.revision}"`) return staleTrash();
  if (preview.state === "legacy" && match === undefined) {
    return { status: 409, body: { code: "project_restore_review_required", error: "旧版回收记录需核对，请在新版项目回收区确认后再恢复。" } };
  }
  if (match === undefined && preview.items.some(i => i.history)) {
    return { status: 409, body: { code: "project_restore_review_required", error: "Code 会话记录无法核实，请在项目回收区确认恢复范围。" } };
  }
  const { generation } = manifest;
  const { id, name, color, monogram, primaryRepo, repos, wslDistro, worktreeBaseBranch, scripts, execution } = manifest.project;
  const origin = manifest.code.some(c => c.bindingSha256) ? generation : undefined;
  crane.projects.create({ id, name, color, monogram, primaryRepo, repos, wslDistro, worktreeBaseBranch, scripts, ...(execution !== undefined ? { execution } : {}) }, origin);
  const back = { rooms: 0, sessions: 0, botSessions: 0 }, missing: string[] = [], omitted: number[] = [];
  const skip = (n: number) => { missing.push(preview.items[n].title); omitted.push(n); };
  let n = -1;
  for (const room of manifest.rooms) {
    n++;
    if (!generation || preview.items[n].state !== "pending") { skip(n); continue; }
    try {
      crane.rooms.restore(room.id, { projectId: pid, generation, transcriptSha256: room.transcriptSha256, reviewedSha256: preview.legacyLogs.get(room.id) });
      back.rooms++;
    } catch { skip(n); }
  }
  for (const item of manifest.code) {
    n++;
    const memory = crane.agents.get(item.role)?.memory;
    if (!generation || preview.items[n].state !== "pending") { skip(n); continue; }
    try {
      const confirm = () => crane.worktrees.confirmArchivedBinding(item.role + "/" + item.id, pid, item.bindingCreatedAt);
      if (memory?.restoreSession(item.id, generation, item.title, item.witness, confirm)) back.sessions++;
      else skip(n);
    } catch { skip(n); }
  }
  for (const rec of manifest.bot) {
    n++;
    const file = botTrash(crane.home, rec, generation);
    if (preview.items[n].state !== "pending") { skip(n); continue; }
    let saved: { version: number; generation?: string; record: BotSessionRecord; messages: Parameters<Crane["bots"]["appendMessages"]>[1] };
    try { saved = JSON.parse(readFileSync(file, "utf8")); }
    catch { skip(n); continue; }
    if (!saved || saved.version !== manifest.version || saved.generation !== generation || rec.projectId !== pid ||
        !isDeepStrictEqual(saved.record, rec) || !Array.isArray(saved.messages)) { skip(n); continue; }
    const made = crane.bots.createSession(rec.botId, { title: rec.title, derivedFromThreadId: rec.derivedFromThreadId, derivedFromThreadTitle: rec.derivedFromThreadTitle });
    crane.bots.appendMessages(rec.botId, saved.messages ?? [], made.scope);
    crane.bots.updateSession(rec.botId, made.id, { projectId: pid, ...(rec.pinned ? { pinned: true } : {}) });
    rmSync(file, { force: true }); back.botSessions++;
  }
  if (missing.length) archivePartial(crane, manifest, omitted);
  else rmSync(path, { force: true });
  crane.audit.append("project_restored", { projectId: pid, by, ...back, missing: missing.length });
  broadcast("projects_updated", { projectId: pid });
  broadcast("thread_updated", { kind: "project", projectId: pid });
  if (back.botSessions) broadcast("bots_updated", { projectId: pid });
  // Display only. Keep the original missing titles and use the actual first omission, not a title lookup.
  const first = preview.items[omitted[0]];
  const missingBotContext = first?.kind === "bot" ? first.context : undefined;
  return { status: 200, body: { ok: true, project: crane.projects.get(pid), restored: back,
    ...(missing.length ? { missing } : {}), ...(missingBotContext && { missingBotContext }) } };
}

/** Project deletion and reviewed recovery routes. */
export function projectDeleteRoute(crane: Crane, pid: string, sub: string | undefined, method: string, by: string, broadcast: Broadcast, opts: DeleteOptions = {}): Reply {
  try {
    if (sub === "contents" && method === "GET") {
      const project = crane.projects.get(pid);
      return project ? contentsReply(crane, project) : { status: 404, body: { error: "project not found" } };
    }
    // No await between this guard, the preview check and the last mutation.
    crane.projects.assertIdle(pid);
    if (sub === "restore" && method === "POST") return restore(crane, pid, by, broadcast, opts.ifMatch);
    if (sub === "restore-room" && method === "POST") {
      const result = restoreOmittedRoom(crane, pid, by, opts.ifMatch, opts.index);
      if ("roomId" in result.body) broadcast("thread_updated", { kind: "room", roomId: result.body.roomId });
      return result;
    }
    if ((sub === "restore-detached" || sub === "restore-bound") && method === "POST") {
      const result = restoreOmittedCode(crane, pid, by, sub, opts.ifMatch, opts.index);
      if ("roleId" in result.body) broadcast("thread_updated", { kind: "dm", roleId: result.body.roleId, sessionId: result.body.sessionId });
      if ("projectId" in result.body) broadcast("projects_updated", { projectId: pid });
      return result;
    }
    return remove(crane, pid, by, broadcast, opts);
  } catch (problem) {
    const { status, code, message } = problem as Error & { status?: number; code?: string };
    if (sub === "restore-room" && code !== "project_mutation_in_progress") {
      // A move may already have committed. Do not disclose filesystem details or promise a rollback.
      return { status: 500, body: { error: "无法确认群聊恢复结果，请刷新核对。" } };
    }
    if (sub === "restore-bound" && code !== "project_mutation_in_progress") {
      if (status === 409) return staleTrash();
      return { status: 500, body: { error: "无法确认 Code 会话恢复结果，请刷新回收区核对。" } };
    }
    return { status: status ?? 500, body: { error: message, ...(code === "project_mutation_in_progress" ? { code } : {}) } };
  }
}
