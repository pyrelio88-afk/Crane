import React, { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ExternalLink, FileCode, GitCommit, GitCompare, GitPullRequest, MessageSquarePlus, Plus, RefreshCw, Undo2, X, SquareTerminal } from "../../components/Icons.tsx";
import { apiFetch, connectTicketSSE } from "../../lib/api.ts";
import { paneIds } from "../../lib/layout.ts";
import { newId } from "../../lib/ids.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { useAppStore } from "../../store/app-store.ts";
import { ConfirmActionButton, InlineBanner } from "../../components/InlineFeedback.tsx";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import { readDiff } from "./read-diff.ts";
import { DiffFileTree, type DiffTreeFile } from "./DiffFileTree.tsx";
import type { TerminalOutputLine } from "./TerminalOutput.tsx";
import { pruneExitedTerminals, stableTerminalNumbers } from "../../lib/terminal-chips.ts";
import { useTerminalTypeAhead } from "./terminal-keys.ts";
import { middleEllipsisPath } from "../../lib/path-ellipsis.ts";
import type { ParsedDiffFile, ReviewCommentItem, ThreadSummaryItem } from "./types.ts";
const TerminalOutput = lazy(() => import("./TerminalOutput.tsx"));
type WorkbenchCheck = { id: number; name?: string; ok?: boolean; output?: string };
type GitChange =
  | { action: "stage" | "unstage" | "discard"; target: { path: string } | { patch: string } }
  | { action: "commit"; target: { message: string; amend: boolean } }
  | { action: "push"; target: Record<string, never> };
const pendingLabel = {
  stage: "正在暂存", unstage: "正在取消暂存", discard: "正在丢弃改动", commit: "正在提交", push: "正在推送",
};

function checkRow(check: WorkbenchCheck) {
  const status = check.ok === true ? "" : check.ok === false ? "失败 · " : "结果待确认 · ";
  return <details key={check.id}>
    <summary className={`cursor-pointer break-all py-1 ${check.ok === false ? "text-[var(--err)]" : "text-[var(--fg-2)]"}`}>
      {status}{check.name || `检查 #${check.id}`}
    </summary>
    <pre className="max-h-36 overflow-auto whitespace-pre-wrap">{check.output || "无输出"}</pre>
  </details>;
}

type TerminalSummary = { id: string; running: boolean; cwd?: string };
interface GitStatus {
  git?: boolean;
  branch?: string;
  entries?: Array<{ path: string; staged?: boolean; unstaged?: boolean }>;
}

