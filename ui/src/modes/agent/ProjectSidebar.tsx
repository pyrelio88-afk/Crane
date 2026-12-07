import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { Archive, ArchiveRestore, ChevronLeft, ChevronRight, CircleAlert, CircleX, Clock3, CraneProjectAdd, CraneQuill, GitBranch, GitPullRequest, ListFilter, MoreHorizontal, PenLine, Pin, Trash2, Play, Search, X } from "../../components/Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import { shortAgo } from "../../lib/time.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { FieldError, InlineBanner } from "../../components/InlineFeedback.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import { paneIds } from "../../lib/layout.ts";
import { NewSessionKind } from "../../components/NewSessionKind.tsx"; // iter-1203 群聊并入项目
import { DELETE_SESSION_EVENT, NEW_SESSION_IN_PROJECT_EVENT, NEW_THREAD_EVENT, useNavSlots, type NewSessionInProjectDetail } from "../../lib/nav-slots.ts";
import { createPortal } from "react-dom";
import { Menu, MenuItem, MenuSeparator } from "../../components/ui/Menu.tsx";
import { Popover } from "../../components/ui/Popover.tsx";
import type { SheetProps } from "../../components/ui/Sheet.ts";
import { sessionAttention } from "../../lib/attention.ts";
import { StatusDot } from "../../components/ui/StatusDot.tsx";
import { Badge } from "../../components/ui/Badge.tsx";
import type { AgentProject, ProjectScript, ThreadSummaryItem } from "./types.ts";
import type { ThreadPullRequest } from "./merged-pr.ts";
import { normalizeSearch } from "../../features/sidebar/model.ts";
import { FILTER_ATTENTION, filterNarrows, useSessionFilter } from "../../features/sidebar/filter.ts";
import { FilterChips } from "../../features/sidebar/SidebarFilter.tsx";
import { FilterFields } from "../../features/sidebar/FilterFields.tsx";
import { useCodeViewRequests } from "../../features/sidebar/code-view.ts";

interface NewThread {
  roleId: string;
  projectId?: string;
  useWorktree: boolean;
  baseBranch?: string;
}

interface Props {
  /** RB2: rendered inside the unified shell column (no own frame, search or 「新建会话」 row). */
  embedded?: boolean;
  /** RB2: the shell's one search box, used instead of the list's own when embedded. */
  externalSearch?: string;
  projects: AgentProject[];
  threads: ThreadSummaryItem[];
  roles: Array<{ id: string; name: string }>;
  activeThreadKey: string | null;
  hasClosedThreads: boolean;
  onSelectThread: (thread: ThreadSummaryItem) => void;
  onCloseThread: (key: string) => void;
  onRestoreClosedThread: () => void;
  onTogglePin: (key: string) => void;
  onSnoozeThread: (key: string) => void;
  onCreateThread: (opts: NewThread) => Promise<void>;
  onProjectCreated: () => void;
  onRunScript: (proj: AgentProject, script: ProjectScript) => void;
  asideRef?: React.RefObject<HTMLElement | null>;
  /** Modal-drawer attributes from useSheet (narrow viewport, outside the unified shell). */
  sheet?: SheetProps;
  /** Archived (closed) sessions, shown under 「已归档」. */
  archivedThreads?: ThreadSummaryItem[];
  onUnarchiveThread?: (key: string) => void;
  onPullRequests?: (byRepo: ReadonlyMap<string, ThreadPullRequest[]>) => void;
  /** R18-F1 · rename a thread (empty title restores the default). */
  onRenameThread?: (key: string, title: string) => Promise<void> | void;
  /** R18-F1 · delete a thread for good (after the confirm dialog). */
  onDeleteThread?: (key: string) => Promise<void> | void;
}

/** Whether a thread matches the search box: title, branch, project name and the last message preview if any. */
export function threadMatchesSearch(thread: ThreadSummaryItem, query: string, projectName?: string): boolean {
  const needle = normalizeSearch(query);
  if (!needle) return true;
  const hay = [thread.title, thread.worktree?.branch, projectName, (thread as { preview?: string }).preview]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map(normalizeSearch);
  // Every space-separated word must appear somewhere (so 「登录 修复」 finds 「修复登录页」).
  return needle.split(" ").every((word) => hay.some((value) => value.includes(word)));
}


const field = "crane-field";
const selectField = "crane-select";

const COLLAPSED_KEY = "crane_code_collapsed_projects";

