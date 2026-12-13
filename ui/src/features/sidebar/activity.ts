import { useMemo } from "react";
import { useAppStore } from "../../store/app-store.ts";
import { buildSidebar } from "./model.ts";
import { useSidebarSources } from "./sources.ts";
import { DEFAULT_FILTER, type SessionFilter } from "./filter.ts";

export const activityStates = [
  ["attention", "needsYou"], ["failed", "error"], ["running", "running"],
] as const;

export function useActivity(search: string, env: SessionFilter["env"] = "all") {
  const { code, bot } = useSidebarSources();
  const hidden = useAppStore((s) => s.pendingDeletes);
  const approvals = useAppStore((s) => s.approvals);
  return useMemo(() => {
    const model = buildSidebar({
      threads: code?.threads ?? [], projects: code?.projects ?? [], roles: code?.roles,
      bots: bot?.bots ?? [], rooms: bot?.rooms ?? [], running: bot?.running, unread: bot?.unread, approvals,
      hidden, search, filter: { ...DEFAULT_FILTER, group: "recent", env }, now: Date.now(),
    });
    const entries = [...model.bots, ...model.recents];
    const projects = new Map(code?.projects.map((p) => [p.id, p.name]));
    const reasons = new Map<string, string>();
    for (const thread of code?.threads ?? []) {
      if (thread.corrupt) reasons.set(thread.key, "记录损坏");
      else if (thread.pendingApprovals) reasons.set(thread.key, `${thread.pendingApprovals} 项待审批`);
    }
    const counts = { needsYou: 0, running: 0, error: 0, idle: 0, doneUnread: 0 };
    for (const entry of entries) counts[entry.attention]++;
    return { entries, counts, projects, reasons };
  }, [code, bot, hidden, approvals, search, env]);
}
