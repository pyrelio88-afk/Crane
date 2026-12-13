import React, { useEffect, useRef, useState } from "react";
import { ArrowDown, BookmarkPlus, Check, ChevronRight, GitPullRequest, Network, FileCheck, FoldVertical, GitBranch, Image, ListChecks, Undo2, X, GitCommitVertical } from "../../components/Icons.tsx";
import { apiFetch, getStoredToken } from "../../lib/api.ts";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { CopyReplyButton } from "../../components/VoiceCaretButton.tsx";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import { StreamingMessage, useDeterministicScroll } from "../../stream/StreamingMessage.tsx";
import type { ThreadSummaryItem } from "./types.ts";
import { TurnReviewBadge } from "./TurnReviewBadge.tsx";
import { useThreadWindow } from "./thread-window.ts";

export interface SessionEventRecord {
  id: number;
  type: string;
  ts?: number;
  turn?: number;
  text?: string;
  reasoning?: string;
  call?: { id: string; name: string; args?: Record<string, unknown> };
  callId?: string;
  name?: string;
  ok?: boolean;
  output?: string;
  fromRuntime?: string;
  toRuntime?: string;
  toModel?: string;
  brief?: string;
  plan?: string;
  status?: string;
  items?: Array<{ id: string; text: string; status: string }>;
  providerLabel?: string;
  providerInstanceId?: string;
  accountLabel?: string;
  accountId?: string;
  model?: string;
  images?: string[];
  liveTurnId?: string;
  stableTurnId?: string;
}

interface Checkpoint { id: string; label: string; treeSha: string; createdAt: number }
interface Preview { id: string; label: string; patch: string; currentTreeSha?: string; truncated?: boolean; previousTurn?: boolean }
interface CheckpointList { checkpoints: Checkpoint[]; previousTurn?: Checkpoint }

const CODE_STARTER_PROMPTS = [
  { prompt: "审阅当前改动并指出潜在隐患", Icon: GitPullRequest },
  { prompt: "排查并修复失败的单元测试", Icon: FileCheck },
  { prompt: "梳理核心模块结构与关键入口", Icon: Network },
  { prompt: "列出发布前验收清单", Icon: ListChecks },
] as const;

