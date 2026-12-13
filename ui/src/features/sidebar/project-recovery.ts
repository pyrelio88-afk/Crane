import { noteReturnFocus } from "../../components/ui/layer.ts";
import { ApiError, apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";

export type ProjectCounts = { rooms: number; sessions: number; botSessions: number };

export function total(counts?: ProjectCounts): number | null {
  if (!counts) return null;
  const parts = [counts.rooms, counts.sessions, counts.botSessions];
  return parts.every((n) => Number.isSafeInteger(n) && n >= 0) ? parts.reduce((a, b) => a + b, 0) : null;
}

export function openProjectTrash() {
  noteReturnFocus(() => document.getElementById("crane-nav-trigger"));
  useAppStore.getState().setModal("projectTrashOpen", true);
}

// Keep both ends: long names can differ only by a suffix or an appended project ID.
function compact(label: string) {
  const chars = Array.from(label);
  return chars.length <= 34 ? label : `${chars.slice(0, 15).join("")}…${chars.slice(-16).join("")}`;
}

export function validReceipt(revision?: string): revision is string {
  return typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision);
}

export function recoveryProblem(problem: unknown) {
  if (problem instanceof ApiError && problem.status === 409) {
    switch (problem.payload?.code) {
      case "project_trash_changed": return "回收记录已变更，请重新核对。";
      case "project_restore_review_required": return "旧版记录需要先核对。";
      case "project_mutation_in_progress": return "项目正在更新，请稍后再试。";
      default: return "恢复冲突，请核对现有项目和回收记录。";
    }
  }
  return "无法确认恢复结果，请核对项目和回收记录。";
}

// An optional display tag from Core. Never a session key or a recovery selector.
export function botOrigin(context?: string) {
  const marker = /^(?:尾号 [a-f0-9]{6}|编号 [a-f0-9]{10})$/;
  const named = typeof context === "string" && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,23}（([^）]+)）$/u.exec(context);
  return typeof context === "string" && marker.test(named ? named[1] : context) ? "Bot " + context : "";
}

type RestoreReply = { ok: boolean; restored: ProjectCounts; missing?: string[]; missingBotContext?: string };
// A still-visible Undo and the durable recovery dialog can refer to the same receipt.
// Retire only that project's old shortcut and never race its in-flight request.
const undoActions = new WeakMap<() => void, string>();
const restoring = new Map<string, ReturnType<typeof postRestore>>();
export function restoreProject(path: string, name: string, deleted: number, revision: string) {
  const { toasts, dismissToast } = useAppStore.getState();
  for (const toast of toasts) {
    if (toast.onAction && undoActions.get(toast.onAction) === path) dismissToast(toast.id);
  }
  const key = path + "/" + revision;
  const existing = restoring.get(key);
  if (existing) return existing;
  const task = postRestore(path, name, deleted, revision).finally(() => restoring.delete(key));
  restoring.set(key, task);
  return task;
}

async function postRestore(path: string, name: string, deleted: number, revision: string) {
  if (!validReceipt(revision)) throw new Error();
  const result = await apiFetch<RestoreReply>(`${path}/restore`, {
    method: "POST", headers: { "If-Match": `"${revision}"` }, signal: AbortSignal.timeout(30_000),
  });
  const restored = total(result?.restored);
  const missing = result?.missing === undefined ? [] : result.missing;
  if (result?.ok !== true || restored === null || !Array.isArray(missing) || missing.some((title) => typeof title !== "string")) throw new Error();
  const label = `项目「${compact(name)}」`;
  if (missing.length || restored !== deleted) {
    const origin = botOrigin(result.missingBotContext);
    const detail = missing.length ? `${missing.length} 个未随项目恢复：${compact(missing[0] || "未命名会话")}${origin ? " · " + origin : ""}${missing.length > 1 ? "等" : ""}` : "会话数量与删除时不符";
    return { tone: "warning" as const, message: `${label}已恢复。${restored} 个会话已归入，${detail}。` };
  }
  return { tone: "success" as const, message: `已恢复${label}${restored ? `及其中 ${restored} 个会话` : ""}` };
}

const seeTrash = { actionIntent: "inspect" as const, actionLabel: "查看回收区", onAction: openProjectTrash, durationMs: 0 };

export function offerProjectRestore(path: string, name: string, deleted: number, confirmed: number, revision?: string) {
  const label = `项目「${compact(name)}」`;
  const store = useAppStore.getState();
  let used = false;
  const recover = async () => {
    if (used || !validReceipt(revision)) return;
    used = true;
    document.getElementById("crane-nav-trigger")?.focus();
    // Keep the activated receipt in place across both the request and its outcome.
    store.pushToast({ message: `正在恢复${label}…`, durationMs: 0 }, receipt);
    try {
      const result = await restoreProject(path, name, deleted, revision);
      store.pushToast(result.tone === "warning" ? { ...result, ...seeTrash } : result, receipt);
    } catch (problem) {
      if (problem instanceof ApiError && problem.status === 409 && problem.payload?.code === "project_mutation_in_progress") {
        used = false;
        store.pushToast({ tone: "warning", message: `${label}正在更新，暂时无法恢复。`, actionLabel: "重试恢复", ...restore }, receipt);
      } else {
        store.pushToast({ tone: "warning", message: `${label}：${recoveryProblem(problem)}`, ...seeTrash }, receipt);
      }
    } finally {
      store.refreshWorkspace();
    }
  };
  const restore = { actionIntent: "mutate" as const, durationMs: 0, onAction: recover };
  undoActions.set(recover, path);
  const matches = deleted === confirmed;
  const receipt = store.pushToast({ tone: matches ? "success" : "warning",
    message: matches ? `已删除${label}${deleted ? `及其中 ${deleted} 个会话` : ""}`
      : `已删除${label}。确认时有 ${confirmed} 个会话，实际删除 ${deleted} 个，请核对。`,
    ...(matches && validReceipt(revision) ? { actionLabel: "恢复", ...restore } : seeTrash) });
}
