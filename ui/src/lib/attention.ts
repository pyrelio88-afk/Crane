/*
 * The one attention vocabulary (spec §四.1): 进行中 / 需要你 / 完成未读 / 出错, plus 空闲 for "nothing to show".
 * Sidebars, tabs, the command palette and the Dock badge all speak it (R2-04 wires the remaining surfaces);
 * `components/ui/StatusDot` and `components/ui/Badge` render it. Older status strings are translated here and
 * nowhere else: `toAttention` is the map from every legacy value still produced in the app or by the server.
 */

export type Attention = "idle" | "running" | "needsYou" | "doneUnread" | "error";

/** Accessible name of each state (screen readers, tooltips). */
export const ATTENTION_LABEL: Readonly<Record<Attention, string>> = {
  idle: "空闲",
  running: "进行中",
  needsYou: "需要你",
  doneUnread: "完成未读",
  error: "出错",
};

/**
 * Legacy status strings → attention. Sources (as of R1i):
 * - Code session list (ProjectSidebar, R1i and earlier) and the old `.crane-thread-dot` / `.crane-thread-pill`
 *   `data-state`: running / attention / failed / idle / done;
 * - avatar `CraneBotStatus` (frozen CraneBotAvatar): online / busy / attention / offline / error;
 * - tool-call state (AgentThreadView `data-state`): run / fail;
 * - Bot inspector background tasks (`task.state`, BotWorkbench via toAttention): running / done / queued; jobs: paused.
 * `done` has no read tracking behind it yet, so a finished item shows as `doneUnread` (the green dot it always had).
 */
const LEGACY: Readonly<Record<string, Attention>> = {
  idle: "idle",
  running: "running",
  attention: "needsYou",
  failed: "error",
  done: "doneUnread",
  online: "idle",
  offline: "idle",
  busy: "running",
  error: "error",
  run: "running",
  fail: "error",
  queued: "idle",
  paused: "idle",
};

/** Map any legacy status string (or an attention value itself) to the attention vocabulary; unknown → idle. */
export function toAttention(value: string | null | undefined): Attention {
  if (!value) return "idle";
  if (Object.prototype.hasOwnProperty.call(ATTENTION_LABEL, value)) return value as Attention;
  return Object.prototype.hasOwnProperty.call(LEGACY, value) ? LEGACY[value]! : "idle";
}

/** Flags a Code session summary carries (`ThreadSummaryItem`). */
interface SessionFlags { running?: boolean; failed?: boolean; corrupt?: boolean; pendingApprovals?: number }

/**
 * Attention of one Code session. Needing you wins over running (an approval blocks the run), a damaged
 * transcript needs you too, and a failed run is an error only once it stopped.
 */
export function sessionAttention(thread: SessionFlags): Attention {
  if (thread.corrupt || thread.pendingApprovals) return "needsYou";
  if (thread.running) return "running";
  return thread.failed ? "error" : "idle";
}