export function AgentThreadView({ thread, events, projectName, actionButtons, branchBar, gitActions, running, onCheckpointCaptured, locateEventId, onLocated, onPickStarter }: {
  thread: ThreadSummaryItem;
  /** R17.6: BranchToolbar under the title (replaces the plain project · branch line). */
  branchBar?: React.ReactNode;
  /** R17.6: GitActionsControl at the right of the top bar. */
  gitActions?: React.ReactNode;
  events: SessionEventRecord[];
  projectName?: string;
  actionButtons?: React.ReactNode;
  running: boolean;
  onCheckpointCaptured?: () => void;
  locateEventId?: string | number | null;
  onLocated?: () => void;
  onPickStarter?: (prompt: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[] | null>(null);
  const [previousTurn, setPreviousTurn] = useState<Checkpoint | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [notice, setNotice] = useState("");
  const [undoRestore, setUndoRestore] = useState<{ checkpointId: string; label: string; expectedTree: string } | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const checkpointPending = useRef(false);

  useEffect(() => {
    if (!notice) return;
    if (undoRestore) return;
    const t = setTimeout(() => setNotice(""), 8000);
    return () => clearTimeout(t);
  }, [notice, undoRestore]);

  useEffect(() => {
    if (!savedFlash) return;
    const t = setTimeout(() => setSavedFlash(false), 1800);
    return () => clearTimeout(t);
  }, [savedFlash]);
  const path = `/api/worktrees/${encodeURIComponent(thread.key)}/checkpoints`;
  const results = new Map(events.filter((event) => event.type === "tool_result" && event.callId).map((event) => [event.callId, event]));
  const calls = new Set(events.filter((event) => event.type === "tool_call" && event.call).map((event) => event.call?.id));
  // iter-1203 · 审查器: the final reply of every finished turn (a `done` in the same turn) carries the review badge.
  const finishedTurns = new Set(events.filter((event) => event.type === "done" && typeof event.turn === "number").map((event) => event.turn));
  const reviewedReply = new Map<number, number>();
  for (const event of events) if (event.type === "assistant" && event.text?.trim() && typeof event.turn === "number" && finishedTurns.has(event.turn)) reviewedReply.set(event.turn, event.id);
  const visible = events.filter((event) => {
    if (event.type === "tool_result") return !calls.has(event.callId);
    if (event.type === "assistant") return Boolean(event.liveTurnId || event.text?.trim() || event.reasoning?.trim());
    return ["user", "handoff_compacted", "tool_call", "error", "plan", "todo"].includes(event.type);
  });
  const starting = !visible.length;
  const title = thread.title || "新线程";
  const { showToBottom, scrollToBottom } = useDeterministicScroll(
    scrollRef,
    `${thread.key}:${visible.at(-1)?.id}:${visible.length}`,
    { scrollKey: `code:${thread.key}`, targetEventId: locateEventId, onLocated },
  );
  const { shown, hidden, showEarlier } = useThreadWindow(thread.key, visible, scrollRef, locateEventId);

  async function checkpointAction(action: () => Promise<void>) {
    if (checkpointPending.current) return;
    checkpointPending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); } catch (problem) {
      setError(problem instanceof Error ? problem.message : "检查点操作失败");
    } finally {
      checkpointPending.current = false;
      setBusy(false);
    }
  }

  async function refreshCheckpoints() {
    const result = await apiFetch<CheckpointList>(path, { signal: AbortSignal.timeout(10_000) });
    setCheckpoints(result?.checkpoints ?? []);
    setPreviousTurn(result?.previousTurn ?? null);
  }

  async function previewCheckpoint(point: Checkpoint, isPreviousTurn = false) {
    setPreview(null);
    const diff = await apiFetch<Omit<Preview, "id" | "label">>(`${path}/${encodeURIComponent(point.id)}/diff`, {
      signal: AbortSignal.timeout(15_000),
    });
    setPreview({ ...diff, id: point.id, label: point.label, previousTurn: isPreviousTurn });
  }

  return (
    <div className="crane-thread-surface relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} tabIndex={-1} className="crane-thread-scroll crane-stream-log flex-1 outline-none" data-starting={starting}>
      <header className="crane-thread-toolbar" aria-label="线程工具栏">
        <div className="crane-thread-heading min-w-0 flex-1">
          {!starting && <h1 className="crane-thread-title truncate" title={thread.title}>{title}</h1>}
          {branchBar ?? ((projectName || thread.worktree) && <div className="flex items-center gap-2 truncate text-[12px] text-[var(--fg-2)]" title={thread.worktree?.worktreePath}>
            {projectName}
            {thread.worktree && <span className="inline-flex items-center gap-1 truncate">
              {thread.worktree.branch !== "local" && <><GitBranch />{thread.worktree.branch} · </>}
              {thread.worktree.mode === "local" ? "本地" : "Worktree"}
            </span>}
          </div>)}
        </div>
        {gitActions}
        <div className="crane-toolbar-group" role="group" aria-label="检查点工具">
        <IconButton tooltip="保存检查点" aria-label="保存检查点" disabled={busy || running}
          onClick={() => void checkpointAction(async () => {
            await apiFetch(path, { method: "POST", body: JSON.stringify({ label: `检查点 ${new Date().toLocaleTimeString()}` }) });
            setSavedFlash(true);
            setNotice("已保存检查点");
            if (checkpoints) await refreshCheckpoints();
            onCheckpointCaptured?.();
          })}>
          {savedFlash ? <span className="crane-icon-swap"><Check className="text-[var(--ok)]" /></span> : <BookmarkPlus />}
        </IconButton>
        <IconButton tooltip="检查点" aria-label="检查点" aria-pressed={checkpoints !== null} disabled={busy}
          onClick={() => {
            if (checkpoints) { setCheckpoints(null); setPreview(null); }
            else void checkpointAction(refreshCheckpoints);
          }}><GitCommitVertical /></IconButton>
        </div>
        <div className="crane-toolbar-group" role="group" aria-label="工作区工具">{actionButtons}</div>
      </header>
      {(error || notice || undoRestore) && (
        <div className="space-y-1 px-4 pt-2">
          <InlineBanner
            tone={error ? "error" : "success"}
            message={error || notice}
            onDismiss={() => { setError(""); setNotice(""); setUndoRestore(null); }}
            dense
          />
          {undoRestore && (
            <div className="flex items-center justify-end gap-2 px-1 text-xs">
              <button
                type="button"
                disabled={busy || running}
                className="font-medium text-[var(--accent)] hover:underline disabled:opacity-50"
                onClick={() => void checkpointAction(async () => {
                  await apiFetch(`${path}/restore`, {
                    method: "POST",
                    signal: AbortSignal.timeout(15_000),
                    body: JSON.stringify({ checkpointId: undoRestore.checkpointId, expectedTree: undoRestore.expectedTree }),
                  });
                  setUndoRestore(null);
                  setNotice(`已撤销对「${undoRestore.label}」的恢复`);
                  onCheckpointCaptured?.();
                })}
              >
                撤销恢复
              </button>
            </div>
          )}
        </div>
      )}
      {checkpoints && <section aria-label="检查点" className="shrink-0 bg-[var(--bg)] px-5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          {previousTurn && <Button disabled={busy || running}
            size="sm"
            onClick={() => void checkpointAction(() => previewCheckpoint(previousTurn, true))}>
            <Undo2 aria-hidden />回滚上一轮文件改动
          </Button>}
          {checkpoints.length === 0 && <span className="text-xs text-[var(--fg-2)]">暂无检查点</span>}
          {checkpoints.map((point) => <Button key={point.id} disabled={busy}
            size="sm"
            onClick={() => void checkpointAction(() => previewCheckpoint(point))}>{point.label}</Button>)}
        </div>
        {preview && <div className="mt-3 space-y-2.5 pt-2">
          <div className="flex items-center gap-2 text-xs">
            <span className="flex-1 font-medium">{preview.previousTurn ? "回滚上一轮文件改动" : "恢复此检查点的变更"}</span>
            <IconButton aria-label="关闭差异预览" onClick={() => setPreview(null)}><X /></IconButton>
          </div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-[var(--radius-sm)] bg-[var(--surface)] p-3 text-[11px]">{preview.patch || "没有文件差异"}</pre>
          {preview.truncated && <p className="text-[11px] text-[var(--fg-2)]">差异预览已截断</p>}
          <Button disabled={busy || running || !preview.currentTreeSha} variant="primary" size="sm" className="mt-2"
            onClick={() => void checkpointAction(async () => {
              const targetLabel = preview.label;
              const res = await apiFetch<{ undoCheckpoint?: { id: string }; restoredTreeSha?: string }>(`${path}/restore`, {
                method: "POST",
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({ checkpointId: preview.id, expectedTree: preview.currentTreeSha }),
              });
              setNotice(`已恢复 ${targetLabel}`);
              setUndoRestore(res?.undoCheckpoint?.id && res.restoredTreeSha
                ? { checkpointId: res.undoCheckpoint.id, label: targetLabel, expectedTree: res.restoredTreeSha }
                : null);
              setPreview(null);
              await refreshCheckpoints();
              onCheckpointCaptured?.();
            })}>确认恢复</Button>
        </div>}
      </section>}
        <div className="crane-transcript mx-auto max-w-[760px] space-y-6">
          {starting && <div className="crane-empty-hero">
            <h1 className="crane-empty-title" title={title}>{title === "新线程" ? "想做什么改动？" : title}</h1>
            <div className="crane-starter-chips" role="group" aria-label="填入开发指令">
              {CODE_STARTER_PROMPTS.map(({ prompt, Icon }) => (
                <button
                  key={prompt}
                  type="button"
                  className="crane-starter-chip"
                  onClick={() => onPickStarter?.(prompt)}
                >
                  <Icon aria-hidden />{prompt}
                </button>
              ))}
            </div>
          </div>}
          {hidden > 0 && <div className="flex justify-center"><Button variant="ghost" size="sm" onClick={showEarlier}>显示更早的 {hidden} 条</Button></div>}
          {shown.map((event, index) => {
            const turnKey = event.liveTurnId || event.stableTurnId || `${thread.key}:${event.id}`;
            const key = event.liveTurnId || event.stableTurnId || event.id || hidden + index;
            const eventIdAttr = event.id > 0 ? String(event.id) : undefined;
            const perfCls = index < shown.length - 8 ? "crane-msg-row-offscreen" : "";
            if (event.type === "user") {
              return <div key={key} data-event-id={eventIdAttr} className={`flex justify-end ${perfCls}`}><div className="crane-user-bubble max-w-[85%] rounded-[var(--radius-lg)] bg-[var(--surface-2)] px-5 py-3 text-[1rem] leading-relaxed">
                {event.images?.length ? <div className="mb-2 flex flex-wrap gap-2">{event.images.map((path) => <ThreadImage key={path} thread={thread} path={path} />)}</div> : null}
                <p className="whitespace-pre-wrap break-words">{event.text}</p>
              </div></div>;
            }
            if (event.type === "tool_call" || event.type === "tool_result") {
              const result = event.type === "tool_call" ? results.get(event.call?.id) : event;
              const argument = event.call?.args;
              const name = event.call?.name ?? event.name ?? "工具";
              const target = argument?.path ?? argument?.file ?? argument?.command;
              return <details key={key} data-event-id={eventIdAttr} className={`crane-tool-card group min-w-0 text-xs text-[var(--fg-2)] ${perfCls}`}>
                <summary className="flex cursor-pointer select-none list-none items-center gap-2">
                  <ChevronRight className="shrink-0 transition-transform group-open:rotate-90" />
                  <span className="min-w-0 truncate font-medium text-[var(--fg)]" title={name}>{name}</span>
                  {typeof target === "string" && <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{target}</span>}
                  {result?.ok ? <span className="sr-only">完成</span> : <span className="crane-tool-state ml-auto shrink-0" data-state={result ? "fail" : "run"}>{result ? "失败" : "执行中"}</span>}
                </summary>
                {result?.output && <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap break-words pl-6 font-mono text-[11px]">{result.output.slice(0, 8000)}</pre>}
              </details>;
            }
            if (event.type === "plan" || event.type === "todo" || event.type === "handoff_compacted") {
              const Icon = event.type === "handoff_compacted" ? FoldVertical : ListChecks;
              const heading = event.type === "handoff_compacted" ? `已切换 · ${event.toRuntime ?? ""}` : event.type === "todo" ? "任务清单" : "计划";
              return <details key={key} data-event-id={eventIdAttr} className={`crane-tool-card group text-xs ${perfCls}`}>
                <summary className="flex cursor-pointer list-none items-center gap-2 text-[var(--fg-2)]">
                  <ChevronRight className="shrink-0 transition-transform group-open:rotate-90" /><Icon />{heading}
                </summary>
                <div className="mt-3 space-y-1.5 whitespace-pre-wrap pl-6 text-[var(--fg)]">
                  {event.brief ?? event.plan}
                  {event.items?.map((item) => <div key={item.id} className="flex items-center gap-1.5"><FileCheck /><span>{item.text}</span><span className="text-[var(--fg-3)]">{item.status}</span></div>)}
                </div>
              </details>;
            }
            if (event.type === "error") return <div key={key} data-event-id={eventIdAttr}><InlineBanner tone="error" message={event.text} /></div>;
            const account = [event.providerLabel, event.accountLabel ?? event.providerInstanceId ?? event.accountId, event.model].filter(Boolean).join(" · ");
            return <article key={turnKey} data-event-id={eventIdAttr} title={account || undefined} className={`min-w-0 space-y-1 px-1 py-1 text-[1.035rem] leading-relaxed ${perfCls}`}>
              <StreamingMessage turnId={turnKey} staticText={event.text} staticReasoning={event.reasoning} streaming={Boolean(event.liveTurnId)} />
              {!event.liveTurnId && event.text && (
                <div className="crane-msg-toolbar flex items-center justify-end gap-2 pb-1">
                  {typeof event.turn === "number" && reviewedReply.get(event.turn) === event.id
                    && <TurnReviewBadge roleId={thread.roleId} sessionId={thread.sessionId} turn={event.turn} />}
                  <CopyReplyButton text={event.text} />
                </div>
              )}
            </article>;
          })}
        </div>
      </div>
      {showToBottom && <button type="button" onClick={scrollToBottom} aria-label="回到最新" title="回到最新" className="crane-fab absolute bottom-3 right-5"><ArrowDown /></button>}
    </div>
  );
}

function ThreadImage({ thread, path }: { thread: ThreadSummaryItem; path: string }) {
  const [source, setSource] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let blobUrl = "";
    const query = new URLSearchParams({ session: thread.sessionId, path, raw: "1" });
    void fetch(`/api/roles/${encodeURIComponent(thread.roleId)}/files?${query}`, { signal: controller.signal, headers: { authorization: `Bearer ${getStoredToken()}` } })
      .then((response) => {
        if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) throw new Error();
        return response.blob();
      }).then((blob) => {
        if (!controller.signal.aborted) { blobUrl = URL.createObjectURL(blob); setSource(blobUrl); }
      }).catch(() => {});
    return () => { controller.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [thread.roleId, thread.sessionId, path]);
  return source
    ? <a href={source} target="_blank" rel="noreferrer" title={path}><img src={source} alt={path.split("/").at(-1)} className="h-16 max-w-40 rounded-[var(--radius-sm)] object-cover" /></a>
    : <span className="flex items-center gap-1 text-xs"><Image />{path.split("/").at(-1)}</span>;
}
