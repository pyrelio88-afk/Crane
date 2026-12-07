import { createContext, useContext } from "react";

/**
 * RB2 / R2a — one shell. The conversation list itself (Bot · 项目 · 会话; iter-1203 群聊并入项目) is features/sidebar, fed by the
 * workspaces through features/sidebar/sources. What is still portalled here until P4 (TASKS R2-03):
 * the Code list's dialogs and 已归档 / 延后 views (`code`), and the Bot list's dialogs and create flows (`bot`, a hidden
 * host; its management actions go to `botActions`, beside the Bot section head).
 */
export interface NavSlots {
  code: HTMLElement | null;
  bot: HTMLElement | null;
  /** RB2b S5: the 项目 section header's hover actions (add project). */
  codeActions?: HTMLElement | null;
  botActions?: HTMLElement | null;
  /** RB2b S2: the slim rail shown when the column is collapsed (Bot avatars). */
  rail?: HTMLElement | null;
  /** The one search box at the top of the column; filters every section. */
  search: string;
}

export const NavSlotsContext = createContext<NavSlots | null>(null);
export const useNavSlots = () => useContext(NavSlotsContext);

/** Events the unified 「+」 menu sends to the flows that already exist inside each list. */
export const NEW_THREAD_EVENT = "crane:new-thread";
export const ADD_BOT_EVENT = "crane:open-add-bot";
export type BotCreationSource = "subscription" | "api" | "agent" | "account";
/** iter-1203: opens 「新建会话 · Bot / 多成员」 (a session with members, run by the rooms engine); detail `{ projectId? }`. */
export const NEW_ROOM_EVENT = "crane:open-new-room";
/** New Code session with a project (and optionally a worktree base branch) preselected: project rows, BranchToolbar. */
export const NEW_SESSION_IN_PROJECT_EVENT = "crane:new-session";
export interface NewSessionInProjectDetail { projectId?: string; baseBranch?: string; worktree?: boolean }
/** Ask the Code list to confirm deleting one session (its existing confirm dialog and delete path). */
export const DELETE_SESSION_EVENT = "crane:delete-session";

/** What the main area renders, derived from the selected object (never from a mode switch). */
export type SelectedKind = "thread" | "bot" | "room" | "none";
export function selectedKindOf(target: { kind: "code" | "bot" | "room" } | null | undefined): SelectedKind {
  if (!target) return "none";
  return target.kind === "code" ? "thread" : target.kind;
}
/** Opens the Bot list's existing 加密备份 dialog from the shell's settings row. */
export const BOT_BACKUP_EVENT = "crane:open-bot-backup";
/** Show the Code list's 已归档 or 延后 view in the column (the shell's filter popover → ProjectSidebar). Detail `{ view }`. */
export const SHOW_CODE_VIEW_EVENT = "crane:show-code-view";
export type CodeListView = "archived" | "snoozed";
/** Open the Code list's existing 添加项目 dialog (the shell's 「+」 menu → ProjectSidebar). */
export const ADD_PROJECT_EVENT = "crane:add-project";

/*
 * R2a S-4: every window CustomEvent name the UI sends between components lives here (values unchanged), so a
 * sender and its listeners can never drift apart. Nothing outside this file spells a `crane:` event name.
 */
/** Open (or focus) a Code tool pane: CodeChrome requestOpenTool → the mounted tools pane. Detail `{ kind }`. */
export const OPEN_TOOL_EVENT = "crane:open-tool";
/** A Bot (or one of its derived sessions) started or stopped replying: BotStage → BotModeWorkspace, other stages. */
export const BOT_RUNNING_EVENT = "crane:bot-running";
export interface BotRunningDetail { botId: string; sessionId?: string; running: boolean }
/** Switch the open Bot's stage to its web view (header button → BotStage). Detail `{ botId }`. */
export const OPEN_BOT_WEB_EVENT = "crane:open-bot-web";
/** A web permission was saved as 「始终允许」 (BotStage → the inspector's permission list). Detail `{ botId }`. */
export const BOT_PERMISSIONS_CHANGED_EVENT = "crane:bot-permissions-changed";
/** Open the Bot appearance editor (inspector pencil → BotStage). Detail `{ botId }`. */
export const EDIT_BOT_EVENT = "crane:edit-bot";
