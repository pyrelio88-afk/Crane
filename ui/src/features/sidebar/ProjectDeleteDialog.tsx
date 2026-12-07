/*
 * iter-1203 (user, 2026-12-04): deleting a project deletes the sessions in it too — every session with members, its Code
 * sessions and Bot conversations go to the server's 回收区 (DELETE /api/projects/:id); nothing is destroyed. The confirm
 * says how many go with it (GET /api/projects/:id/contents, the server's own count), and the toast after it offers
 * 恢复 (POST /api/projects/:id/restore: the project and its sessions come back filed under it).
 */
import { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { Button } from "../../components/ui/Button.tsx";

export interface ProjectToDelete { id: string; name: string }

const message = (problem: unknown) => problem instanceof Error ? problem.message : "未知错误";

/** The 「将同时删除项目内的 N 个会话（可在回收区恢复）」 line; null while the count is loading. */
export function cascadeLine(count: number | null): string {
  if (count === null) return "正在统计项目内的会话…";
  return count > 0 ? `将同时删除项目内的 ${count} 个会话（可在回收区恢复）。` : "项目内没有会话。";
}

export function ProjectDeleteDialog({ project, onClose }: { project: ProjectToDelete | null; onClose: () => void }) {
  const [count, setCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setCount(null); setError("");
    if (!project) return;
    let live = true;
    apiFetch<{ count: number }>(`/api/projects/${encodeURIComponent(project.id)}/contents`)
      .then((r) => { if (live) setCount(r.count); })
      .catch((problem: unknown) => { if (live) setError(`无法统计项目内的会话：${message(problem)}`); });
    return () => { live = false; };
  }, [project]);

  const confirm = async () => {
    if (!project) return;
    setBusy(true); setError("");
    const path = `/api/projects/${encodeURIComponent(project.id)}`;
    try {
      const done = await apiFetch<{ deleted?: { rooms: number; sessions: number; botSessions: number } }>(path, { method: "DELETE" });
      const n = done.deleted ? done.deleted.rooms + done.deleted.sessions + done.deleted.botSessions : 0;
      const store = useAppStore.getState();
      store.refreshWorkspace();
      store.pushToast({ tone: "success", message: n ? `已删除项目「${project.name}」及其中 ${n} 个会话` : `已删除项目「${project.name}」`, actionLabel: "恢复", durationMs: 8000,
        onAction: () => void apiFetch(`${path}/restore`, { method: "POST" }).then(() => useAppStore.getState().refreshWorkspace())
          .catch((problem: unknown) => useAppStore.getState().pushToast({ tone: "error", message: `恢复失败：${message(problem)}` })) });
      onClose();
    } catch (problem) { setError(`删除失败：${message(problem)}`); }
    finally { setBusy(false); }
  };

  return <Dialog open={Boolean(project)} onClose={() => { if (!busy) onClose(); }} title="删除项目" maxWidth="max-w-sm" trackOverlay>
    <div className="grid gap-4" data-testid="project-delete-confirm">
      <p className="text-sm text-[var(--fg-2)]">确定删除项目「{project?.name}」吗？{cascadeLine(count)}</p>
      {error && <p className="text-sm text-[var(--cr-err)]" role="alert">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button data-autofocus disabled={busy} onClick={onClose}>取消</Button>
        <Button variant="danger" disabled={busy || count === null} onClick={() => void confirm()}>{busy ? "正在删除…" : "删除"}</Button>
      </div>
    </div>
  </Dialog>;
}
