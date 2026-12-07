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
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Crane } from "./engine.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { ProjectConfig } from "./projects.ts";
import type { BotSessionRecord } from "./bots.ts";

type Reply = { status: number; body: unknown };
type Broadcast = (type: string, data?: Record<string, unknown>) => void;
type CodeItem = { role: string; id: string; title: string };
type Manifest = { version: 1; at: number; project: ProjectConfig; rooms: Array<{ id: string; title: string }>; code: CodeItem[]; bot: BotSessionRecord[] };

const manifestPath = (home: string, pid: string) => join(home, "state", "projects-trash", `${pid.replace(/[^\w-]/g, "_")}.json`);
const botTrash = (home: string, rec: { botId: string; id: string }) => join(home, "bots-trash", "sessions", `${rec.botId.replace(/[^\w.-]/g, "_")}--${rec.id.replace(/[^\w-]/g, "_")}.json`);

/** Everything filed under the project: rooms (any member count), its Code sessions (worktree bindings) and Bot conversations. */
function projectContents(crane: Crane, pid: string) {
  const inRooms = crane.rooms.memberSessionKeys(); // a room member's session belongs to its room, never listed on its own
  const rooms = crane.rooms.list().filter((r) => r.projectId === pid);
  const code: Array<CodeItem & { busy: boolean }> = [];
  for (const binding of crane.worktrees.listBindings(pid)) {
    const [role, id] = binding.threadKey.split("/");
    const agent = role && id ? crane.agents.get(role) : undefined;
    if (!agent || inRooms.has(binding.threadKey) || !/^[\w-]+$/.test(id) || !existsSync(agent.memory.sessionPath(id))) continue;
    const row = crane.sessions(role).find((s) => s.id === id);
    code.push({ role, id, title: row?.title ?? id, busy: crane.isRunning(role, id) || (row?.pendingApprovals ?? 0) > 0 });
  }
  const bot = (crane.bots?.list() ?? []).flatMap((b) => crane.bots.listSessions(b.id)).filter((s) => s.projectId === pid);
  return { rooms, code, bot };
}

function contentsReply(crane: Crane, pid: string): Reply {
  const { rooms, code, bot } = projectContents(crane, pid);
  return { status: 200, body: { projectId: pid, count: rooms.length + code.length + bot.length, rooms: rooms.map((r) => ({ id: r.id, title: r.title, members: r.members.length })),
    sessions: code.map(({ role, id, title }) => ({ role, id, title })), botSessions: bot.map((s) => ({ botId: s.botId, id: s.id, title: s.title })) } };
}

function remove(crane: Crane, pid: string, by: string, broadcast: Broadcast): Reply {
  const project = crane.projects.get(pid);
  if (!project) return { status: 404, body: { ok: false } };
  const { rooms, code, bot } = projectContents(crane, pid);
  const busy = [...rooms.filter((r) => r.running || r.stopping).map((r) => r.title), ...code.filter((c) => c.busy).map((c) => c.title)];
  if (busy.length) return { status: 409, body: { ok: false, error: `项目里有正在运行或等待审批的会话，先停止再删除：${busy.join("、")}` } };
  const manifest: Manifest = { version: 1, at: Date.now(), project, rooms: [], code: [], bot: [] };
  const save = () => writeJsonAtomic(manifestPath(crane.home, pid), manifest);
  mkdirSync(join(crane.home, "state", "projects-trash"), { recursive: true });
  save(); // written before anything moves, so a failure halfway still leaves what went to the 回收区 restorable
  try {
    for (const room of rooms) {
      crane.rooms.remove(room.id); manifest.rooms.push({ id: room.id, title: room.title }); save();
      crane.audit.append("room_deleted", { roomId: room.id, by, project: pid });
    }
    for (const item of code) {
      if (crane.deleteSession(item.role, item.id).ok) { manifest.code.push({ role: item.role, id: item.id, title: item.title }); save(); }
      crane.audit.append("session_deleted", { role: item.role, session: item.id, by, project: pid });
    }
    for (const rec of bot) {
      mkdirSync(join(crane.home, "bots-trash", "sessions"), { recursive: true });
      writeJsonAtomic(botTrash(crane.home, rec), { version: 1, record: rec, messages: crane.bots.getMessages(rec.botId, rec.scope) });
      crane.bots.deleteSession(rec.botId, rec.id); manifest.bot.push(rec); save();
    }
  } catch (problem) {
    broadcast("projects_updated", { projectId: pid });
    return { status: (problem as { status?: number }).status ?? 500, body: { ok: false, error: (problem as Error).message, moved: { rooms: manifest.rooms.length, sessions: manifest.code.length, botSessions: manifest.bot.length } } };
  }
  crane.projects.remove(pid);
  crane.rooms.unfileProject(pid); // BX-R09: rooms in the 回收区 carry no dangling project; the startup migration leaves them alone
  crane.audit.append("project_deleted", { projectId: pid, by, rooms: manifest.rooms.length, sessions: manifest.code.length, botSessions: manifest.bot.length });
  broadcast("projects_updated", { projectId: pid, removed: true });
  if (manifest.rooms.length || manifest.code.length) broadcast("thread_updated", { kind: "project", projectId: pid, deleted: true });
  if (manifest.bot.length) broadcast("bots_updated", { projectId: pid, removed: true });
  return { status: 200, body: { ok: true, deleted: { rooms: manifest.rooms.length, sessions: manifest.code.length, botSessions: manifest.bot.length } } };
}

