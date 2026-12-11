import type { ConversationTarget } from "../../lib/navigation.ts";
import type { SidebarEntry } from "./model.ts";

export function targetOf(entry: SidebarEntry): ConversationTarget {
  if (entry.kind === "code") return { kind: "code", roleId: entry.roleId ?? "", sessionId: entry.sessionId ?? "" };
  if (entry.kind === "room") return { kind: "room", roomId: entry.id };
  return { kind: "bot", botId: entry.botId ?? entry.id, ...(entry.kind === "bot-session" ? { sessionId: entry.id } : {}) };
}