export function AgentWorkbench({
  thread,
  activeTab,
  onChangeTab,
  onAddReviewComment,
  onIssueThreadCreated,
  terminalDock = false,
  onClose,
  checks = [],
  asideRef,
  drawerOpen,
  embedded = false,
}: {
  thread: ThreadSummaryItem | null;
  activeTab: "diff" | "forge" | "terminal";
  onChangeTab: (t: "diff" | "forge" | "terminal") => void;
  onAddReviewComment: (comment: ReviewCommentItem) => void;
  onIssueThreadCreated?: (created: any) => void;
  terminalDock?: boolean;
  onClose?: () => void;
  checks?: WorkbenchCheck[];
  asideRef?: React.RefObject<HTMLElement | null>;
  drawerOpen?: "true" | "false";
  /** R17.6: rendered inside CodeSidePanel's tool tab (no own aside, no own header). */
  embedded?: boolean;
}) {
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [diffFiles, setDiffFiles] = useState<ParsedDiffFile[]>([]);
  const [stagedFiles, setStagedFiles] = useState<ParsedDiffFile[]>([]);
  const [selectedDiff, setSelectedDiff] = useState("");
  const [patchSide, setPatchSide] = useState<"staged" | "unstaged">("unstaged");
  const [gitPending, setGitPending] = useState<GitChange["action"] | null>(null);
  const gitMutation = useRef(false);
  const [gitLoad, setGitLoad] = useState<"loading" | "ready" | "error">("loading");
  const gitRequest = useRef<AbortController | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [amend, setAmend] = useState(false);
  const commentOpener = useRef<HTMLButtonElement>(null);
  const commentInput = useRef<HTMLInputElement>(null);
  const [commentTarget, setCommentTarget] = useState<{
    file: string; line: number; snippet: string; staged: boolean; hunk: number; row: number;
  } | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  useLayoutEffect(() => {
    if (!commentTarget) return;
    const input = commentInput.current;
    input?.focus({ preventScroll: true });
    input?.form?.scrollIntoView?.({ block: "nearest" });
  }, [commentTarget]);

  // Forge / Issues
  const [prs, setPrs] = useState<any[]>([]);
  const [remoteInfo, setRemoteInfo] = useState<any>(null);
  const [issues, setIssues] = useState<any[]>([]);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");

  const workspaceRevision = useAppStore((s) => s.workspaceRevision);
  // Terminal & Ports
  const [termList, setTermList] = useState<TerminalSummary[]>([]);
  const termNumbers = useMemo(() => thread ? stableTerminalNumbers(thread.key, termList.map((item) => item.id)) : {}, [thread?.key, termList]);
  const [termId, setTermId] = useState<string | null>(null);
  // Output is tagged with the terminal it came from: switching chips must never paint the previous
  // terminal's buffer into the newly selected one (round-5 ghost-buffer bug).
  const [termBuffer, setTermBuffer] = useState<{ id: string | null; lines: TerminalOutputLine[] }>({ id: null, lines: [] });
  const termLines = useMemo(() => (termBuffer.id === termId ? termBuffer.lines : []), [termBuffer, termId]);
  const [termStatus, setTermStatus] = useState<"connecting" | "open" | "closed">("connecting");
  const [termRunning, setTermRunning] = useState<boolean | null>(null);
  const [termLoadError, setTermLoadError] = useState<string | null>(null);
  const [termAttempt, setTermAttempt] = useState(0);
  const [commandPending, setCommandPending] = useState(false);
  const pendingCommand = useRef(false);
  const pendingTerminal = useRef(false);
  const [terminalCreating, setTerminalCreating] = useState(false);
  const [termCmd, setTermCmd] = useState("");
  const { inputRef: termCmdInput, onTypeAhead: termTypeAhead } = useTerminalTypeAhead(setTermCmd);
  const [ports, setPorts] = useState<Array<{ port: number; pid: number | null; url: string }>>([]);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [jumpSnippet, setJumpSnippet] = useState<{ path: string; line: number; content: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const threadKey = thread?.key;
  const refreshGit = useCallback(async () => {
    if (!threadKey) return;
    gitRequest.current?.abort();
    const request = new AbortController();
    gitRequest.current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    setGitLoad("loading");
    try {
      const [st, df, cached] = await Promise.all([
        apiFetch<GitStatus>(`/api/worktrees/${encodeURIComponent(threadKey)}/status`, { signal }),
        apiFetch<{ rawDiff: string }>(`/api/worktrees/${encodeURIComponent(threadKey)}/diff`, { signal }),
        apiFetch<{ rawDiff: string }>(`/api/worktrees/${encodeURIComponent(threadKey)}/diff?staged=1`, { signal }),
      ]);
      const [parsed, staged] = await Promise.all([
        readDiff(df?.rawDiff ?? "", signal),
        readDiff(cached?.rawDiff ?? "", signal),
      ]);
      signal.throwIfAborted();
      setGitStatus(st);
      setDiffFiles(parsed);
      setStagedFiles(staged);
      setGitLoad("ready");
    } catch {
      if (!request.signal.aborted) setGitLoad("error");
    } finally {
      if (gitRequest.current === request) gitRequest.current = null;
    }
  }, [threadKey]);

  const changedFiles = useMemo(() => {
    const paths = new Map<string, DiffTreeFile>(diffFiles.map((file) => [file.path, file]));
    for (const staged of stagedFiles) {
      const unstaged = paths.get(staged.path);
      paths.set(staged.path, {
        path: staged.path,
        added: staged.added + (unstaged?.added ?? 0),
        removed: staged.removed + (unstaged?.removed ?? 0),
      });
    }
    for (const entry of gitStatus?.entries ?? []) {
      if (!paths.has(entry.path)) paths.set(entry.path, { path: entry.path });
    }
    return [...paths.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [diffFiles, stagedFiles, gitStatus]);
  const selectedPath = changedFiles.some((file) => file.path === selectedDiff)
    ? selectedDiff : changedFiles[0]?.path ?? "";
  const unstagedPatch = diffFiles.find((file) => file.path === selectedPath);
  const stagedPatch = stagedFiles.find((file) => file.path === selectedPath);
  const showingStaged = Boolean(stagedPatch && (!unstagedPatch || patchSide === "staged"));
  const selectedPatch = showingStaged ? stagedPatch : unstagedPatch;
  const selectedEntry = gitStatus?.entries?.find((entry) => entry.path === selectedPath);
  const canMutateGit = gitLoad === "ready" && !gitPending;
  /** Shared by both git-discard guards: discarding loses work, so the armed confirm is solid danger like the thread-delete confirm (R1h S-1). */
  const discardGuard = { confirmLabel: "确认丢弃", confirmLook: { variant: "danger", size: "sm" }, disabled: !canMutateGit } as const;

  async function changeGit({ action, target }: GitChange) {
    if (!threadKey || gitMutation.current || gitLoad !== "ready") return;
    if (action === "commit" && !target.amend && !target.message.trim()) {
      setError("请输入提交说明，或勾选「追加到上次提交」");
      return;
    }
    gitMutation.current = true;
    setGitPending(action);
    setNotice(null);
    setError(null);
    try {
      const result = await apiFetch<{ sha?: string }>(`/api/worktrees/${encodeURIComponent(threadKey)}/${action}`, {
        method: "POST",
        ...(action === "push" || action === "commit" ? {} : { signal: AbortSignal.timeout(15_000) }),
        body: JSON.stringify(target),
      });
      if (action === "commit") {
        setCommitMsg("");
        setNotice(`已提交 ${result.sha?.slice(0, 7) ?? ""}`.trim());
      } else if (action === "push") {
        setNotice("已推送到远端");
      }
      if (action !== "push") await refreshGit();
    } catch (error) {
      const fallback = action === "push" ? "推送失败" : action === "commit" ? "提交失败" : "无法更新工作区";
      setError(error instanceof Error ? error.message : fallback);
    } finally {
      gitMutation.current = false;
      setGitPending(null);
    }
  }

  const refreshForge = useCallback(async () => {
    const cwdParam = thread?.worktree?.worktreePath ? `?cwd=${encodeURIComponent(thread.worktree.worktreePath)}` : "";
    try {
      const [prRes, issRes] = await Promise.all([
        apiFetch<{ remote: any; prs: any[] }>(`/api/forge/prs${cwdParam}`),
        apiFetch<{ issues: any[] }>(`/api/issues${cwdParam}`),
      ]);
      setRemoteInfo(prRes?.remote ?? null);
      setPrs(prRes?.prs ?? []);
      setIssues(issRes?.issues ?? []);
    } catch {}
  }, [thread]);

  useEffect(() => {
    if (!thread) return;
    if (activeTab === "diff") void refreshGit();
    else if (activeTab === "forge") void Promise.all([refreshGit(), refreshForge()]);
    return () => gitRequest.current?.abort();
  }, [thread, activeTab, refreshGit, refreshForge]);

  useEffect(() => {
    if (!thread || activeTab !== "terminal") return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    setTermLoadError(null);
    const ensureTerm = async () => {
      const listRes = await apiFetch<{ terminals: TerminalSummary[] }>(`/api/terminals?threadKey=${encodeURIComponent(thread.key)}`, { signal });
      signal.throwIfAborted();
      const list = listRes?.terminals ?? [];
      const prefMap = readWorkspacePreference<Record<string, string>>("crane_code_active_terms", {});
      // Reopening a closed terminal tab must land on a live shell: an exited terminal stays in the
      // Core list for its scrollback, but it can no longer take input, so never auto-select it.
      const preferred = list.find((item) => item.id === prefMap[thread.key] && item.running);
      let selected = preferred ?? list.find((item) => item.running);
      if (!selected) {
        selected = await apiFetch<TerminalSummary>("/api/terminals", {
          method: "POST",
          signal,
          // Always ask for a fresh id: a deterministic per-thread id could resolve to the exited shell.
          body: JSON.stringify({ id: `term-${newId()}`, threadKey: thread.key, cwd: thread.worktree?.worktreePath }),
        });
        if (!selected?.id) throw new Error("Core 未返回终端编号");
        const freshId = selected.id;
        const deduped = list.filter((item) => item.id !== freshId);
        list.length = 0;
        list.push(...deduped, selected);
        writeWorkspacePreference("crane_code_active_terms", { ...prefMap, [thread.key]: selected.id });
      }
      signal.throwIfAborted();
      const unique = list.filter((item, index) => list.findIndex((other) => other.id === item.id) === index);
      // Number every shell Core still lists (creation order) before pruning, so labels stay stable.
      stableTerminalNumbers(thread.key, unique.map((item) => item.id));
      const { kept, dropped } = pruneExitedTerminals(unique);
      stableTerminalNumbers(thread.key, kept.map((item) => item.id), true);
      discardTerminals(dropped);
      setTermList(kept);
      setTermId(selected.id);
    };
    void ensureTerm().catch((error) => {
      if (!controller.signal.aborted) setTermLoadError(error instanceof Error ? error.message : "无法加载终端");
    });
    return () => controller.abort();
  }, [threadKey, thread?.worktree?.worktreePath, activeTab, workspaceRevision, termAttempt]);

  async function createTerminal() {
    if (!thread || !termId || pendingTerminal.current) return;
    pendingTerminal.current = true;
    setTerminalCreating(true);
    setError(null);
    try {
      const created = await apiFetch<TerminalSummary>("/api/terminals", {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          id: `term-${newId()}`, threadKey: thread.key, cwd: thread.worktree?.worktreePath,
        }),
      });
      if (!created?.id) throw new Error("Core 未返回终端编号");
      const preferences = readWorkspacePreference<Record<string, string>>("crane_code_active_terms", {});
      writeWorkspacePreference("crane_code_active_terms", { ...preferences, [thread.key]: created.id });
      stableTerminalNumbers(thread.key, [...termList.map((item) => item.id), created.id]);
      const { kept, dropped } = pruneExitedTerminals([...termList.filter((item) => item.id !== created.id), created]);
      discardTerminals(dropped);
      setTermList(kept);
      setTermBuffer({ id: created.id, lines: [] });
      setTermId(created.id);
      setJumpSnippet(null);
      setTermCmd("");
    } catch (error) {
      setError(error instanceof Error ? error.message : "无法新建终端");
    } finally {
      pendingTerminal.current = false;
      setTerminalCreating(false);
    }
  }

  function discardTerminals(ids: string[]) {
    // Dropped exited shells are discarded in Core too, so they don't reappear on reload.
    for (const id of ids) {
      void apiFetch(`/api/terminals/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) }).catch(() => null);
    }
  }

  async function closeExitedTerminal(id: string) {
    // Exited shells stay in Core's list for their scrollback; closing the chip discards it for good.
    await apiFetch(`/api/terminals/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const rest = termList.filter((item) => item.id !== id);
    setTermList(rest);
    if (id === termId) {
      const next = rest.find((item) => item.running) ?? rest[0];
      setTermBuffer({ id: next?.id ?? null, lines: [] });
      setTermId(next?.id ?? null);
      if (!next) setTermAttempt((attempt) => attempt + 1);
    }
  }

  useEffect(() => {
    if (!termId || activeTab !== "terminal") return;
    setTermStatus("connecting");
    setTermBuffer({ id: termId, lines: [] });
    setTermRunning(null);
    let seq = 0;
    const endpoint = `/api/terminals/${encodeURIComponent(termId)}/events`;
    return connectTicketSSE(() => `${endpoint}?since=${seq}`, (event) => {
      if (typeof event.running === "boolean") {
        const running = event.running;
        setTermRunning(running);
        setTermList((list) => list.some((item) => item.id === termId && item.running !== running)
          ? list.map((item) => item.id === termId ? { ...item, running } : item) : list);
      }
      const updates: TerminalOutputLine[] = event.type === "snapshot" && Array.isArray(event.lines)
        ? event.lines : event.type === "line" && event.line ? [event.line] : [];
      const fresh = updates.filter((line) => {
        if (line.seq <= seq) return false;
        seq = line.seq;
        return true;
      });
      if (fresh.length) setTermBuffer((buffer) => ({ id: termId, lines: [...(buffer.id === termId ? buffer.lines : []), ...fresh].slice(-5000) }));
    }, setTermStatus);
  }, [activeTab, termId, termAttempt]);

  const terminalLinks = useMemo(() => {
    const links = new Map<string, { path: string; line: number }>();
    for (const output of termLines) {
      for (const link of output.links ?? []) links.set(`${link.path}:${link.line}`, link);
    }
    return [...links.values()].reverse();
  }, [termLines]);

  useEffect(() => {
    if (activeTab !== "terminal") return;
    const controller = new AbortController();
    let inFlight = false;
    const refreshPorts = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
        const result = await apiFetch<{ ports: typeof ports }>("/api/ports", { signal });
        if (!signal.aborted) setPorts(result?.ports ?? []);
      } catch {
        // The terminal remains usable during a port discovery failure.
      } finally {
        inFlight = false;
      }
    };
    void refreshPorts();
    const timer = setInterval(() => void refreshPorts(), 5000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [activeTab]);

  if (!thread) {
    return (
      <aside style={{ width: "var(--bench-w)" }} className="hidden shrink-0 border-l border-[var(--line)] bg-[var(--surface)] p-6 text-xs text-[var(--fg-3)] lg:block" />
    );
  }

  function closeComment() {
    setCommentTarget(null);
    setCommentDraft("");
    if (commentOpener.current?.isConnected) commentOpener.current.focus();
  }

  function renderDiff() {
    if (!thread) return null;
    const branch = thread.worktree ? `Worktree · ${thread.worktree.branch}` : gitStatus?.branch ? `本地 · ${gitStatus.branch}` : "本地目录";
    const attention = checks.filter((check) => check.ok !== true);
    const passed = checks.filter((check) => check.ok === true);
    const targetLine = commentTarget && selectedPatch?.hunks[commentTarget.hunk]?.lines[commentTarget.row];
    const inline = commentTarget && commentTarget.file === selectedPath && commentTarget.staged === showingStaged &&
      targetLine && targetLine.text === commentTarget.snippet && (targetLine.newNo ?? targetLine.oldNo ?? 0) === commentTarget.line;
    const editor = commentTarget && (
      <form aria-label="行级批注" className="space-y-2 py-2 font-sans"
        onSubmit={(event) => {
          event.preventDefault();
          if (!commentDraft.trim()) return;
          onAddReviewComment({
            id: `rc-${newId()}`, file: commentTarget.file, line: commentTarget.line,
            snippet: commentTarget.snippet, comment: commentDraft.trim(), createdAt: Date.now(),
          });
          closeComment();
          setNotice("已添加到输入框待发送");
        }}>
        {!inline && <p className="break-all font-mono text-[11px]">{commentTarget.file}:{commentTarget.line}</p>}
        <input ref={commentInput} type="text" value={commentDraft}
          aria-label={`批注 ${commentTarget.file}:${commentTarget.line}`}
          onChange={(event) => setCommentDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeComment(); }
          }}
          placeholder="输入审阅修改要求…" className="crane-field" />
        <div className="flex flex-wrap justify-end gap-1.5">
          <Button onClick={closeComment} size="sm">取消</Button>
          <Button type="submit" variant="primary" size="sm" disabled={!commentDraft.trim()}>
            <MessageSquarePlus aria-hidden /> 插入输入栏
          </Button>
        </div>
      </form>
    );
    return (
        <div role="tabpanel" data-code-panel="diff" className="flex flex-1 flex-col overflow-hidden"
          {...(embedded ? { "aria-label": "Diff" } : { id: "crane-code-tabpanel", "aria-labelledby": "crane-code-tab-diff" })}>
          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 [&>.crane-diff-tree]:max-h-[min(16rem,24dvh)]!">
            <dl className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1" aria-label="工作区改动概况">
              <div className="min-w-0 flex-1">
                <dt className="sr-only">环境</dt>
                <dd className="truncate font-medium" title={branch}>{branch}</dd>
              </div>
              {changedFiles.length > 0 && <div>
                <dt className="sr-only">改动</dt>
                <dd className="space-x-1.5 font-medium tabular-nums">
                  <span className="text-[var(--fg-2)]">{changedFiles.length} 个文件</span>
                  <span className="text-[var(--ok)]">+{changedFiles.reduce((n, f) => n + (f.added ?? 0), 0)}</span>
                  <span className="text-[var(--err)]">−{changedFiles.reduce((n, f) => n + (f.removed ?? 0), 0)}</span>
                </dd>
              </div>}
            </dl>
            {gitLoad === "error" && <InlineBanner dense>
              <div className="flex flex-wrap items-center gap-2">
                <span>无法加载工作区改动{changedFiles.length > 0 && "，当前显示上次结果"}</span>
                <Button size="sm" onClick={() => void refreshGit()}>重试</Button>
              </div>
            </InlineBanner>}
            {gitLoad === "loading" ? (
              <p role="status" className="text-[var(--fg-2)]">{changedFiles.length ? "正在刷新工作区改动…" : "正在读取工作区改动…"}</p>
            ) : gitPending && <p role="status" className="text-[var(--fg-2)]">{pendingLabel[gitPending]}…</p>}
            {attention.length > 0 && <section aria-label="检查结果">{attention.map(checkRow)}</section>}
            {gitLoad === "ready" && !changedFiles.length && (
              <div className="px-4 py-10 text-center text-xs text-[var(--fg-2)]">
                {gitStatus && gitStatus.git === false
                  ? "非 Git 仓库"
                  : "暂无未提交的文件变更"}
              </div>
            )}
            {changedFiles.length > 0 && <DiffFileTree files={changedFiles} selected={selectedPath} onSelect={(path) => {
              setSelectedDiff(path);
              setPatchSide("unstaged");
            }} />}
            {passed.length > 0 && <details className="text-[var(--fg-2)]">
              <summary className="cursor-pointer py-1">{passed.length} 项检查已通过</summary>
              <div className="pl-3">{passed.map(checkRow)}</div>
            </details>}

            {selectedPath && <div key={selectedPath} className="space-y-1.5">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <h3 className="min-w-0 truncate font-mono text-[11px] font-semibold" title={selectedPath} aria-label={selectedPath}>
                  {middleEllipsisPath(selectedPath)}
                </h3>
                {selectedPatch && <span className="shrink-0 text-[11px] tabular-nums">
                  <span className="text-[var(--ok)]">+{selectedPatch.added}</span>{" "}
                  <span className="text-[var(--err)]">−{selectedPatch.removed}</span>
                </span>}
              </div>
              {selectedEntry && <div role="group" aria-label={`文件操作 ${selectedPath}`} className="flex flex-wrap items-center gap-1.5">
                <Button size="sm" disabled={!canMutateGit}
                  onClick={() => void changeGit({ action: selectedEntry.staged ? "unstage" : "stage", target: { path: selectedPath } })}>
                  {selectedEntry.staged ? "取消暂存" : "暂存"}
                </Button>
                {selectedEntry.staged && selectedEntry.unstaged && <Button size="sm" disabled={!canMutateGit}
                  onClick={() => void changeGit({ action: "stage", target: { path: selectedPath } })}>暂存全部</Button>}
                <ConfirmActionButton ariaLabel={`丢弃 ${selectedPath} 未提交改动`} title="丢弃该文件未提交改动"
                  {...discardGuard} look={{ variant: "ghost", size: "sm" }}
                  onConfirm={() => changeGit({ action: "discard", target: { path: selectedPath } })}>
                  <Undo2 aria-hidden /> 丢弃
                </ConfirmActionButton>
              </div>}
            </div>}

            {stagedPatch && unstagedPatch && <div role="group" aria-label="差异来源" className="flex gap-1">
              <Button size="sm" variant={!showingStaged ? "secondary" : "ghost"} aria-pressed={!showingStaged} onClick={() => setPatchSide("unstaged")}>
                <Check aria-hidden className={showingStaged ? "invisible" : ""} />未暂存
              </Button>
              <Button size="sm" variant={showingStaged ? "secondary" : "ghost"} aria-pressed={showingStaged} onClick={() => setPatchSide("staged")}>
                <Check aria-hidden className={showingStaged ? "" : "invisible"} />已暂存
              </Button>
            </div>}
            {selectedPath && !selectedPatch?.hunks.length && gitLoad === "ready" &&
              <p className="text-[var(--fg-2)]">此文件没有可显示的逐行差异</p>}
            {(selectedPatch?.hunks.length ? [selectedPatch] : []).map((file) => (
              <div key={file.path} className="min-w-0 space-y-3">
                {file.hunks.map((hunk, hIdx) => {
                  const hunkPatch = hunk.patch;
                  const hunkKey = `${file.path}:${hunk.header}:${hunkPatch.length}:${hunkPatch.slice(0, 24)}:${hunkPatch.slice(-24)}`;
                  return (
                  <div key={hunkKey}>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-2 font-mono text-[11px] text-[var(--fg-3)]">
                      <span className="min-w-0 truncate">{hunk.header}</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button size="sm" variant="ghost" disabled={!canMutateGit}
                          onClick={() => void changeGit({ action: showingStaged ? "unstage" : "stage", target: { patch: hunk.patch } })}>
                          {showingStaged ? "取消暂存此块" : "暂存此块"}
                        </Button>
                        {!showingStaged && <ConfirmActionButton
                          ariaLabel={`丢弃修改块 ${hIdx + 1}`}
                          {...discardGuard}
                          look={{ variant: "ghost", size: "sm" }}
                          onConfirm={() => changeGit({ action: "discard", target: { patch: hunkPatch } })}
                        >
                          丢弃此块
                        </ConfirmActionButton>}
                      </div>
                    </div>
                    <div className="font-mono text-[11px] leading-[1.4]">
                      {hunk.lines.map((ln, lIdx) => {
                        const lineNo = ln.newNo ?? ln.oldNo ?? 0;
                        const editing = Boolean(inline && commentTarget?.hunk === hIdx && commentTarget.row === lIdx);
                        return (
                          <React.Fragment key={lIdx}>
                            <button
                              type="button" aria-expanded={editing}
                              onClick={(event) => {
                                if (editing || commentDraft.trim()) { commentInput.current?.focus(); return; }
                                commentOpener.current = event.currentTarget;
                                setCommentTarget({ file: file.path, line: lineNo, snippet: ln.text, staged: showingStaged, hunk: hIdx, row: lIdx });
                                setCommentDraft("");
                              }}
                              title="点击添加行级审阅批注"
                              className={`flex min-h-6 w-full items-baseline text-left hover:bg-[var(--hover)] ${
                                ln.type === "add"
                                  ? "bg-[var(--ok)]/12"
                                  : ln.type === "del"
                                  ? "bg-[var(--err)]/12"
                                  : ""
                              }`}
                            >
                              <span className="w-8 shrink-0 select-none px-1 text-right text-[11px] text-[var(--fg-3)]">{lineNo}</span>
                              <span className="w-4 shrink-0 select-none text-center">
                                {ln.type === "add" ? "+" : ln.type === "del" ? "-" : " "}
                              </span>
                              <span className="flex-1 whitespace-pre-wrap break-all pr-2">{ln.text}</span>
                            </button>
                            {editing && editor}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  </div>
                  );
                })}
              </div>
            ))}

            {!inline && editor}
          </div>

          {/* Commit & Push Footer (only visible when working tree has changes) */}
          {Boolean(gitStatus?.entries?.length) && (
          <div className="space-y-2 border-t border-[var(--line)] bg-[var(--surface)] p-3">
            <input
              type="text"
              aria-label="提交说明" disabled={gitPending === "commit"} value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              placeholder="输入提交说明…"
              className="crane-field"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--fg-2)]">
                <input type="checkbox" disabled={gitPending === "commit"} checked={amend} onChange={(e) => setAmend(e.target.checked)} />
                <span>追加到上次提交</span>
              </label>
              <div className="flex gap-1.5">
                <Button disabled={!canMutateGit} variant="primary" size="sm"
                  onClick={() => void changeGit({ action: "commit", target: { message: commitMsg, amend } })}>
                  <GitCommit aria-hidden /> 提交
                </Button>
                <Button size="sm" disabled={!canMutateGit} onClick={() => void changeGit({ action: "push", target: {} })}>
                  推送
                </Button>
              </div>
            </div>
          </div>
          )}
        </div>
    );
  }

  function renderBody() {
    if (!thread) return null;
    return <>
      <InlineBanner tone="success" dense message={notice} onDismiss={() => setNotice(null)} className="mx-3 mt-2" />
      <InlineBanner tone="error" dense message={error} onDismiss={() => setError(null)} className="mx-3 mt-2" />

      {activeTab === "diff" && renderDiff()}

      {activeTab === "forge" && (
        <div {...(terminalDock ? {} : { id: "crane-code-tabpanel", role: "tabpanel", "aria-labelledby": `crane-code-tab-${activeTab}` })} data-code-panel="forge" className="flex-1 space-y-5 overflow-y-auto p-4">
          {gitStatus && gitStatus.git === false ? (
            <p className="py-4 text-center text-xs text-[var(--fg-2)]">非 Git 仓库</p>
          ) : !remoteInfo ? (
            <p className="py-4 text-center text-xs text-[var(--fg-2)]">未配置远端 (origin)</p>
          ) : (
            <div className="py-1 font-semibold text-[var(--fg)]">
              Forge: {remoteInfo.platform} ({remoteInfo.owner}/{remoteInfo.repo})
            </div>
          )}

          {remoteInfo && (
            <section className="space-y-3 py-2" aria-label="创建 Pull / Merge Request">
              <div className="flex items-center gap-1.5 font-semibold">
                <GitPullRequest className="text-[var(--fg-2)]" /> 创建 Pull / Merge Request
              </div>
              <input
                type="text"
                value={prTitle}
                onChange={(e) => setPrTitle(e.target.value)}
                placeholder="PR 标题…"
                className="crane-field"
              />
              <textarea
                rows={2}
                value={prBody}
                onChange={(e) => setPrBody(e.target.value)}
                placeholder="PR 说明…"
                className="crane-field"
              />
              <Button
                onClick={async () => {
                  setError(null);
                  try {
                    const pr = await apiFetch<any>("/api/forge/prs", {
                      method: "POST",
                      body: JSON.stringify({
                        title: prTitle || thread.title,
                        body: prBody,
                        head: thread.worktree?.branch || "HEAD",
                        base: thread.worktree?.baseBranch || "main",
                        cwd: thread.worktree?.worktreePath,
                      }),
                    });
                    setPrs((prev) => [pr, ...prev]);
                    setPrTitle("");
                    setNotice(`已创建 PR #${pr.number}`);
                  } catch (err: any) {
                    setError(err?.message || "创建 PR 失败");
                  }
                }}
                variant="primary" size="sm"
              >
                一键创建 PR
              </Button>
            </section>
          )}

          {prs.length > 0 && (
            <div className="space-y-2">
              <div className="font-semibold text-[var(--fg-2)]">Open PRs ({prs.length})</div>
              {prs.map((pr) => (
                <a
                  key={pr.number}
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 py-2.5 hover:bg-[var(--cr-hover)]"
                >
                  <span className="truncate">#{pr.number} {pr.title}</span>
                  <ExternalLink className="shrink-0" />
                </a>
              ))}
            </div>
          )}

          <div className="space-y-2">
            {issues.length > 0 && <h3 className="font-semibold text-[var(--fg-2)]">GitHub / Linear 工单 ({issues.length})</h3>}
            {issues.length === 0 && (
              <p className="py-6 text-center text-[11px] text-[var(--fg-3)]">暂无关联工单</p>
            )}
            {issues.map((iss) => (
              <div key={iss.id} className="space-y-2 py-2">
                <div className="break-words font-medium text-[var(--fg)]">
                  <span className="mr-2 font-mono text-[11px] text-[var(--fg-3)]">{iss.identifier}</span>
                  {iss.title}
                </div>
                <Button
                  onClick={async () => {
                    const created = await apiFetch("/api/issues/to-thread", {
                      method: "POST",
                      body: JSON.stringify({ issue: iss, projectId: thread.projectId, repoPath: thread.worktree?.repoPath }),
                    });
                    onIssueThreadCreated?.(created);
                  }}
                  size="sm"
                >
                  转为隔离 Worktree 线程
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === "terminal" && (
        <div {...(terminalDock ? {} : { id: "crane-code-tabpanel", role: "tabpanel", "aria-labelledby": `crane-code-tab-${activeTab}` })} data-code-panel="terminal" className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden px-3 py-2">
          <div className="flex min-w-0 shrink-0 items-center gap-2">
            {termId && (termStatus !== "open" || termRunning === null) && <span role="status" className="text-[var(--fg-2)]">
              {termStatus === "closed" ? "连接中断，正在重连" : "正在连接…"}
            </span>}
            {termId && termStatus === "closed" && <Button size="sm"
              onClick={() => setTermAttempt((attempt) => attempt + 1)}>重新连接</Button>}
            {termId && termStatus === "open" && termRunning === false &&
              <span role="status" className="text-[var(--fg-2)]">此终端已退出</span>}
            {termList.length > 1 && <div role="group" aria-label="打开的终端" className="crane-terminal-chips">
              {termList.map((t, idx) => {
                const label = `终端 ${termNumbers[t.id] ?? idx + 1}`;
                const selected = t.id === termId;
                return <span key={t.id} data-terminal-chip={t.id} data-exited={t.running ? undefined : "true"}
                  className={`crane-term-chip ${selected ? "is-selected" : ""} ${t.running ? "" : "is-exited"}`}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    title={t.running ? label : `${label}（已退出，仅可查看输出）`}
                    onClick={() => {
                      if (selected) return;
                      const prefMap = readWorkspacePreference<Record<string, string>>("crane_code_active_terms", {});
                      writeWorkspacePreference("crane_code_active_terms", { ...prefMap, [thread.key]: t.id });
                      setTermBuffer({ id: t.id, lines: [] });
                      setTermId(t.id);
                      setJumpSnippet(null);
                      setTermCmd("");
                    }}
                    className="crane-term-chip-main"
                  >
                    {label}{!t.running && <span className="crane-term-chip-state">· 已退出</span>}
                  </button>
                  {!t.running && <button type="button" className="crane-term-chip-close" aria-label={`丢弃已退出的${label}`} title={`丢弃已退出的${label}（清除其输出）`}
                    onClick={() => void closeExitedTerminal(t.id)}>
                    <X aria-hidden />
                  </button>}
                </span>;
              })}
            </div>}
            {(ports.length > 0 || previewUrl) && <select aria-label="预览本地端口" className="crane-terminal-port"
              value={previewUrl ?? ""} onChange={(event) => setPreviewUrl(event.target.value || null)}>
              <option value="">端口预览</option>
              {previewUrl && !ports.some((port) => port.url === previewUrl) && <option value={previewUrl} disabled>当前端口</option>}
              {ports.map((port) => <option key={port.port} value={port.url}>{port.port}</option>)}
            </select>}
            {!terminalDock && termId && <Button size="sm"
              disabled={terminalCreating} onClick={() => void createTerminal()}><Plus aria-hidden />新建终端</Button>}
          </div>
          {termLoadError && <InlineBanner dense>
            <span>{termLoadError}</span>{" "}
            <Button size="sm" onClick={() => setTermAttempt((attempt) => attempt + 1)}>重试</Button>
          </InlineBanner>}

          {previewUrl && (
            <section aria-label="端口预览" className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="min-w-0 truncate font-mono" title={previewUrl}>{previewUrl}</span>
                <button type="button" onClick={() => setPreviewUrl(null)} className="shrink-0 text-[var(--fg-2)]">关闭预览</button>
              </div>
              <iframe title="Local Port Preview" src={previewUrl} className="min-h-0 w-full flex-1 border-0" />
            </section>
          )}

          {jumpSnippet && (
            <section aria-label="文件片段" className="min-w-0 space-y-2 py-2 text-[11px]">
              <div className="flex items-center justify-between gap-2 font-mono font-semibold text-[var(--fg)]">
                <span className="inline-flex min-w-0 items-center gap-2">
                  <FileCode /><span className="truncate" title={`${jumpSnippet.path}:${jumpSnippet.line}`}>{jumpSnippet.path}:{jumpSnippet.line}</span>
                </span>
                <button type="button" onClick={() => setJumpSnippet(null)} className="shrink-0 text-[var(--fg-3)]">关闭</button>
              </div>
              <pre className="crane-code-pre max-h-32 overflow-y-auto rounded-[var(--radius-sm)] p-3 text-[11px]">{jumpSnippet.content}</pre>
            </section>
          )}

          {/* R17.7 round 9: the terminal sits in one framed surface with a slim status strip, the same family as code blocks. */}
          {!previewUrl && <div className="crane-terminal-frame" data-state={termStatus !== "open" ? "connecting" : termRunning === false ? "exited" : termRunning ? "running" : "connecting"}>
            <div className="crane-terminal-strip" aria-hidden>
              <span className="crane-terminal-strip-dot" />
              <span className="crane-terminal-strip-name">{termId ? `终端 ${termNumbers[termId] ?? 1}` : "终端"}</span>
              <span className="crane-terminal-strip-state">{termStatus !== "open" ? "连接中" : termRunning === false ? "已退出" : termRunning ? "运行中" : "连接中"}</span>
              {(() => {
                /* R17.7 round 10: the strip always names the terminal's working directory (middle-ellipsized, full path on hover). */
                const cwd = termList.find((item) => item.id === termId)?.cwd || thread?.worktree?.worktreePath || "";
                return cwd ? <span className="crane-terminal-strip-cwd" data-testid="terminal-strip-cwd" title={cwd}>{middleEllipsisPath(cwd)}</span> : null;
              })()}
            </div>
            <Suspense fallback={<p role="status" className="flex-1 p-3">正在打开终端…</p>}>
              <TerminalOutput key={`${termId}:${termAttempt}`} lines={termLines} onTypeAhead={termTypeAhead} />
            </Suspense>
          </div>}
          {terminalLinks.length > 0 && <details className="shrink-0">
            <summary className="cursor-pointer text-[var(--fg-2)]">输出中的文件 · {terminalLinks.length}</summary>
            <div className="max-h-20 overflow-auto">
                    {terminalLinks.map((lk) => (
                      <button
                        key={`${lk.path}:${lk.line}`}
                        type="button"
                        onClick={async () => {
                          try {
                            const f = await apiFetch<{ text?: string }>(
                              `/api/roles/${encodeURIComponent(thread.roleId)}/files?path=${encodeURIComponent(lk.path)}`,
                            );
                            if (typeof f?.text === "string") {
                              const all = f.text.split(/\r?\n/);
                              const start = Math.max(0, lk.line - 4);
                              const slice = all
                                .slice(start, lk.line + 4)
                                .map((s, i) => `${start + i + 1 === lk.line ? "→" : " "} ${start + i + 1} | ${s}`)
                                .join("\n");
                              setJumpSnippet({ path: lk.path, line: lk.line, content: slice });
                            } else {
                              onChangeTab("diff");
                            }
                          } catch {
                            onChangeTab("diff");
                          }
                        }}
                        className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] text-[var(--fg)] underline hover:bg-[var(--cr-hover)]"
                      >
                        跳转 {lk.path}:{lk.line}
                      </button>
                    ))}
            </div>
          </details>}

          <form
            noValidate
            onSubmit={async (e) => {
              e.preventDefault();
              if (!termId || !termCmd.trim() || !termRunning || termStatus !== "open" || pendingCommand.current) return;
              pendingCommand.current = true;
              setCommandPending(true);
              setError(null);
              try {
                await apiFetch(`/api/terminals/${encodeURIComponent(termId)}/input`, {
                  method: "POST",
                  signal: AbortSignal.timeout(10_000),
                  body: JSON.stringify({ data: `${termCmd}\n` }),
                });
                setTermCmd((draft) => draft === termCmd ? "" : draft);
              } catch (err: any) {
                setError(err?.message || "发送终端命令失败");
              } finally {
                pendingCommand.current = false;
                setCommandPending(false);
              }
            }}
            className="flex min-w-0 shrink-0 gap-1.5"
          >
            <input
              ref={termCmdInput} type="text"
              value={termCmd}
              onChange={(e) => setTermCmd(e.target.value)}
              aria-label="终端命令"
              disabled={!termRunning || termStatus !== "open"}
              placeholder="输入命令…"
              className="crane-field min-w-0 flex-1 font-mono"
            />
            <Button type="submit" variant="primary" disabled={!termCmd.trim() || !termRunning || termStatus !== "open" || commandPending}>
              {commandPending ? "发送中…" : "执行"}
            </Button>
          </form>
        </div>
      )}
    </>;
  }

  if (embedded) {
    return (
      <section className="crane-tool-embedded flex min-h-0 flex-1 flex-col overflow-hidden" data-tool={activeTab}>
        {renderBody()}
      </section>
    );
  }

  return (
    <aside
      ref={terminalDock ? undefined : asideRef}
      data-open={terminalDock ? undefined : drawerOpen}
      style={terminalDock ? undefined : { width: "var(--bench-w)" }}
      aria-label={terminalDock ? "线程终端" : "变更与审阅"}
      id={terminalDock ? undefined : paneIds("code").right}
      data-pane={terminalDock ? undefined : "code-right"}
      className={`flex shrink-0 flex-col overflow-hidden bg-[var(--surface)] text-xs ${terminalDock
        ? "crane-terminal-dock h-[min(30vh,310px)] min-h-[145px] border-t border-[var(--line-2)]"
        : "crane-workbench crane-drawer-right border-l border-[var(--line)]"}`}
    >
      {terminalDock ? (
        <div className="crane-code-panel-head">
          <span className="inline-flex items-center gap-2 text-[12px] font-semibold"><SquareTerminal aria-hidden />终端与预览</span>
          <span className="flex-1" />
          <IconButton aria-label="新建终端" tooltip="新建终端"
            disabled={!termId || terminalCreating} onClick={() => void createTerminal()}><Plus aria-hidden /></IconButton>
          {onClose && <IconButton onClick={onClose} aria-label="关闭终端"><X /></IconButton>}
        </div>
      ) : (
        // R17.5 · T3 Code RightPanelTabs / Claude Code side panel: flat underline tabs that scroll instead of truncating.
        <div className="crane-code-panel-head">
          <div className="crane-code-tabs" role="tablist" aria-label="变更与终端">
            {([
              { id: "diff", label: "改动", icon: GitCompare, count: changedFiles.length },
              { id: "forge", label: "PR 与工单", icon: GitPullRequest, count: prs.length },
              { id: "terminal", label: "终端", icon: SquareTerminal, count: 0 },
            ] as const).map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={activeTab === t.id} id={`crane-code-tab-${t.id}`}
                aria-controls="crane-code-tabpanel" data-active={activeTab === t.id} title={t.label}
                onClick={() => onChangeTab(t.id)} className="crane-code-tab">
                <t.icon aria-hidden />
                <span>{t.label}</span>
                {t.count > 0 && <span className="crane-code-tab-count tabular-nums">{t.count}</span>}
              </button>
            ))}
          </div>
          {activeTab !== "terminal" && <IconButton
            onClick={() => (activeTab === "diff" ? void refreshGit() : void refreshForge())}
            aria-label="刷新工作台" tooltip="刷新">
            <RefreshCw />
          </IconButton>}
          {onClose && <IconButton onClick={onClose} aria-label="关闭审阅面板" tooltip="关闭 (Ctrl+Alt+B)"><X /></IconButton>}
        </div>
      )}

      {renderBody()}
    </aside>
  );
}