function restore(crane: Crane, pid: string, by: string, broadcast: Broadcast): Reply {
  const path = manifestPath(crane.home, pid);
  if (!existsSync(path)) return { status: 404, body: { error: `no deleted project ${pid}` } };
  if (crane.projects.get(pid)) return { status: 409, body: { error: `project ${pid} already exists` } };
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  const { id, name, color, monogram, primaryRepo, repos, wslDistro, worktreeBaseBranch, scripts, execution } = manifest.project;
  crane.projects.create({ id, name, color, monogram, primaryRepo, repos, wslDistro, worktreeBaseBranch, scripts, ...(execution !== undefined ? { execution } : {}) });
  const back = { rooms: 0, sessions: 0, botSessions: 0 }, missing: string[] = [];
  for (const room of manifest.rooms) {
    try { crane.rooms.restore(room.id); crane.rooms.update(room.id, { projectId: pid }); back.rooms++; } catch (problem) { missing.push(`${room.title}（${(problem as Error).message}）`); }
  }
  for (const item of manifest.code) {
    const memory = crane.agents.get(item.role)?.memory;
    try {
      if (memory?.restoreSession(item.id)) { if (item.title !== item.id) memory.setSessionTitle(item.id, item.title); back.sessions++; } else missing.push(item.title);
    } catch (problem) { missing.push(`${item.title}（${(problem as Error).message}）`); }
  }
  for (const rec of manifest.bot) {
    const file = botTrash(crane.home, rec);
    if (!existsSync(file) || !crane.bots.get(rec.botId)) { missing.push(rec.title); continue; }
    const saved = JSON.parse(readFileSync(file, "utf8")) as { messages?: Parameters<Crane["bots"]["appendMessages"]>[1] };
    const made = crane.bots.createSession(rec.botId, { title: rec.title, derivedFromThreadId: rec.derivedFromThreadId, derivedFromThreadTitle: rec.derivedFromThreadTitle });
    crane.bots.appendMessages(rec.botId, saved.messages ?? [], made.scope);
    crane.bots.updateSession(rec.botId, made.id, { projectId: pid, ...(rec.pinned ? { pinned: true } : {}) });
    rmSync(file, { force: true }); back.botSessions++;
  }
  rmSync(path, { force: true });
  crane.audit.append("project_restored", { projectId: pid, by, ...back, missing: missing.length });
  broadcast("projects_updated", { projectId: pid });
  broadcast("thread_updated", { kind: "project", projectId: pid });
  if (back.botSessions) broadcast("bots_updated", { projectId: pid });
  return { status: 200, body: { ok: true, project: crane.projects.get(pid), restored: back, ...(missing.length ? { missing } : {}) } };
}

/** The three project-delete routes (see the head of this file). */
export function projectDeleteRoute(crane: Crane, pid: string, sub: string | undefined, method: string, by: string, broadcast: Broadcast): Reply {
  try {
    if (sub === "contents" && method === "GET") return crane.projects.get(pid) ? contentsReply(crane, pid) : { status: 404, body: { error: "project not found" } };
    if (sub === "restore" && method === "POST") return restore(crane, pid, by, broadcast);
    return remove(crane, pid, by, broadcast);
  } catch (problem) { return { status: (problem as { status?: number }).status ?? 500, body: { error: (problem as Error).message } }; }
}
