/*
 * Row actions the unified sidebar (features/sidebar) offers on Bot conversations and rooms (R2a, ADR-0007).
 * Each is one PATCH of an optional field on the record that owns it; the workspace reloads after the write.
 */
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import type { SidebarEntry } from "../../features/sidebar/model.ts";
import type { SourceActions } from "../../features/sidebar/sources.ts";

function pathOf(entry: SidebarEntry): string {
  if (entry.kind === "room") return `/api/rooms/${encodeURIComponent(entry.id)}`;
  const bot = `/api/bots/${encodeURIComponent(entry.botId ?? entry.id)}`;
  return entry.kind === "bot-session" ? `${bot}/sessions/${encodeURIComponent(entry.id)}` : bot;
}

async function patch(entry: SidebarEntry, body: Record<string, unknown>, failure: string) {
  try {
    await apiFetch(pathOf(entry), { method: "PATCH", body: JSON.stringify(body) });
    useAppStore.getState().refreshWorkspace();
  } catch (problem) {
    useAppStore.getState().pushToast({ tone: "error", message: problem instanceof Error ? `${failure}：${problem.message}` : failure });
  }
}

export const botSidebarActions: SourceActions = {
  togglePin: (entry) => patch(entry, { pinned: !entry.pinned }, entry.pinned ? "取消置顶失败" : "置顶失败"),
  moveToProject: (entry, projectId) => patch(entry, { projectId }, projectId ? "移到项目失败" : "移出项目失败"),
  // A Bot's main conversation is titled by the Bot's name, so renaming it renames the Bot.
  rename: (entry, title) => patch(entry, entry.kind === "bot" ? { name: title } : { title }, "重命名失败"),
};
