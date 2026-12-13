import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/Button.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { ApiError, apiFetch } from "../../lib/api.ts";
import { sessionAttention } from "../../lib/attention.ts";
import { readWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { useAppStore } from "../../store/app-store.ts";
import type { ThreadSummaryItem } from "./types.ts";

type Receipt = { roleId: string; sessionId: string; revision: string };
type Preview = Receipt & { title: string; updated: number };
type Review = { target: ThreadSummaryItem; revision: string; expires: number };
const changed = "会话已变化，请关闭后重新核对。";
const draft = "这条会话还有草稿，请先保存或清空草稿。";
const hasDraft = (key: string) => Boolean(readWorkspacePreference(`crane_code_draft:${key}`, ""));
const same = (receipt: Receipt, row: ThreadSummaryItem) =>
  receipt?.roleId === row.roleId && receipt.sessionId === row.sessionId;

function failure(problem: unknown) {
  if (problem instanceof ApiError) {
    if (problem.status === 401) return "连接已失效，请重新连接后再核对。";
    if (problem.status === 404) return "找不到会话或当前版本不支持核对。请刷新列表或更新 Crane。";
    if (problem.status === 409) return "会话已变化、正在使用或核对已过期，未删除。请关闭后重新核对。";
  }
  return "结果未确认，请关闭后刷新列表核对。";
}

export function SessionRemoval({ target, live, duplicate, onRemoved, onClose }: {
  target: ThreadSummaryItem | null;
  live?: ThreadSummaryItem | null;
  duplicate: boolean;
  onRemoved?: (key: string) => void;
  onClose: () => void;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const path = target && `/api/roles/${encodeURIComponent(target.roleId)}/sessions/${encodeURIComponent(target.sessionId)}/removal`;
  const stale = target && (!live || live.title !== target.title || live.updated !== target.updated
    || live.projectId !== target.projectId || live.running || sessionAttention(live) === "needsYou");
  const ready = review && review.target === target && !stale && !error ? review : null;

  // Only opening the dialog requests a review. A list refresh must not replace it.
  useEffect(() => {
    if (!target || !path) return;
    if (hasDraft(target.key)) { setError(draft); return; }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const expires = performance.now() + 120_000;
    void apiFetch<Preview>(path, { signal }, "once-200").then(row => {
      if (controller.signal.aborted) return;
      if (!same(row, target) || typeof row.revision !== "string" || !/^[a-f0-9]{64}$/.test(row.revision)
        || (row.title === target.sessionId ? "新线程" : row.title) !== target.title
        || !Number.isFinite(row.updated) || !Number.isFinite(target.updated) || Math.abs(row.updated - target.updated) > 0.001) {
        setError(changed);
      } else setReview({ target, revision: row.revision, expires });
    }).catch(problem => { if (!controller.signal.aborted) setError(failure(problem)); });
    return () => controller.abort();
  }, [target, path]);

  useLayoutEffect(() => {
    if (stale && !busy && !error) setError(changed);
    if (error && !busy) cancel.current?.focus();
  }, [error, stale, busy]);

  function close() {
    if (inFlight.current) return;
    if (error) useAppStore.getState().refreshWorkspace();
    setError("");
    setReview(null);
    onClose();
  }

  async function confirm() {
    if (!target || !path || !ready || !onRemoved || inFlight.current) return;
    if (hasDraft(target.key)) { setError(draft); return; }
    if (performance.now() >= ready.expires) { setError("核对已过期，请关闭后重新选择。"); return; }
    inFlight.current = true;
    setBusy(true);
    try {
      const receipt = await apiFetch<Receipt & { ok: boolean }>(path, {
        method: "DELETE", headers: { "If-Match": `"${ready.revision}"` }, signal: AbortSignal.timeout(15_000),
      }, "once-200");
      if (receipt?.ok !== true || !same(receipt, target) || receipt.revision !== ready.revision) {
        setError("结果未确认，请关闭后刷新列表核对。");
        return;
      }
      onRemoved(target.key);
    } catch (problem) {
      setError(failure(problem));
      return;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
    close();
  }

  return <Dialog open={Boolean(target)} onClose={close} dismissible={!busy} title="删除会话" maxWidth="max-w-sm" trackOverlay>
    <div className="grid gap-3 text-sm [overflow-wrap:anywhere]" data-testid="thread-delete-confirm">
      <p>确定删除「<bdi>{target?.title || "新线程"}</bdi>」吗？</p>
      {duplicate && <p><bdi>{target?.key}</bdi></p>}
      <p className="text-[var(--fg-2)]">本机保留副本，但不能在 Crane 内恢复。</p>
      {error ? <p role="alert" className="text-[var(--err)]">{error}</p> : !ready && !busy && <p role="status">正在核对会话…</p>}
      <div className="flex justify-end gap-2">
        <Button ref={cancel} data-autofocus disabled={busy} onClick={close}>{error ? "关闭" : "取消"}</Button>
        {!error && <Button variant="danger" disabled={!ready || !onRemoved || busy}
          onClick={e => { if (e.detail <= 1) void confirm(); }}>{busy ? "正在删除…" : "删除"}</Button>}
      </div>
    </div>
  </Dialog>;
}
