/**
 * UX 第 2 批 · 首次启动三步引导的状态：哪一步完成由 Core 的真实数据决定（不是点过按钮就算），
 * 是否还显示记在本机（只出现一次：做完或跳过后不再出现）。
 */
export const FIRST_RUN_KEY = "crane_first_run";
/** Opens the import preview from anywhere (guide, command palette); FirstRunGuide hosts the dialog. */
export const OPEN_LOCAL_IMPORT_EVENT = "crane:open-local-import";
export const openLocalImport = () => window.dispatchEvent(new CustomEvent(OPEN_LOCAL_IMPORT_EVENT));
/** active: 正在引导；done: 做完了或本来就不需要；skipped: 用户跳过。 */
export type FirstRunState = "active" | "done" | "skipped";

export interface FirstRunFacts {
  providers: number;
  bots: number;
  /** GET /api/threads rows. A new empty session is already `answered` (its creation event), so a DM counts only once a
   *  turn finished (`turnStatus` "done"); a room counts once someone other than the user spoke (`answered`). */
  threads: Array<{ kind?: string; answered?: boolean; turnStatus?: string }>;
}

interface FirstRunStep {
  id: "account" | "create" | "message";
  title: string;
  detail: string;
  done: boolean;
}

export function firstRunSteps(facts: FirstRunFacts): FirstRunStep[] {
  return [
    { id: "account", title: "接入账号或 Key", detail: "在算力舱添加 API Key，或一键导入 Claude Code / Codex / CC Switch 里已有的配置。", done: facts.providers > 0 },
    { id: "create", title: "建一个 Bot 或会话", detail: "Bot 适合长期助手；写代码就新建一个会话。", done: facts.bots > 0 || facts.threads.length > 0 },
    { id: "message", title: "发出第一条消息", detail: "在会话里说一句话，收到回复就完成了。", done: facts.threads.some((t) => (t.kind === "room" ? t.answered === true : t.turnStatus === "done")) },
  ];
}

export function readFirstRun(): FirstRunState | null {
  try {
    const v = localStorage.getItem(FIRST_RUN_KEY);
    return v === "active" || v === "done" || v === "skipped" ? v : null;
  } catch { return null; }
}

export function writeFirstRun(state: FirstRunState) {
  try { localStorage.setItem(FIRST_RUN_KEY, state); } catch { /* 隐私模式：本次会话内仍按内存状态走 */ }
}
