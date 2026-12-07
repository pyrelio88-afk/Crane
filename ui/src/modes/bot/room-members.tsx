/*
 * Room members: their display names, and the error line a member leaves when it could not answer.
 * A member Bot that is missing its model, API Key or login says which Bot and what is missing (the server
 * builds that text), and offers the one action that fixes it: open that Bot's run configuration, or restore it.
 */
import { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import type { RoomEntryItem, RoomMemberIssueItem } from "../../lib/types/bot.ts";
export { RoomMembersBar } from "./RoomMembersBar.tsx"; // iter-1203: the session header's members + 「添加成员」

/** Names of the Code roles (agents) a room can hold, by id. */
export function useRoleNames(): Record<string, string> {
  const [roleNames, setRoleNames] = useState<Record<string, string>>({});
  useEffect(() => {
    let live = true;
    void apiFetch<Array<{ id: string; name: string }>>("/api/roles")
      .then((list) => { if (live && Array.isArray(list)) setRoleNames(Object.fromEntries(list.map((r) => [r.id, r.name]))); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  return roleNames;
}

/** The label of the action that fixes an issue. */
function memberIssueAction(issue: RoomMemberIssueItem): string {
  return issue.missing === "archived" ? "恢复 Bot" : "去配置";
}

/** A member's failed turn. With an issue the user can fix, the banner carries the button that fixes it. */
export function MemberErrorBanner({ entry, bots, onFix }: { entry: RoomEntryItem; bots: Array<{ id: string; archivedAt?: number }>;
  onFix?: (issue: RoomMemberIssueItem) => void }) {
  const message = entry.text || "此成员无法回复";
  // A Bot restored since (from here or elsewhere) needs no second restore; a configuration can always be reopened.
  const issue = entry.issue?.missing === "archived" && bots.some((bot) => bot.id === entry.issue!.botId && !bot.archivedAt) ? undefined : entry.issue;
  return <InlineBanner tone="error" dense message={message}>
    {issue && onFix && <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1">{message}</span>
      <button type="button" className="crane-secondary crane-btn-sm" onClick={() => onFix(issue)}>{memberIssueAction(issue)}</button>
    </div>}
  </InlineBanner>;
}

/**
 * The fix for an issue: an archived Bot is restored in place (the room can ask it again); any other issue opens
 * that Bot with its run configuration (算力承载与运行配置) revealed in the inspector.
 */
export async function fixMemberIssue(issue: RoomMemberIssueItem, openConfiguration: (botId: string) => void, onRestored: () => void) {
  const store = useAppStore.getState();
  if (issue.missing !== "archived") {
    store.openConversation({ kind: "bot", botId: issue.botId });
    openConfiguration(issue.botId);
    return;
  }
  try {
    await apiFetch(`/api/bots/${encodeURIComponent(issue.botId)}`, { method: "PATCH", body: JSON.stringify({ archived: false }) });
    onRestored();
    store.pushToast({ tone: "success", message: "已恢复，可以在会话里重新 @ 它" });
  } catch (problem) {
    store.pushToast({ tone: "error", message: problem instanceof Error ? `恢复失败：${problem.message}` : "恢复失败" });
  }
}
