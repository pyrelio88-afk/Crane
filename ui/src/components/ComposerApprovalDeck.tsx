import React, { useEffect, useState } from "react";
import { Check, CheckCheck, ChevronRight, ShieldAlert, X } from "./Icons.tsx";
import { apiFetch } from "../lib/api.ts";
import { tactileAudio } from "../lib/audio.ts";
import { useAppStore, type PendingApprovalItem } from "../store/app-store.ts";
import { ConfirmActionButton, InlineBanner } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";

const RISK_STYLE: Record<PendingApprovalItem["risk"], { label: string; cls: string }> = {
  read: { label: "只读", cls: "bg-[var(--cr-fill)] text-[var(--fg-2)]" },
  write: { label: "写入文件", cls: "bg-[var(--cr-fill)] text-[var(--fg-2)]" },
  exec: { label: "命令执行", cls: "bg-[var(--cr-fill)] text-[var(--fg)]" },
  net: { label: "网络访问", cls: "bg-[var(--cr-fill)] text-[var(--fg-2)]" },
};

/**
 * FlowDown-inspired non-modal inline approval deck docked directly above the Composer.
 * Users can continue scrolling, reading, and copying earlier messages while deciding.
 */
export function ComposerApprovalDeck({
  scopeFilter,
  onResolved,
}: {
  scopeFilter?: { roleId?: string; botId?: string; sessionId?: string; sessionIds?: string[] };
  onResolved?: (requestId: string, allowed: boolean) => void;
}) {
  const approvals = useAppStore((s) => s.approvals);
  const setApprovals = useAppStore((s) => s.setApprovals);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [argsOpen, setArgsOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState<string | null>(null);

  const withinScope = (item: PendingApprovalItem) => {
    if (scopeFilter?.roleId && item.roleId !== scopeFilter.roleId) return false;
    if (scopeFilter?.botId && item.botId !== scopeFilter.botId) return false;
    if (scopeFilter?.sessionId && item.sessionId !== scopeFilter.sessionId) return false;
    if (scopeFilter?.sessionIds && !scopeFilter.sessionIds.includes(item.sessionId)) return false;
    return true;
  };
  const scoped = approvals.filter(withinScope);

  const current = scoped[0];
  const currentRequestId = current?.requestId ?? null;

  useEffect(() => {
    setArgsOpen(false);
    setFeedback("");
    setError(null);
  }, [currentRequestId]);

  if (!current) return null;

  const riskMeta = RISK_STYLE[current.risk] ?? RISK_STYLE.exec;

  const decide = async (allow: boolean, scope: "once" | "session" | "always") => {
    if (busyId) return;
    setBusyId(current.requestId);
    setError(null);
    try {
      await apiFetch(`/api/approvals/${encodeURIComponent(current.requestId)}`, {
        method: "POST",
        body: JSON.stringify({
          allow,
          scope,
          ...(!allow && feedback.trim() ? { feedback: feedback.trim() } : {}),
        }),
      });
      tactileAudio.play(allow ? "approve" : "error");
      const nextAll = useAppStore.getState().approvals.filter((a) => a.requestId !== current.requestId);
      setApprovals(nextAll);
      setFeedback("");
      setArgsOpen(false);
      onResolved?.(current.requestId, allow);

      if (!nextAll.some(withinScope)) {
        const ret = useAppStore.getState().approvalReturnEl;
        useAppStore.getState().setApprovalReturnEl(null);
        queueMicrotask(() => {
          if (ret?.isConnected) ret.focus();
          else {
            const composer = document.querySelector<HTMLElement>('textarea[aria-label="开发指令"], textarea[aria-label="Bot 消息"], textarea');
            composer?.focus();
          }
        });
      }
    } catch (err: any) {
      setError(err?.message || "审批提交失败");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      role="region"
      aria-label="工具执行就地审批"
      className="crane-spring mb-2 rounded-[var(--radius-lg)] border border-[var(--line-2)] bg-[var(--panel)] p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <ShieldAlert className="shrink-0 text-[var(--warn)]" />
          <span className="font-mono text-xs font-semibold text-[var(--fg)]">{current.call.name}</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${riskMeta.cls}`}>{riskMeta.label}</span>
          {scoped.length > 1 && (
            <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--fg-2)] tabular-nums">
              队列 {scoped.length} 项
            </span>
          )}
        </div>
        <button
          type="button"
          aria-expanded={argsOpen}
          onClick={() => setArgsOpen((v) => !v)}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-[var(--fg-2)] hover:bg-[var(--surface-2)]"
        >
          <ChevronRight className={`shrink-0 transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)] ${argsOpen ? "rotate-90" : ""}`} />
          <span>查看参数</span>
        </button>
      </div>

      {(current.modelReason || current.reason) && (
        <div className="mt-2.5 space-y-1 text-xs text-[var(--fg-2)]">
          {current.modelReason && (
            <div className="text-[var(--fg)]">
              <span className="font-medium text-[var(--fg)]">AI 说明：</span>
              <span>{current.modelReason}</span>
            </div>
          )}
          {current.reason && current.reason !== current.modelReason && (
            <div className="mt-0.5 text-[11px] text-[var(--fg-3)]">策略依据：{current.reason}</div>
          )}
        </div>
      )}

      {current.plan && (
        <pre className="mt-3 max-h-28 overflow-auto rounded-[var(--radius-sm)] bg-[var(--surface-2)] p-3 font-mono text-[11px] text-[var(--fg)]">
          {current.plan}
        </pre>
      )}

      <div className="crane-collapse" data-open={argsOpen}>
        <div className="min-h-0">
          <pre className="crane-code-pre mt-3 max-h-36 rounded-[var(--radius-sm)] p-3.5 text-[11px]">
            {JSON.stringify(current.call.args, null, 2)}
          </pre>
        </div>
      </div>

      <InlineBanner tone="error" message={error} onDismiss={() => setError(null)} dense className="mt-3" />

      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3">
        <input
          type="text"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          placeholder="可选：拒绝时告诉 Agent 原因或修正建议…"
          className="crane-field h-8 min-w-[min(180px,100%)] flex-1"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={busyId !== null}
            onClick={() => decide(false, "once")}
            size="sm" className="text-[var(--err)]"
          >
            <X />
            <span>拒绝</span>
          </Button>
          <ConfirmActionButton
            ariaLabel={`始终允许 ${current.call.name}`}
            title={`将 ${current.call.name} 设为始终允许`}
            confirmLabel={`确认始终允许 ${current.call.name}`}
            disabled={busyId !== null}
            look={{ variant: "secondary", size: "sm" }}
            confirmLook={{ variant: "primary", size: "sm" }}
            onConfirm={() => decide(true, "always")}
          >
            <CheckCheck />
            <span>始终允许</span>
          </ConfirmActionButton>
          <Button
            disabled={busyId !== null}
            onClick={() => decide(true, "session")}
            size="sm"
          >
            <span>本会话允许</span>
          </Button>
          <Button
            disabled={busyId !== null}
            onClick={() => decide(true, "once")}
            variant="primary" size="sm"
          >
            <Check />
            <span>允许一次</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