export function ProjectSidebar({
  projects, threads, roles, activeThreadKey, hasClosedThreads, onSelectThread, onCloseThread, onRestoreClosedThread,
  onTogglePin, onSnoozeThread, onCreateThread, onProjectCreated, onRunScript, asideRef, sheet, archivedThreads, onUnarchiveThread, onPullRequests, onRenameThread, onDeleteThread,
  embedded = false, externalSearch = "",
}: Props) {
  const navSlots = useNavSlots();
  const [filter, updateFilter] = useSessionFilter();
  const [filterOpen, setFilterOpen] = useState(false);
  const closeFilter = useCallback(() => setFilterOpen(false), []);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [prs, setPrs] = useState<ReadonlyMap<string, ThreadPullRequest[]>>(new Map());
  const isCodeFront = useAppStore((state) => state.mode === "code");
  const projectPathErrorId = useId();
  const [addingProject, setAddingProject] = useState(false);
  const [projectPath, setProjectPath] = useState("");
  const [projectPathError, setProjectPathError] = useState("");
  const [projectName, setProjectName] = useState("");
  const [creating, setCreating] = useState(false);
  const [roleChoice, setRoleChoice] = useState("");
  const [projectChoice, setProjectChoice] = useState("");
  const [useWorktree, setUseWorktree] = useState(false);
  const [branch, setBranch] = useState("");
  const [git, setGit] = useState<{ git: boolean; current: string; branches: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [localSearch, setSearch] = useState("");
  const search = embedded ? externalSearch : localSearch;
  // R18-F1 · row menu ("…" or right-click), inline rename and delete confirm.
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; value: string } | null>(null);
  const [deleting, setDeleting] = useState<ThreadSummaryItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const rowMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closeRowMenu = useCallback(() => setMenuKey(null), []);
  // R18-F1b · the menu is fixed-positioned and clamped inside the viewport (the Menu primitive's placement),
  // anchored to the 「…」 trigger or to the right-click point.
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  // The live edit lives in a ref too, so Esc (cancel) followed by the input's blur can never commit a stale value.
  const renamingRef = useRef<{ key: string; value: string } | null>(null);
  renamingRef.current = renaming;
  const cancelRename = () => { renamingRef.current = null; setRenaming(null); };
  const commitRename = async () => {
    const current = renamingRef.current;
    if (!current) return;
    renamingRef.current = null;
    const target = threads.find((t) => t.key === current.key) ?? archivedThreads?.find((t) => t.key === current.key);
    const value = current.value.trim();
    setRenaming(null);
    if (!target || value === (target.title || "").trim()) return;
    try { await onRenameThread?.(current.key, value); } catch (problem) { setError(problem instanceof Error ? problem.message : "重命名失败"); }
  };
  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await onDeleteThread?.(deleting.key);
      setDeleting(null);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "删除失败");
      setDeleting(null);
    } finally { setDeleteBusy(false); }
  };
  const [collapsed, setCollapsedState] = useState<string[]>(() => readWorkspacePreference<string[]>(COLLAPSED_KEY, []));
  const setCollapsed = (change: (list: string[]) => string[]) => setCollapsedState((list) => {
    const next = change(list);
    writeWorkspacePreference(COLLAPSED_KEY, next);
    return next;
  });
  const [showSnoozed, setShowSnoozed] = useState(false);
  useCodeViewRequests(setShowArchived, setShowSnoozed, () => { setError(""); setProjectPathError(""); setCreating(false); setAddingProject(true); });
  const searchRef = useRef<HTMLInputElement>(null);
  const requestedBranch = useRef("");
  // R17.6 · BranchToolbar "以其他分支为基准新建 Worktree 会话" lands here.
  useEffect(() => {
    const onNew = (event: Event) => {
      const detail = (event as CustomEvent<NewSessionInProjectDetail>).detail ?? {};
      requestedBranch.current = detail.baseBranch ?? "";
      setError("");
      setAddingProject(false);
      setProjectChoice(detail.projectId ?? "");
      setUseWorktree(Boolean(detail.worktree));
      setCreating(true);
    };
    window.addEventListener(NEW_SESSION_IN_PROJECT_EVENT, onNew);
    return () => window.removeEventListener(NEW_SESSION_IN_PROJECT_EVENT, onNew);
  }, []);
  // R2a S-1: the unified sidebar's 「删除…」 opens this list's confirm dialog (running sessions cannot be deleted).
  useEffect(() => {
    const onDelete = (event: Event) => {
      const key = (event as CustomEvent<{ key?: string }>).detail?.key;
      const target = threads.find((thread) => thread.key === key) ?? archivedThreads?.find((thread) => thread.key === key);
      if (target && !target.running) setDeleting(target);
    };
    window.addEventListener(DELETE_SESSION_EVENT, onDelete);
    return () => window.removeEventListener(DELETE_SESSION_EVENT, onDelete);
  }, [threads, archivedThreads]);
  const projectPathRef = useRef<HTMLInputElement>(null);
  const roleId = roles.find((role) => role.id === roleChoice)?.id ?? roles.find((role) => role.id === "coder")?.id ?? roles[0]?.id;
  const activeProject = threads.find((thread) => thread.key === activeThreadKey)?.projectId;
  const project = projects.find((item) => item.id === projectChoice);

  useEffect(() => {
    setGit(null);
    setBranch("");
    if (!projectChoice || !creating) return;
    let current = true;
    apiFetch<{ git: boolean; current: string; branches: string[] }>(`/api/projects/${encodeURIComponent(projectChoice)}/branches`)
      .then((result) => {
        if (!current) return;
        setGit(result);
        setBranch(requestedBranch.current || project?.worktreeBaseBranch || result.current);
        if (requestedBranch.current && result.git) setUseWorktree(true);
        requestedBranch.current = "";
        if (!result.git) setUseWorktree(false);
      })
      .catch(() => { if (current) setUseWorktree(false); });
    return () => { current = false; };
  }, [projectChoice, creating, project?.worktreeBaseBranch]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      // RB2: one shell — Ctrl+N always creates a thread, whatever object is selected.
      if (event.key.toLowerCase() === "n" && !event.shiftKey) {
        event.preventDefault();
        setProjectChoice(activeProject ?? "");
        setCreating(true);
      }
      if (!embedded && event.key.toLowerCase() === "f" && event.shiftKey) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [activeProject, embedded]);

  async function addProject(event: React.FormEvent) {
    event.preventDefault();
    if (!projectPath.trim()) {
      setProjectPathError("请输入本地目录或 wsl:// 路径");
      projectPathRef.current?.focus();
      return;
    }
    setProjectPathError("");
    setBusy(true);
    setError("");
    try {
      const added = await apiFetch<AgentProject>("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name: projectName.trim() || undefined, primaryRepo: projectPath.trim() }),
      });
      setProjectName("");
      setProjectPath("");
      setAddingProject(false);
      setProjectChoice(added.id);
      setCreating(true);
      onProjectCreated();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "添加项目失败");
    } finally { setBusy(false); }
  }

  async function createThread(event: React.FormEvent) {
    event.preventDefault();
    if (!roleId) return;
    setBusy(true);
    setError("");
    try {
      await onCreateThread({ roleId, projectId: project?.id, useWorktree: Boolean(project && useWorktree && git?.git), baseBranch: branch || undefined });
      setCreating(false);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "新建会话失败");
    } finally { setBusy(false); }
  }

  useEffect(() => {
    const onNew = () => start();
    window.addEventListener(NEW_THREAD_EVENT, onNew);
    return () => window.removeEventListener(NEW_THREAD_EVENT, onNew);
  });

  function start(projectId = activeProject ?? "") {
    setError("");
    setAddingProject(false);
    setProjectChoice(projectId);
    setCreating(true);
  }

  // ---- R17.6 · Session sidebar (T3 Code Sidebar + Claude Code desktop): filter, group, rich rows, archive ----
  const envOf = (thread: ThreadSummaryItem): "local" | "worktree" => thread.worktree?.mode === "worktree" ? "worktree" : "local";
  const passesFilter = (thread: ThreadSummaryItem) => {
    if (filter.status !== "all" && !FILTER_ATTENTION[filter.status].includes(sessionAttention(thread))) return false;
    if (filter.env !== "all" && envOf(thread) !== filter.env) return false;
    return true;
  };
  const needle = normalizeSearch(search);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const hasProject = (thread: ThreadSummaryItem) => Boolean(thread.projectId && projectNames.has(thread.projectId));
  const textMatch = (thread: ThreadSummaryItem) => threadMatchesSearch(thread, needle, thread.projectId ? projectNames.get(thread.projectId) : undefined);
  const byRecent = (a: ThreadSummaryItem, b: ThreadSummaryItem) => b.updated - a.updated;
  const matched = threads.filter((thread) => {
    if (Boolean(thread.snoozedUntil && thread.snoozedUntil > Date.now()) !== showSnoozed) return false;
    return textMatch(thread) && passesFilter(thread);
  }).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || byRecent(a, b));
  const groupByProject = filter.group !== "recent";
  // Standalone list only; in the shell, features/sidebar lists these (R2a).
  const pinned = matched.filter((thread) => thread.pinned);
  const recent = groupByProject ? [] : matched.filter((thread) => !thread.pinned);
  const loose = groupByProject ? matched.filter((thread) => !thread.pinned && !hasProject(thread)) : [];
  const filtersOn = filterNarrows(filter);
  const visibleProjects = groupByProject ? projects.flatMap((project) => {
    const items = matched.filter((thread) => thread.projectId === project.id && !thread.pinned);
    return items.length > 0 || (!needle && !filtersOn) ? [{ project, items }] : [];
  }) : [];
  const archived = (archivedThreads ?? []).filter(textMatch).sort(byRecent);

  const reposKey = JSON.stringify([...new Set([
    ...projects.map((project) => project.primaryRepo),
    ...threads.map((thread) => thread.worktree?.repoPath),
  ].filter((repo): repo is string => Boolean(repo)))].sort());

  useEffect(() => {
    if (!isCodeFront) return;
    const controller = new AbortController();
    const repos = JSON.parse(reposKey) as string[];
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
      const results = await Promise.allSettled(repos.map(async (repo) => {
        const result = await apiFetch<{ prs?: ThreadPullRequest[] }>(`/api/forge/prs?cwd=${encodeURIComponent(repo)}&state=all`, { signal });
        return [repo, result?.prs ?? []] as const;
      }));
      inFlight = false;
      if (!controller.signal.aborted) setPrs(new Map(results.flatMap((result) => result.status === "fulfilled" ? [result.value] : [])));
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [isCodeFront, reposKey]);

  useEffect(() => {
    if (isCodeFront) onPullRequests?.(prs);
  }, [isCodeFront, prs, onPullRequests]);

  function row(thread: ThreadSummaryItem, opts?: { showProject?: boolean; archivedRow?: boolean }) {
    const active = thread.key === activeThreadKey;
    const state = sessionAttention(thread);
    const pill = thread.corrupt ? "已损坏" : thread.pendingApprovals ? "待审批" : thread.running ? "运行中" : thread.failed ? "失败" : "";
    const status = thread.corrupt ? "文件损坏，原文件已保留" : thread.pendingApprovals ? "等待审批" : thread.running ? "运行中" : thread.failed ? "失败" : "";
    const projName = opts?.showProject && thread.projectId ? projects.find((item) => item.id === thread.projectId)?.name : undefined;
    const branch = thread.worktree?.branch && thread.worktree.branch !== "local" ? thread.worktree.branch : undefined;
    const pr = branch && thread.worktree ? prs.get(thread.worktree.repoPath)?.find((candidate) =>
      candidate.headBranch === branch && candidate.headFromOrigin !== false
      && (!thread.worktree?.baseBranch || candidate.baseBranch === thread.worktree.baseBranch)) : undefined;
    // Local sessions share the repo's checked-out branch, so the chip only shows where it tells something apart.
    const showBranch = Boolean(branch && (thread.worktree?.mode === "worktree" || pr));
    const draft = hasDraft(thread.key);
    const tooltip = [thread.title || "新线程", projName, branch, status, draft ? "有未发送的草稿" : ""].filter(Boolean).join(" · ");
    return (
      <div key={thread.key} data-thread-key={thread.key} data-selected={active} className="crane-thread-row crane-hover-row crane-sr"
        onContextMenu={(event) => {
          if (renaming?.key === thread.key) return;
          if ((event.target as HTMLElement).closest?.("[role=menu]")) { event.preventDefault(); return; }
          event.preventDefault();
          rowMenuTriggerRef.current = (event.currentTarget.querySelector<HTMLButtonElement>("[data-row-menu-trigger]")) ?? null;
          setMenuPoint({ x: event.clientX, y: event.clientY });
          setMenuKey(thread.key);
        }}>
        {renaming?.key === thread.key ? <span className="crane-thread-select crane-sr-main">
          <span className="crane-sr-status" data-attention={state} aria-hidden><StatusDot attention="idle" decorative /></span>
          <input autoFocus aria-label="线程名称" maxLength={120} value={renaming.value} data-testid="thread-rename-input"
            className="min-w-0 flex-1 rounded-[var(--radius-sm)] border border-[var(--accent)] bg-transparent px-1.5 text-xs text-[var(--fg)] outline-none"
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setRenaming({ key: thread.key, value: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void commitRename(); }
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRename(); }
            }}
            onBlur={() => void commitRename()} />
        </span> : <button type="button" onClick={() => onSelectThread(thread)} aria-current={active ? "page" : undefined}
          className="crane-thread-select crane-sr-main" title={tooltip}>
          <span className="crane-sr-status" data-attention={state} aria-hidden>
            {state === "needsYou" ? <CircleAlert /> : state === "error" ? <CircleX /> : <StatusDot attention={state} decorative />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="crane-sr-line">
              <span className="crane-thread-title-text">{thread.title || "新线程"}</span>
              {draft && <span className="crane-sr-draft" title="有未发送的草稿" aria-label="草稿"><PenLine aria-hidden /></span>}
            </span>
            {(showBranch || pr || projName) && <span className="crane-sr-meta">
              {projName && <span className="crane-sr-proj">{projName}</span>}
              {showBranch && <span className="crane-sr-chip" data-kind="branch"><GitBranch aria-hidden />{branch}</span>}
              {thread.worktree?.mode === "worktree" && <span className="crane-sr-chip" data-kind="env">worktree</span>}
              {pr && <span className="crane-sr-chip" data-kind="pr" data-state={pr.state}><GitPullRequest aria-hidden />#{pr.number}</span>}
            </span>}
          </span>
          {status && <span className="sr-only">（{status}）</span>}
          {pill
            ? <Badge attention={state} aria-hidden>{pill}</Badge>
            : <span className="crane-row-meta crane-sr-time" aria-hidden>{shortAgo(thread.updated)}</span>}
        </button>}
        {renaming?.key !== thread.key && <span className="crane-thread-actions">
          {opts?.archivedRow ? (
            <button type="button" aria-label={`取消归档 ${thread.title}`} title="取消归档" className="crane-row-action"
              onClick={() => onUnarchiveThread?.(thread.key)}><ArchiveRestore /></button>
          ) : <>
            <button type="button" aria-pressed={Boolean(thread.pinned)} title={thread.pinned ? "取消置顶" : "置顶"}
              aria-label={`${thread.pinned ? "取消置顶" : "置顶"} ${thread.title}`}
              className="crane-row-action" onClick={() => onTogglePin(thread.key)}>
              <Pin />
            </button>
            <button type="button" aria-label={`延后 ${thread.title}`} title={thread.snoozedUntil && thread.snoozedUntil > Date.now() ? "取消延后" : "延后 1 小时"}
              className="crane-row-action" onClick={() => onSnoozeThread(thread.key)}><Clock3 /></button>
            <button type="button" aria-label={`归档 ${thread.title}`} title="归档（可在「已归档」里找回）"
              className="crane-row-action" onClick={() => onCloseThread(thread.key)}><Archive /></button>
          </>}
          {(onRenameThread || onDeleteThread) && <button type="button" data-row-menu-trigger aria-haspopup="menu" aria-expanded={menuKey === thread.key}
            aria-label={`更多操作 ${thread.title}`} title="更多" className="crane-row-action"
            onClick={(event) => { rowMenuTriggerRef.current = event.currentTarget; setMenuPoint(null); setMenuKey((key) => key === thread.key ? null : thread.key); }}>
            <MoreHorizontal />
          </button>}
        </span>}
        <Menu open={menuKey === thread.key} onClose={closeRowMenu} triggerRef={rowMenuTriggerRef} label={`${thread.title || "新线程"} 操作`}
          className="crane-pop-menu crane-pop-right" placement={{ at: menuPoint }}>
          {onRenameThread && <MenuItem className="crane-pop-item"
            onClick={() => setRenaming({ key: thread.key, value: thread.title || "" })}><PenLine aria-hidden />重命名</MenuItem>}
          {!opts?.archivedRow && <MenuItem className="crane-pop-item"
            onClick={() => onTogglePin(thread.key)}><Pin aria-hidden />{thread.pinned ? "取消置顶" : "置顶"}</MenuItem>}
          {!opts?.archivedRow && <MenuItem className="crane-pop-item"
            onClick={() => onCloseThread(thread.key)}><Archive aria-hidden />归档</MenuItem>}
          {onDeleteThread && <>
            <MenuSeparator className="crane-pop-sep" />
            <MenuItem className="crane-pop-item" data-danger="true" disabled={thread.running}
              title={thread.running ? "运行中的会话不能删除" : undefined}
              onClick={() => setDeleting(thread)}><Trash2 aria-hidden />删除…</MenuItem>
          </>}
        </Menu>
      </div>
    );
  }

  const runningCount = threads.filter((thread) => thread.running).length;
  const attentionCount = threads.filter((thread) => thread.pendingApprovals || thread.corrupt).length;
  const Root = (embedded ? "div" : "aside") as "aside";
  // R2a: inside the one shell the conversation list is features/sidebar; this component keeps only its dialogs,
  // the add-project action (项目 section header) and the 已归档 / 延后 views until P4 (TASKS R2-03) moves them.
  const actionsSlot = embedded ? navSlots?.codeActions ?? null : null;
  const portalTo = (target: HTMLElement | null, node: React.ReactElement) => target ? createPortal(node, target) : node;
  const snoozedCount = threads.filter((thread) => thread.snoozedUntil && thread.snoozedUntil > Date.now()).length;

  return (
    <Root
      ref={embedded ? undefined : asideRef as React.Ref<HTMLElement>}
      {...(embedded ? {} : sheet)}
      id={embedded ? undefined : paneIds("code").left}
      data-pane="code-left"
      data-embedded={embedded || undefined}
      className={embedded ? "crane-code-nav crane-sessions crane-embedded-list flex flex-col" : "crane-navigation crane-code-nav crane-sessions flex shrink-0 flex-col overflow-hidden"}
      aria-label="Code 项目与线程"
    >
      <div className="crane-nav-head">
        {/* Claude Code desktop: one primary "new session" row on top, then search + filter. */}
        {!embedded && <div className="crane-nav-new-row">
          <button type="button" onClick={() => start()} className="crane-nav-new" aria-label="新建线程" aria-keyshortcuts="Control+N" title="新建会话 (Ctrl+N)">
            <CraneQuill aria-hidden />
            <span className="crane-nav-new-label">新建会话</span>
            <kbd className="crane-kbd" aria-hidden>Ctrl+N</kbd>
          </button>
        </div>}
        {portalTo(actionsSlot, <div className={actionsSlot ? "flex items-center gap-0.5" : "flex items-center gap-1"}>
          {embedded ? (actionsSlot ? null : <span className="flex-1" />) : <label className="crane-nav-search">
            <Search className="text-[var(--fg-3)]" /><input ref={searchRef} type="search" aria-label="搜索线程" placeholder="搜索会话"
              className="min-w-0 flex-1 bg-transparent text-xs text-[var(--fg)] outline-none placeholder:text-[var(--fg-3)]" value={search} onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape" && search) { event.preventDefault(); event.stopPropagation(); setSearch(""); } }} />
            {search && <button type="button" className="crane-row-action" aria-label="清除搜索" title="清除搜索"
              onClick={() => { setSearch(""); searchRef.current?.focus(); }}><X /></button>}
          </label>}
          {!embedded && <div className="relative">
            <IconButton ref={filterTriggerRef} className="crane-sr-filter-btn" aria-label="筛选与分组" tooltip="筛选与分组" aria-haspopup="dialog"
              aria-expanded={filterOpen} data-on={filtersOn || filter.group !== "project"} onClick={() => setFilterOpen((v) => !v)}>
              <ListFilter />
            </IconButton>
            <Popover open={filterOpen} onClose={closeFilter} triggerRef={filterTriggerRef} className="crane-sr-popover" role="dialog" aria-label="筛选与分组" initialFocus="self">
              <FilterFields filter={filter} onChange={updateFilter} onDone={() => { setFilterOpen(false); filterTriggerRef.current?.focus(); }} />
            </Popover>
          </div>}
          <IconButton aria-label="添加项目" tooltip="添加项目" onClick={() => {
            setError("");
            setProjectPathError("");
            setCreating(false);
            setAddingProject(true);
          }}>
            <CraneProjectAdd />
          </IconButton>
        </div>)}
        {!embedded && <FilterChips filter={filter} onChange={updateFilter} />}
        <Dialog open={addingProject} onClose={() => setAddingProject(false)} title="添加项目" maxWidth="max-w-md" trackOverlay>
          <form noValidate onSubmit={(event) => void addProject(event)} className="grid gap-3">
            <input className={field} placeholder="项目名称（可选）" value={projectName} onChange={(event) => setProjectName(event.target.value)} />
            <div>
              <input ref={projectPathRef} className={field} aria-label="项目目录" aria-invalid={projectPathError ? "true" : "false"}
                aria-describedby={projectPathError ? projectPathErrorId : undefined} placeholder="本地目录或 wsl:// 路径"
                value={projectPath} onChange={(event) => { setProjectPath(event.target.value); if (projectPathError) setProjectPathError(""); }} />
              <FieldError id={projectPathErrorId} message={projectPathError} />
            </div>
            <Button type="submit" disabled={busy} variant="primary">添加项目</Button>
          </form>
        </Dialog>
        <Dialog open={creating} onClose={() => setCreating(false)} title="新建会话" maxWidth="max-w-md" trackOverlay>
          {/* R17.7 round 9: labelled fields (was a stack of unlabeled dropdowns), a live summary and the shared form footer. */}
          <form noValidate onSubmit={(event) => void createThread(event)} className="grid gap-3" data-testid="new-thread-form"><NewSessionKind projectId={projectChoice} onSwitch={() => setCreating(false)} />
            <div className={`grid gap-3 ${roles.length > 1 ? "sm:grid-cols-2" : ""}`}>
              <label className="crane-form-field">
                <span className="crane-form-field-label">关联项目</span>
                <select autoFocus data-autofocus aria-label="关联项目" className={selectField} value={projectChoice} onChange={(event) => setProjectChoice(event.target.value)}>
                  <option value="">默认工作区</option>
                  {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              {roles.length > 1 && (
                <label className="crane-form-field">
                  <span className="crane-form-field-label">执行配置</span>
                  <select aria-label="执行配置" className={selectField} value={roleId ?? ""} onChange={(event) => setRoleChoice(event.target.value)}>
                    {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
                  </select>
                </label>
              )}
            </div>
            {project && (
              <div className={`grid gap-3 ${useWorktree && git?.git ? "sm:grid-cols-2" : ""}`}>
                <label className="crane-form-field">
                  <span className="crane-form-field-label">工作目录</span>
                  <select aria-label="线程工作目录" className={selectField} value={useWorktree && git?.git ? "worktree" : "local"} onChange={(event) => setUseWorktree(event.target.value === "worktree")}>
                    <option value="local">本地目录{git?.current ? ` · ${git.current}` : ""}</option>
                    {git?.git && <option value="worktree">独立 Worktree</option>}
                  </select>
                </label>
                {useWorktree && git?.git && (
                  <label className="crane-form-field">
                    <span className="crane-form-field-label">基准分支</span>
                    <select aria-label="基准分支" className={selectField} value={branch} onChange={(event) => setBranch(event.target.value)}>
                      {[...new Set([branch, git.current, ...git.branches])].filter(Boolean).map((ref) => <option key={ref} value={ref}>{ref}</option>)}
                    </select>
                  </label>
                )}
              </div>
            )}
            <div className="crane-form-foot">
              <Button onClick={() => setCreating(false)}>取消</Button>
              <Button type="submit" disabled={!roleId} loading={busy} variant="primary">{busy ? "创建中…" : "创建会话"}</Button>
            </div>
          </form>
        </Dialog>
        <Dialog open={Boolean(deleting)} onClose={() => { if (!deleteBusy) setDeleting(null); }} title="删除会话" maxWidth="max-w-sm" trackOverlay>
          <div className="grid gap-4" data-testid="thread-delete-confirm">
            <p className="text-sm text-[var(--fg-2)]">确定删除「{deleting?.title || "新线程"}」吗？</p>
            <div className="flex justify-end gap-2">
              <Button data-autofocus disabled={deleteBusy} onClick={() => setDeleting(null)}>取消</Button>
              <Button variant="danger" disabled={deleteBusy} onClick={() => void confirmDelete()}>{deleteBusy ? "正在删除…" : "删除"}</Button>
            </div>
          </div>
        </Dialog>
        <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
      </div>
      {!embedded && (runningCount > 0 || attentionCount > 0) && <div className="crane-code-status-strip" role="status">
        {runningCount > 0 && <span><StatusDot attention="running" decorative />{runningCount} 个运行中</span>}
        {attentionCount > 0 && <span><StatusDot attention="needsYou" decorative />{attentionCount} 个待处理</span>}
      </div>}
      <div className="crane-code-tree min-h-0 flex-1 overflow-y-auto" role="navigation" aria-label="项目与线程">
        {/* In the shell both views replace the four sections (sidebar.css :has) and open from the settings menu. */}
        {showArchived || (embedded && showSnoozed) ? <section className="crane-sr-archived" data-view={showArchived ? "archived" : "snoozed"}>
          <div className="crane-sr-archived-head">
            <IconButton aria-label="返回会话列表" onClick={() => { setShowArchived(false); setShowSnoozed(false); }}><ChevronLeft /></IconButton>
            <h3 className="crane-code-section-label">{showArchived ? "已归档" : "延后"}</h3><span className="crane-row-meta tabular-nums">{showArchived ? archived.length : matched.length}</span>
          </div>
          {showArchived ? archived.map((t) => row(t, { showProject: true, archivedRow: true })) : matched.map((t) => row(t, { showProject: true }))}
        </section> : embedded ? null : <>
        {pinned.length > 0 && <section><h3 className="crane-code-section-label"><Pin aria-hidden />置顶</h3>{pinned.map((t) => row(t, { showProject: true }))}</section>}
        {recent.length > 0 && <section><h3 className="crane-code-section-label">最近</h3>{recent.map((t) => row(t, { showProject: true }))}</section>}
        {visibleProjects.length > 0 && <section>
          {visibleProjects.map(({ project: item, items }) => {
            // A collapsed project still opens when it holds the thread you are looking at.
            const open = Boolean(needle) || !collapsed.includes(item.id) || items.some((t) => t.key === activeThreadKey);
            const live = items.filter((t) => t.running).length;
            return <div key={item.id} className="crane-sr-project">
              <div className="crane-hover-row crane-nav-group crane-project-head">
                <button type="button" aria-expanded={open} title={item.primaryRepo}
                  onClick={() => setCollapsed((list) => list.includes(item.id) ? list.filter((id) => id !== item.id) : [...list, item.id])}
                  className="crane-project-toggle">
                  <ChevronRight aria-hidden className="crane-project-chevron" data-open={open} />
                  <span className="crane-project-mono" style={{ ["--project-color" as string]: item.color || "var(--fg-3)" }} aria-hidden>{Array.from(item.monogram || item.name)[0]}</span>
                  <span className="crane-project-name">{item.name}</span>
                  {live > 0 && <StatusDot attention="running" label={`${live} 个运行中`} />}
                  <span className="crane-row-meta tabular-nums crane-sr-count">{items.length}</span>
                </button>
                <button type="button" className="crane-row-action" aria-label={`在 ${item.name} 新建线程`} title={`在 ${item.name} 新建会话`} onClick={() => start(item.id)}><CraneQuill /></button>
              </div>
              {open && <div className="crane-collapse-in" data-project-threads={item.id}>
                {items.map((t) => row(t))}
                {item.scripts?.length > 0 && activeProject === item.id && <details className="px-2 py-1 text-[11px] text-[var(--fg-2)]">
                  <summary className="cursor-pointer">项目命令</summary>
                  {item.scripts.map((script) => <button type="button" key={script.id} onClick={() => onRunScript(item, script)}
                    title={script.command} className="mt-1 flex items-center gap-1 hover:text-[var(--accent)]"><Play />{script.label}</button>)}
                </details>}
              </div>}
            </div>;
          })}
        </section>}
        {loose.length > 0 && <section><h3 className="crane-code-section-label">{projects.length ? "其他" : "最近"}</h3>{loose.map((t) => row(t))}</section>}
        {matched.length === 0 && (needle || filtersOn || showSnoozed) && !(needle && visibleProjects.length) && <div className="px-3 py-2 text-xs text-[var(--fg-3)]" role="status" data-testid="thread-search-empty">
          <p>{needle ? `没有匹配「${search.trim()}」的会话` : filtersOn ? "没有匹配的会话" : "没有延后的会话"}</p>
          {needle && !embedded && <Button variant="ghost" size="sm" className="mt-2" onClick={() => { setSearch(""); searchRef.current?.focus(); }}>清除搜索</Button>}
        </div>}
        </>}
      </div>
      {!embedded && <footer className="crane-sr-foot">
        <button type="button" aria-pressed={showArchived} onClick={() => { setShowArchived((v) => !v); setShowSnoozed(false); }} className="crane-sr-foot-btn">
          <Archive aria-hidden />已归档{(archivedThreads?.length ?? 0) > 0 && <span className="tabular-nums">{archivedThreads!.length}</span>}
        </button>
        {(snoozedCount > 0 || threads.some((thread) => thread.snoozedUntil)) && <button type="button" aria-label="延后" aria-pressed={showSnoozed}
          onClick={() => { setShowSnoozed((value) => !value); setShowArchived(false); }} className="crane-sr-foot-btn">
          <Clock3 aria-hidden />延后{snoozedCount > 0 && <span className="tabular-nums">{snoozedCount}</span>}
        </button>}
        <span className="flex-1" />
        {hasClosedThreads && <button type="button" onClick={onRestoreClosedThread} className="crane-sr-foot-btn" title="恢复刚归档的会话 (Ctrl+Shift+T)" aria-label="恢复刚归档的会话"><ArchiveRestore aria-hidden /></button>}
      </footer>}
    </Root>
  );
}

function hasDraft(key: string): boolean {
  const saved = readWorkspacePreference<unknown>(`crane_code_draft:${key}`, "");
  return typeof saved === "string" && saved.trim().length > 0;
}

export { shortAgo } from "../../lib/time.ts";
