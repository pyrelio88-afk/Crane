import type { StoredEvent } from "./session.ts";

export interface ReviewComment {
  id: string;
  file: string;
  line: number;
  endLine?: number;
  side?: "left" | "right";
  snippet?: string;
  comment: string;
  resolved?: boolean;
  createdAt: number;
}

export function serializeReviewComments(comments: ReviewComment[]): string {
  const unresolved = comments.filter((c) => !c.resolved && c.comment.trim());
  if (!unresolved.length) return "";
  return unresolved
    .map((c) => {
      const loc = c.endLine && c.endLine !== c.line ? `${c.file}:${c.line}-${c.endLine}` : `${c.file}:${c.line}`;
      const snippet = c.snippet ? `\n> \`${c.snippet.trim().slice(0, 140)}\`` : "";
      return `- [Review @ ${loc}] ${c.comment.trim()}${snippet}`;
    })
    .join("\n");
}

export interface HandoffBriefInput {
  roleId: string;
  roleName: string;
  sessionId: string;
  events: readonly StoredEvent[];
  fromRuntime: string;
  toRuntime: string;
  toModel?: string;
  toInstanceId?: string;
  diffStat?: string;
  reviewComments?: ReviewComment[];
  focus?: string;
}

export interface HandoffBriefResult {
  brief: string;
  fromRuntime: string;
  toRuntime: string;
  coveredUpToEventId: number;
  pendingCommentsCount: number;
}

/**
 * Generates a structured Handoff Brief when switching providers, accounts, or models mid-thread,
 * preserving initial intent, active todos/plans, git diff state, and unresolved review comments.
 */
export class HandoffCompactor {
  buildBrief(input: HandoffBriefInput): HandoffBriefResult {
    const users = input.events.filter((e): e is Extract<StoredEvent, { type: "user" }> => e.type === "user");
    const assistants = input.events.filter((e): e is Extract<StoredEvent, { type: "assistant" }> => e.type === "assistant");
    const latestTodo = [...input.events].reverse().find((e): e is Extract<StoredEvent, { type: "todo" }> => e.type === "todo");
    const latestPlan = [...input.events].reverse().find((e): e is Extract<StoredEvent, { type: "plan" }> => e.type === "plan");

    const goal = users[0]?.text?.trim().slice(0, 500) || "(未记录初始目标)";
    const recentUsers = users.slice(-2).map((u) => `- 用户: ${u.text.trim().slice(0, 260)}`);
    const lastAssistant = assistants.at(-1)?.text?.trim().slice(0, 650) || "";
    const todos = (latestTodo?.items ?? [])
      .slice(0, 10)
      .map((t) => `- [${t.status}] ${t.text}`);
    const serializedComments = serializeReviewComments(input.reviewComments ?? []);

    const sections: string[] = [
      `## [Crane Handoff Brief · 跨模型/账号无缝交接]`,
      `- 源运行环境: \`${input.fromRuntime}\` -> 目标运行环境: \`${input.toRuntime}\`${input.toModel ? ` (model: \`${input.toModel}\`)` : ""}${input.toInstanceId ? ` [instance: ${input.toInstanceId}]` : ""}`,
      `- 会话: \`${input.roleId}/${input.sessionId}\` (${input.roleName})`,
      input.focus ? `- 用户本次补充聚焦: ${input.focus}` : "",
      `\n### 1. 原始核心目标\n${goal}`,
      latestPlan ? `\n### 2. 当前方案状态 (${latestPlan.status})\n${latestPlan.plan.slice(0, 500)}` : "",
      todos.length ? `\n### 3. 任务清单\n${todos.join("\n")}` : "",
      input.diffStat?.trim() ? `\n### 4. 当前工作区改动摘要 (git diff --stat)\n\`\`\`\n${input.diffStat.trim().slice(0, 800)}\n\`\`\`` : "",
      serializedComments ? `\n### 5. 待处理行级代码审阅批注\n${serializedComments}` : "",
      recentUsers.length ? `\n### 6. 最近上下文\n${recentUsers.join("\n")}` : "",
      lastAssistant ? `\n### 7. 上一模型最终输出摘录\n${lastAssistant}` : "",
    ].filter(Boolean);

    // LV-C13: a session with nothing said and no open review comment has nothing to hand over — no 「(未记录初始目标)」 brief
    const empty = !users.length && !assistants.length && !serializedComments;
    const brief = empty ? "" : sections.join("\n").slice(0, 3800);
    const lastId = input.events.at(-1)?.id ?? 0;
    return {
      brief,
      fromRuntime: input.fromRuntime,
      toRuntime: input.toRuntime,
      coveredUpToEventId: lastId,
      pendingCommentsCount: (input.reviewComments ?? []).filter((c) => !c.resolved).length,
    };
  }
}
