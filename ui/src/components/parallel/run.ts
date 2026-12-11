import { ApiError, apiFetch, streamPostSSE } from "../../lib/api.ts";

export interface Role { id: string; name: string; model?: string }
export interface Task { role: Role; prompt: string; projectId?: string; projectName?: string }
export const labels = {
  creating: "创建中", running: "生成中", approval: "等待审批", stopping: "正在停止",
  done: "完成", cancelled: "已停止", error: "失败", unknown: "状态未确认",
};
export interface Result {
  task: Task;
  sessionId?: string;
  status: keyof typeof labels;
  output: string;
  error?: string;
  ttft?: number;
  total?: number;
  speed?: number;
  branch?: string;
  files?: string[];
  gitError?: boolean;
}
export function initial(task: Task): Result {
  return { task, status: "creating", output: "" };
}
type Update = (patch: Partial<Result>) => void;
const sessions = (task: Task) => `/api/roles/${encodeURIComponent(task.role.id)}/sessions`;

export async function stop(task: Task, id: string) {
  await apiFetch(`${sessions(task)}/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

export async function inspect(task: Task, id: string, update: Update) {
  const key = encodeURIComponent(`${task.role.id}/${id}`);
  try {
    const status = await apiFetch<{ git: boolean; branch: string; entries: { path: string }[] }>(
      `/api/worktrees/${key}/status`, { signal: AbortSignal.timeout(15000) });
    if (!status.git) throw new Error();
    update({ files: [...new Set(status.entries.map((entry) => entry.path))], branch: status.branch, gitError: false });
  } catch {
    update({ gitError: true, files: undefined });
  }
}

export function sharedFiles(results: Result[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const result of results) {
    for (const path of result.files ?? []) {
      if (seen.has(path)) shared.add(path);
      seen.add(path);
    }
  }
  return shared;
}

export async function run(task: Task, update: Update) {
  const started = performance.now();
  const elapsed = () => Math.max(1, Math.round(performance.now() - started));
  let id: string | undefined;
  let output = "";
  let ttft: number | undefined;
  let failure = "";
  let finished = false;
  const approvals = new Set<string>();
  try {
    const session = await apiFetch<{ id: string }>(sessions(task), {
      method: "POST",
      body: JSON.stringify({ greet: false, projectId: task.projectId, worktree: Boolean(task.projectId) }),
    });
    if (!session.id) throw new Error("未返回会话编号");
    id = session.id;
    update({ sessionId: id });
    await streamPostSSE(`${sessions(task)}/${encodeURIComponent(id)}/messages`, { text: task.prompt }, ({ data: ev }) => {
      if (finished || !ev) return;
      if (ev.type === "user") update({ status: "running" });
      if (ev.type === "approval" || ev.type === "approval_decision") {
        if (ev.type === "approval") approvals.add(ev.requestId);
        else approvals.delete(ev.requestId);
        update({ status: approvals.size ? "approval" : "running" });
      }
      if (ev.type === "error") failure = ev.text || "执行失败";
      if (ev.type === "delta" && typeof ev.text === "string" && ev.text) {
        ttft ??= elapsed();
        output = ev.snapshot ? ev.text : output + ev.text;
        update({ output, ttft });
      }
      if (ev.type !== "done") return;
      finished = true;
      const total = elapsed();
      if (ev.text) output = ev.text;
      if (output) ttft ??= total;
      const status = ev.status === "cancelled" ? "cancelled" : ev.status === "done" ? "done" : "error";
      const reason: Record<string, string> = { budget: "预算已用尽", interrupted: "任务中断", limit: "达到执行上限" };
      update({ status, total, ttft, output, speed: Number((Array.from(output).length * 1000 / total).toFixed(1)),
        error: status === "error" ? failure || reason[ev.status] || "执行失败" : undefined });
    });
    if (!finished) throw new Error(failure || "未收到结束确认");
  } catch (err) {
    if (!finished) {
      const message = err instanceof Error ? err.message : "请求失败";
      const uncertain = id && !(err instanceof ApiError && err.status < 500);
      update({ status: uncertain ? "unknown" : "error", total: elapsed(),
        error: uncertain ? `${message}。请打开会话核实，后台任务可能仍在运行。` : message });
    }
  }
  if (id && task.projectId) await inspect(task, id, update);
}
