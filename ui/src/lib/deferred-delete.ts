/**
 * Undoable delete: the item disappears at once, the irreversible request is sent only after the undo
 * window closes. If the app quits inside the window nothing is deleted (the safe direction).
 * R1-28: the app is passed in as a DeleteHost (callers pass `useAppStore.getState()`), so lib does not import the store.
 */

/** What the undo flow needs from the app: mark an item pending-delete and show a toast. */
export interface DeleteHost {
  setPendingDelete(id: string, on: boolean): void;
  pushToast(toast: { tone: "info" | "success" | "error"; message: string; actionLabel?: string; onAction?: () => void; durationMs?: number }): unknown;
}

export const UNDO_WINDOW_MS = 8000;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleDelete(opts: {
  id: string;
  label: string;
  commit: () => Promise<unknown>;
  onCommitted?: () => void;
  delayMs?: number;
}, host: DeleteHost): void {
  const { id, label, commit, onCommitted, delayMs = UNDO_WINDOW_MS } = opts;
  if (timers.has(id)) return;
  host.setPendingDelete(id, true);
  const timer = setTimeout(() => {
    timers.delete(id);
    void commit()
      .then(() => onCommitted?.())
      .catch((problem: unknown) => {
        host.pushToast({ tone: "error", message: `删除「${label}」失败，已保留：${problem instanceof Error ? problem.message : "未知错误"}` });
      })
      .finally(() => host.setPendingDelete(id, false));
  }, delayMs);
  timers.set(id, timer);
  host.pushToast({
    tone: "info",
    message: `已删除「${label}」`,
    actionLabel: "撤销",
    durationMs: delayMs,
    onAction: () => undoDelete(id, host, label),
  });
}

export function undoDelete(id: string, host: DeleteHost, label?: string): boolean {
  const timer = timers.get(id);
  if (!timer) return false;
  clearTimeout(timer);
  timers.delete(id);
  host.setPendingDelete(id, false);
  if (label) host.pushToast({ tone: "success", message: `已恢复「${label}」`, durationMs: 2500 });
  return true;
}
