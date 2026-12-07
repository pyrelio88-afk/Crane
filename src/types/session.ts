// L0 叶子类型（R8-01，ADR-0008）：会话回合状态与会话工具钩子的纯类型。
// 只依赖本目录；不得 import ../types.ts 或任何实现模块（.dependency-cruiser.cjs `types-leaf-only`）。

/** 一个回合的结束状态（session.ts 的 done 事件、session-recovery-index.ts 的恢复索引共用）。 */
export type TurnStatus = "done" | "error" | "cancelled" | "interrupted" | "budget" | "limit";

/** 会话模式：plan（批准计划前只读）| ask（每个工具都问）| act（按规则）。 */
export type Mode = "plan" | "ask" | "act";
export type TodoStatus = "not_started" | "in_progress" | "done" | "blocked";
export interface TodoItem { id: string; text: string; status: TodoStatus; note?: string }

export interface PlanAnswer { approved: boolean; mode?: Mode; feedback?: string }

/** What the engine exposes to session tools for the current turn. */
export interface SessionHooks {
  mode(): Mode;
  todo(): TodoItem[];
  setTodo(items: TodoItem[]): void;
  /** Ask the user to approve a plan (Plan mode). Resolves when they answer. */
  submitPlan(plan: string, callId: string): Promise<PlanAnswer>;
}
