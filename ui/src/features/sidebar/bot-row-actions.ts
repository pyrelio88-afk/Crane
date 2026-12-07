/*
 * 归档 / 删除 on a Bot's own row (spec §4). Before, only the Bot list's row menu (the R2a 「Bot 库」 section) offered
 * them; that section is gone, so the unified row menu carries them, with the same requests and the same undo
 * window as that menu: archive = PATCH { archived: true }; delete = undoable, DELETE after UNDO_WINDOW_MS.
 * Bot conversations (bot-session) are not touched here.
 * iter-1203: a room (群聊) row gets 删除 too — same undo window; after it the room moves to the server's 回收区
 * (DELETE /api/rooms/:id; POST /api/rooms/:id/restore brings it back), so nothing is destroyed.
 */
import { apiFetch } from "../../lib/api.ts";
import { scheduleDelete } from "../../lib/deferred-delete.ts";
import { useAppStore } from "../../store/app-store.ts";
import type { SidebarEntry } from "./model.ts";
import type { SourceActions } from "./sources.ts";

const botPath = (entry: SidebarEntry) => `/api/bots/${encodeURIComponent(entry.botId ?? entry.id)}`;

const BOT_OWN: SourceActions = {
  archive: (entry) => {
    void apiFetch(botPath(entry), { method: "PATCH", body: JSON.stringify({ archived: true }) })
      .then(() => useAppStore.getState().refreshWorkspace())
      .catch((problem: unknown) => useAppStore.getState().pushToast({ tone: "error", message: `归档失败：${problem instanceof Error ? problem.message : "未知错误"}` }));
  },
  remove: (entry) => scheduleDelete({
    id: entry.botId ?? entry.id,
    label: entry.title,
    commit: () => apiFetch(botPath(entry), { method: "DELETE" }),
    onCommitted: () => useAppStore.getState().refreshWorkspace(),
  }, useAppStore.getState()),
};

const ROOM_OWN: SourceActions = {
  remove: (entry) => scheduleDelete({
    id: entry.id,
    label: entry.title,
    commit: () => apiFetch(`/api/rooms/${encodeURIComponent(entry.id)}`, { method: "DELETE" }),
    onCommitted: () => useAppStore.getState().refreshWorkspace(),
  }, useAppStore.getState()),
};

/**
 * A Bot's own row gets 归档 and 删除 on top of what its source offers, and no 「移到项目…」: a Bot is listed only under
 * Bot (no item twice, 2026-12-03), so filing it would change nothing visible. Every other row keeps its source's actions.
 */
export function rowActions(entry: SidebarEntry, source: SourceActions): SourceActions {
  if (entry.kind === "room") return { ...source, ...ROOM_OWN };
  if (entry.kind !== "bot") return source;
  const { moveToProject: _unused, ...rest } = source;
  return { ...BOT_OWN, ...rest };
}
