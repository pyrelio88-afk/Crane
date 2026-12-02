/**
 * R17.6 · Code mode chrome.
 *
 *  - BranchToolbar + GitActionsControl for the centre top bar (T3 Code BranchToolbar.tsx / GitActionsControl.tsx idea, MIT)
 *  - CodeSidePanel: the right pane in two layers (Claude Code desktop session details + T3 Code RightPanelTabs, MIT):
 *      1. a pinned 「会话」 tab with reorderable detail cards: 环境 · 上下文 · 改动 +N −M · 计划 · 任务 · 子代理 · 连接器
 *      2. browser-style closable tool tabs: Diff · 终端 · 文件 · 预览 · 计划 · PR, with a context menu
 *         (重命名 / 复制标签 / 关闭其他 / 关闭右侧 / 关闭) and a 「+」 menu to open more.
 * Everything here reads real Crane endpoints; nothing is simulated.
 */
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Bot, Check, ChevronDown, CircleDashed, CircleDot, Cloud, Copy, FileCode2, FileDiff, Files, Folder, FolderGit2, GitBranch, GitCommitHorizontal, GitPullRequest, GripVertical, ListChecks, Maximize2, Minimize2, HardDrive, Monitor, MoreHorizontal, Plug, Plus, RefreshCw, ScrollText, Upload, X, CircleGauge, PanelsTopLeft, SquareTerminal } from "../../components/Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { paneIds } from "../../lib/layout.ts";
import { NEW_SESSION_IN_PROJECT_EVENT, OPEN_TOOL_EVENT } from "../../lib/nav-slots.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { useAppStore } from "../../store/app-store.ts";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import { StatusDot } from "../../components/ui/StatusDot.tsx";
import { Menu, MenuItem, MenuSeparator } from "../../components/ui/Menu.tsx";
import { Popover } from "../../components/ui/Popover.tsx";
import type { SheetProps } from "../../components/ui/Sheet.ts";
import { AgentWorkbench } from "./AgentWorkbench.tsx";
import type { SessionEventRecord } from "./AgentThreadView.tsx";
import type { AgentProject, ReviewCommentItem, ThreadSummaryItem } from "./types.ts";

/* ------------------------------------------------------------------ data hooks */

interface GitStatus { git: boolean; branch: string; ahead: number; behind: number; clean: boolean; entries: Array<{ path: string; x: string; y: string; untracked: boolean }> }
interface DiffSummary { path: string; added: number; removed: number; status: string }
interface SessionState {
  mode?: string;
  todo?: Array<{ id: string; text: string; status: string }>;
  plan?: { text?: string; plan?: string } | string | null;
  context?: { used: number; window: number; share: number; messages: number; tools: number; system: number };
  queued?: { count: number };
}

function useGitInfo(thread: ThreadSummaryItem | null, revision: number) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [files, setFiles] = useState<DiffSummary[]>([]);
  const reload = useCallback(async () => {
    if (!thread) return;
    const key = encodeURIComponent(thread.key);
    const [st, df] = await Promise.all([
      apiFetch<GitStatus>(`/api/worktrees/${key}/status`).catch(() => null),
      apiFetch<{ files?: DiffSummary[] }>(`/api/worktrees/${key}/diff`).catch(() => null),
    ]);
    setStatus(st);
    setFiles(df?.files ?? []);
  }, [thread?.key]);
  useEffect(() => { void reload(); }, [reload, revision]);
  return { status, files, reload };
}

export function changeTotals(files: ReadonlyArray<{ added: number; removed: number }>) {
  return files.reduce((acc, f) => ({ added: acc.added + (f.added || 0), removed: acc.removed + (f.removed || 0) }), { added: 0, removed: 0 });
}

/* ------------------------------------------------------------------ centre top bar */

export function BranchToolbar({ thread, project }: { thread: ThreadSummaryItem; project?: AgentProject }) {
  const revision = useAppStore((s) => s.workspaceRevision);
  const { status } = useGitInfo(thread, revision);
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<string[] | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const branch = status?.git ? status.branch : thread.worktree?.branch && thread.worktree.branch !== "local" ? thread.worktree.branch : "";
  const env = thread.worktree?.mode === "worktree" ? "worktree" : "local";
  useEffect(() => {
    if (!open || !project || branches) return;
    void apiFetch<{ branches: string[] }>(`/api/projects/${encodeURIComponent(project.id)}/branches`).then((r) => setBranches(r.branches ?? [])).catch(() => setBranches([]));
  }, [open, project?.id, branches]);
  return (
    <div className="crane-branchbar" role="group" aria-label="分支与环境">
      {project && <span className="crane-branchbar-proj" title={project.primaryRepo}>
        <span className="crane-project-mono" style={{ ["--project-color" as string]: project.color || "var(--fg-3)" }} aria-hidden>{Array.from(project.monogram || project.name)[0]}</span>
        {project.name}
      </span>}
      <div className="relative">
        <button ref={trigger} type="button" className="crane-branchbar-btn" aria-haspopup="menu" aria-expanded={open} disabled={!status?.git && !branch}
          title={status?.git ? `当前分支 ${branch}` : "不是 Git 仓库"} onClick={() => setOpen((v) => !v)}>
          <GitBranch aria-hidden /><span className="truncate">{branch || "无分支"}</span>
          {status?.git && (status.ahead > 0 || status.behind > 0) && <span className="crane-branchbar-sync tabular-nums">{status.ahead ? `↑${status.ahead}` : ""}{status.behind ? ` ↓${status.behind}` : ""}</span>}
          <ChevronDown aria-hidden className="opacity-60" />
        </button>
        <Menu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label="分支" className="crane-pop-menu">
          <p className="crane-pop-label">当前分支</p>
          <div className="crane-pop-item" role="menuitemradio" aria-checked="true" aria-disabled="true"><Check aria-hidden />{branch || "—"}</div>
          {project && <>
            <p className="crane-pop-label">以其他分支为基准新建 Worktree 会话</p>
            {branches === null ? <p className="crane-pop-note">读取中…</p> : branches.filter((b) => b !== branch).slice(0, 12).map((b) => (
              <MenuItem key={b} className="crane-pop-item" onClick={() => {
                window.dispatchEvent(new CustomEvent(NEW_SESSION_IN_PROJECT_EVENT, { detail: { projectId: project.id, worktree: true, baseBranch: b } }));
              }}><GitBranch aria-hidden />{b}</MenuItem>
            ))}
            {branches?.length === 1 && <p className="crane-pop-note">没有其他分支</p>}
          </>}
        </Menu>
      </div>
      <span className="crane-branchbar-env" data-env={env} title={thread.worktree?.worktreePath}>
        {env === "worktree" ? <FolderGit2 aria-hidden /> : <HardDrive aria-hidden />}{env === "worktree" ? "Worktree" : "本地"}
      </span>
    </div>
  );
}

export function GitActionsControl({ thread, onOpenTool }: { thread: ThreadSummaryItem; onOpenTool: (kind: ToolKind) => void }) {
  const revision = useAppStore((s) => s.workspaceRevision);
  const { status, files, reload } = useGitInfo(thread, revision);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const caret = useRef<HTMLButtonElement>(null);
  const commit = useRef<HTMLButtonElement>(null);
  const totals = changeTotals(files);
  const dirty = Boolean(status?.git && !status.clean);
  async function run(action: () => Promise<string>) {
    setBusy(true); setNote(null);
    try { setNote({ tone: "success", text: await action() }); await reload(); useAppStore.getState().refreshWorkspace(); }
    catch (problem) { setNote({ tone: "error", text: problem instanceof Error ? problem.message : "操作失败" }); }
    finally { setBusy(false); }
  }
  if (!status?.git) return null;
  return (
    <div className="crane-gitactions relative" role="group" aria-label="Git 操作">
      <button ref={commit} type="button" className="crane-gitactions-main" disabled={!dirty} title={dirty ? "提交改动" : "没有可提交的改动"} onClick={() => setOpen((v) => !v)}>
        <GitCommitHorizontal aria-hidden />提交
        {dirty && <span className="crane-diffstat"><span data-kind="add">+{totals.added}</span><span data-kind="del">−{totals.removed}</span></span>}
      </button>
      <button ref={caret} type="button" className="crane-gitactions-caret" aria-label="更多 Git 操作" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <ChevronDown />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} triggerRef={caret} toggleRefs={[commit]} className="crane-pop-menu crane-pop-right" role="dialog" aria-label="提交与推送">
        <form noValidate className="crane-commit-form" onSubmit={(event) => {
          event.preventDefault();
          if (!message.trim()) { setNote({ tone: "error", text: "请输入提交说明" }); return; }
          void run(async () => {
            await apiFetch(`/api/worktrees/${encodeURIComponent(thread.key)}/stage`, { method: "POST", body: "{}" });
            const res = await apiFetch<{ sha: string }>(`/api/worktrees/${encodeURIComponent(thread.key)}/commit`, { method: "POST", body: JSON.stringify({ message }) });
            setMessage("");
            return `已提交 ${String(res.sha ?? "").slice(0, 7)}`;
          });
        }}>
          <textarea className="crane-field" rows={2} aria-label="提交说明" placeholder="提交说明" value={message} onChange={(event) => setMessage(event.target.value)} />
          <p className="crane-pop-note">{files.length} 个文件 · <span className="crane-diffstat"><span data-kind="add">+{totals.added}</span><span data-kind="del">−{totals.removed}</span></span> · 将暂存全部改动</p>
          <Button type="submit" variant="primary" size="sm" disabled={busy || !dirty}><GitCommitHorizontal aria-hidden />全部暂存并提交</Button>
        </form>
        <div className="crane-pop-sep" role="separator" />
        <button type="button" className="crane-pop-item" disabled={busy}
          onClick={() => void run(async () => { await apiFetch(`/api/worktrees/${encodeURIComponent(thread.key)}/push`, { method: "POST", body: "{}" }); return "已推送到远端"; })}>
          <Upload aria-hidden />推送{status.ahead ? <span className="crane-pop-kbd tabular-nums">↑{status.ahead}</span> : null}
        </button>
        <button type="button" className="crane-pop-item" onClick={() => { setOpen(false); onOpenTool("pr"); }}>
          <GitPullRequest aria-hidden />创建 PR…
        </button>
        <button type="button" className="crane-pop-item" onClick={() => { setOpen(false); onOpenTool("diff"); }}>
          <FileDiff aria-hidden />查看 Diff
        </button>
        {note && <InlineBanner tone={note.tone} message={note.text} onDismiss={() => setNote(null)} dense className="mt-1.5" />}
      </Popover>
      {!open && note && <span className="crane-gitactions-note" data-tone={note.tone} role="status">{note.text}</span>}
    </div>
  );
}

/* ------------------------------------------------------------------ right pane */

export type ToolKind = "diff" | "terminal" | "files" | "preview" | "plan" | "pr";
export interface ToolTab { id: string; kind: ToolKind; label?: string }
const TOOL_META: Record<ToolKind, { label: string; icon: React.ComponentType<{ size?: number; "aria-hidden"?: boolean }> }> = {
  diff: { label: "Diff", icon: FileDiff },
  terminal: { label: "终端", icon: SquareTerminal },
  files: { label: "文件", icon: Files },
  preview: { label: "预览", icon: Monitor },
  plan: { label: "计划", icon: ListChecks },
  pr: { label: "PR 与工单", icon: GitPullRequest },
};
export const TOOL_KINDS = Object.keys(TOOL_META) as ToolKind[];
const TABS_KEY = "crane_code_tooltabs_v1";
const CARD_ORDER_KEY = "crane_code_detail_cards_v1";
export type TabState = { tabs: ToolTab[]; active: string };
const DEFAULT_TABS: TabState = { tabs: [{ id: "t-diff", kind: "diff" }, { id: "t-terminal", kind: "terminal" }], active: "details" };

/** Pure tab operations (exported for tests). */
export const tabOps = {
  open(state: TabState, kind: ToolKind, makeId: () => string): TabState {
    const existing = state.tabs.find((tab) => tab.kind === kind);
    if (existing) return { ...state, active: existing.id };
    const tab = { id: makeId(), kind };
    return { tabs: [...state.tabs, tab], active: tab.id };
  },
  duplicate(state: TabState, id: string, makeId: () => string): TabState {
    const index = state.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return state;
    const copy = { ...state.tabs[index], id: makeId(), label: `${state.tabs[index].label ?? TOOL_META[state.tabs[index].kind].label} 副本` };
    return { tabs: [...state.tabs.slice(0, index + 1), copy, ...state.tabs.slice(index + 1)], active: copy.id };
  },
  close(state: TabState, id: string): TabState {
    const index = state.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return state;
    const tabs = state.tabs.filter((tab) => tab.id !== id);
    const active = state.active !== id ? state.active : tabs[index]?.id ?? tabs[index - 1]?.id ?? "details";
    return { tabs, active };
  },
  closeOthers(state: TabState, id: string): TabState {
    return { tabs: state.tabs.filter((tab) => tab.id === id), active: id };
  },
  closeRight(state: TabState, id: string): TabState {
    const index = state.tabs.findIndex((tab) => tab.id === id);
    const tabs = state.tabs.slice(0, index + 1);
    return { tabs, active: tabs.some((tab) => tab.id === state.active) || state.active === "details" ? state.active : id };
  },
  rename(state: TabState, id: string, label: string): TabState {
    return { ...state, tabs: state.tabs.map((tab) => tab.id === id ? { ...tab, label: label.trim() || undefined } : tab) };
  },
};

let tabSeq = 0;
const newTabId = () => `t-${Date.now().toString(36)}-${++tabSeq}`;

/** Persisted tab state, tolerant of old/corrupt layouts (unknown kinds, duplicate ids, stale active id). */
export function readTabState(): TabState {
  const saved = readWorkspacePreference<TabState | null>(TABS_KEY, null);
  if (!saved || !Array.isArray(saved.tabs)) return DEFAULT_TABS;
  const seen = new Set<string>();
  const tabs = saved.tabs.filter((tab) => tab && typeof tab.id === "string" && TOOL_KINDS.includes(tab.kind) && !seen.has(tab.id) && Boolean(seen.add(tab.id)));
  const active = typeof saved.active === "string" && (saved.active === "details" || tabs.some((tab) => tab.id === saved.active)) ? saved.active : "details";
  return { tabs, active };
}

/**
 * Open a tool tab from anywhere (git menu, palette, shortcuts). The right pane may be closed and
 * unmounted, so the request is written to the persisted layout first; a mounted pane also hears the
 * event and focuses the same kind (tabOps.open is idempotent per kind), then the pane is opened.
 */
export function requestOpenTool(kind: ToolKind) {
  if (!TOOL_KINDS.includes(kind)) return;
  writeWorkspacePreference(TABS_KEY, tabOps.open(readTabState(), kind, newTabId));
  window.dispatchEvent(new CustomEvent(OPEN_TOOL_EVENT, { detail: { kind } }));
  useAppStore.getState().toggleWorkbench(true);
}

export function CodeSidePanel({ thread, project, events, running, checks, onAddReviewComment, onIssueThreadCreated, onClose, asideRef, drawerOpen, sheet }: {
  thread: ThreadSummaryItem;
  project?: AgentProject;
  events: SessionEventRecord[];
  running: boolean;
  checks?: Array<{ id: number; name?: string; ok?: boolean; output?: string }>;
  onAddReviewComment: (comment: ReviewCommentItem) => void;
  onIssueThreadCreated?: (created: any) => void;
  onClose?: () => void;
  asideRef?: React.RefObject<HTMLElement | null>;
  drawerOpen?: "true" | "false";
  /** Modal-drawer attributes from useSheet (narrow viewport). */
  sheet?: SheetProps;
}) {
  const [state, setState] = useState<TabState>(readTabState);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [addAnchor, setAddAnchor] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [wide, setWide] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const tabStrip = useRef<HTMLDivElement>(null);
  const addMenuId = useId();
  const addOpen = addAnchor !== null;
  const update = (next: TabState | ((prev: TabState) => TabState)) => setState((prev) => {
    const value = typeof next === "function" ? next(prev) : next;
    writeWorkspacePreference(TABS_KEY, value);
    return value;
  });
  const openTool = useCallback((kind: ToolKind) => update((prev) => tabOps.open(prev, kind, newTabId)), []);
  useEffect(() => {
    const onOpen = (event: Event) => {
      const kind = (event as CustomEvent<{ kind: ToolKind }>).detail?.kind;
      if (kind && TOOL_KINDS.includes(kind)) { openTool(kind); useAppStore.getState().toggleWorkbench(true); }
    };
    window.addEventListener(OPEN_TOOL_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_TOOL_EVENT, onOpen);
  }, [openTool]);

  const active = state.active === "details" || state.tabs.some((tab) => tab.id === state.active) ? state.active : "details";
  const activeTab = state.tabs.find((tab) => tab.id === active);
  const labelOf = (tab: ToolTab) => tab.label ?? TOOL_META[tab.kind].label;

  useEffect(() => {
    const strip = tabStrip.current;
    const selected = strip?.querySelector('[role="tab"][aria-selected="true"]');
    if (!strip || !selected) return;
    const viewport = strip.getBoundingClientRect();
    const tab = selected.getBoundingClientRect();
    if (tab.left < viewport.left) strip.scrollLeft -= viewport.left - tab.left;
    else if (tab.right > viewport.right) strip.scrollLeft += tab.right - viewport.right;
  }, [active, state.tabs, wide]);

  return (
    <aside
      ref={asideRef}
      data-open={drawerOpen}
      {...sheet}
      style={{ width: wide ? "min(62vw, 880px)" : "var(--bench-w)" }}
      aria-label="会话详情与工具"
      id={paneIds("code").right}
      data-pane="code-right"
      data-wide={wide}
      className="crane-workbench crane-drawer-right crane-cside flex shrink-0 flex-col overflow-hidden text-xs"
    >
      <div className="crane-ctab-bar">
        <div ref={tabStrip} className="crane-ctabs" role="tablist" aria-label="会话工具" onWheel={(event) => { if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY; }}>
        <button type="button" role="tab" aria-selected={active === "details"} data-tooltab="details" className="crane-ctab crane-ctab-home"
          onClick={() => update((prev) => ({ ...prev, active: "details" }))} title="会话详情">
          <PanelsTopLeft aria-hidden /><span>会话</span>
        </button>
        {state.tabs.map((tab) => {
          const Icon = TOOL_META[tab.kind].icon;
          return <div key={tab.id} className="crane-ctab" data-active={active === tab.id} data-tooltab={tab.kind}
            onContextMenu={(event) => {
              event.preventDefault();
              setAddAnchor(null);
              setMenu({ id: tab.id, x: event.clientX, y: event.clientY });
            }}
            onAuxClick={(event) => { if (event.button === 1) update((prev) => tabOps.close(prev, tab.id)); }}>
            {renaming?.id === tab.id ? (
              <input autoFocus className="crane-ctab-rename" aria-label="标签名称" value={renaming.value}
                onChange={(event) => setRenaming({ id: tab.id, value: event.target.value })}
                onBlur={() => { update((prev) => tabOps.rename(prev, tab.id, renaming.value)); setRenaming(null); }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { update((prev) => tabOps.rename(prev, tab.id, renaming.value)); setRenaming(null); }
                  if (event.key === "Escape") setRenaming(null);
                }} />
            ) : (
              <button type="button" role="tab" aria-selected={active === tab.id} className="crane-ctab-btn" title={labelOf(tab)}
                onClick={() => update((prev) => ({ ...prev, active: tab.id }))}
                onDoubleClick={() => setRenaming({ id: tab.id, value: labelOf(tab) })}>
                <Icon aria-hidden /><span>{labelOf(tab)}</span>
              </button>
            )}
            <button type="button" className="crane-ctab-x" aria-label={`关闭 ${labelOf(tab)}`} title="关闭 (中键)"
              onClick={() => update((prev) => tabOps.close(prev, tab.id))}><X /></button>
          </div>;
        })}
        </div>
        <div className="crane-ctab-add">
          <button ref={addButton} type="button" className="crane-ctab-plus" aria-label="打开工具" aria-haspopup="menu" aria-expanded={addOpen}
            aria-controls={addOpen ? addMenuId : undefined} title="打开工具" onClick={(event) => {
              setMenu(null);
              setAddAnchor(addOpen ? null : event.currentTarget.offsetLeft);
            }}><Plus aria-hidden /></button>
          <Menu id={addMenuId} open={addOpen} onClose={() => setAddAnchor(null)} triggerRef={addButton} label="打开工具" className="crane-pop-menu crane-ctab-addmenu"
            style={{ ["--crane-tool-menu-anchor" as string]: `${addAnchor}px` }}>
            {TOOL_KINDS.map((kind) => {
              const Icon = TOOL_META[kind].icon;
              const opened = state.tabs.some((tab) => tab.kind === kind);
              return <MenuItem key={kind} className="crane-pop-item" onClick={() => { openTool(kind); addButton.current?.focus(); }}>
                <Icon aria-hidden />{TOOL_META[kind].label}{opened && <span className="crane-pop-kbd">已打开</span>}
              </MenuItem>;
            })}
          </Menu>
        </div>
        <span className="flex-1" />
        <IconButton className="crane-ctab-tool" aria-pressed={wide} tooltip={wide ? "还原宽度" : "加宽面板"} aria-label={wide ? "还原宽度" : "加宽面板"} onClick={() => setWide((v) => !v)}>
          {wide ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
        {onClose && <IconButton className="crane-ctab-tool" aria-label="关闭审阅面板" tooltip="关闭 (Ctrl+Alt+B)" onClick={onClose}><X /></IconButton>}
      </div>
      {menu && (() => {
        const tab = state.tabs.find((t) => t.id === menu.id);
        if (!tab) return null;
        const index = state.tabs.findIndex((t) => t.id === menu.id);
        return <Menu open onClose={() => setMenu(null)} label={`${labelOf(tab)} 标签菜单`} className="crane-pop-menu crane-ctab-menu"
          placement={{ at: { x: menu.x, y: menu.y } }}>
          <MenuItem className="crane-pop-item" onClick={() => setRenaming({ id: tab.id, value: labelOf(tab) })}>重命名</MenuItem>
          <MenuItem className="crane-pop-item" onClick={() => update((prev) => tabOps.duplicate(prev, tab.id, newTabId))}><Copy aria-hidden />复制标签</MenuItem>
          <MenuSeparator className="crane-pop-sep" />
          <MenuItem className="crane-pop-item" disabled={state.tabs.length < 2} onClick={() => update((prev) => tabOps.closeOthers(prev, tab.id))}>关闭其他</MenuItem>
          <MenuItem className="crane-pop-item" disabled={index === state.tabs.length - 1} onClick={() => update((prev) => tabOps.closeRight(prev, tab.id))}>关闭右侧</MenuItem>
          <MenuItem className="crane-pop-item" onClick={() => update((prev) => tabOps.close(prev, tab.id))}>关闭</MenuItem>
        </Menu>;
      })()}
      <div className="crane-cside-body min-h-0 flex-1" role="tabpanel" aria-label={activeTab ? labelOf(activeTab) : "会话"}>
        {active === "details" && <SessionDetails thread={thread} project={project} events={events} running={running} onOpenTool={openTool} />}
        {activeTab?.kind === "diff" && <AgentWorkbench key={`diff:${thread.key}`} embedded thread={thread} activeTab="diff" onChangeTab={() => {}} onAddReviewComment={onAddReviewComment} checks={checks} />}
        {activeTab?.kind === "terminal" && <AgentWorkbench key={`term:${activeTab.id}:${thread.key}`} embedded thread={thread} activeTab="terminal" onChangeTab={() => {}} onAddReviewComment={onAddReviewComment} />}
        {activeTab?.kind === "pr" && <AgentWorkbench key={`pr:${thread.key}`} embedded thread={thread} activeTab="forge" onChangeTab={() => {}} onAddReviewComment={onAddReviewComment} onIssueThreadCreated={onIssueThreadCreated} />}
        {activeTab?.kind === "files" && <FilesTool key={`files:${thread.key}`} thread={thread} />}
        {activeTab?.kind === "preview" && <PreviewTool key={`preview:${activeTab.id}`} />}
        {activeTab?.kind === "plan" && <PlanTool thread={thread} events={events} />}
      </div>
    </aside>
  );
}

/* ---- 会话 tab: reorderable detail cards ---- */

type CardId = "environment" | "context" | "changes" | "plan" | "tasks" | "subagents" | "connectors";
const CARD_IDS: CardId[] = ["environment", "context", "changes", "plan", "tasks", "subagents", "connectors"];

export function reorderCards(order: CardId[], from: CardId, to: CardId): CardId[] {
  if (from === to) return order;
  const next = order.filter((id) => id !== from);
  next.splice(next.indexOf(to), 0, from);
  return next;
}

function useSessionState(thread: ThreadSummaryItem, running: boolean, revision: number) {
  const [state, setState] = useState<SessionState | null>(null);
  useEffect(() => {
    let live = true;
    void apiFetch<SessionState>(`/api/roles/${encodeURIComponent(thread.roleId)}/sessions/${encodeURIComponent(thread.sessionId)}/state`)
      .then((value) => { if (live) setState(value); }).catch(() => { if (live) setState(null); });
    return () => { live = false; };
  }, [thread.key, running, revision]);
  return state;
}

function planText(plan: SessionState["plan"]): string {
  if (!plan) return "";
  if (typeof plan === "string") return plan;
  return String(plan.text ?? plan.plan ?? "");
}

function SessionDetails({ thread, project, events, running, onOpenTool }: { thread: ThreadSummaryItem; project?: AgentProject; events: SessionEventRecord[]; running: boolean; onOpenTool: (kind: ToolKind) => void }) {
  const revision = useAppStore((s) => s.workspaceRevision);
  const { status, files } = useGitInfo(thread, revision);
  const session = useSessionState(thread, running, revision);
  const [mcp, setMcp] = useState<Array<{ name: string; state: string; tools?: string[]; error?: string }> | null>(null);
  const [order, setOrder] = useState<CardId[]>(() => {
    const saved = readWorkspacePreference<CardId[]>(CARD_ORDER_KEY, []);
    return [...saved.filter((id) => CARD_IDS.includes(id)), ...CARD_IDS.filter((id) => !saved.includes(id))];
  });
  const [dragging, setDragging] = useState<CardId | null>(null);
  useEffect(() => {
    let live = true;
    void apiFetch<Array<{ name: string; state: string; tools?: string[]; error?: string }>>(`/api/roles/${encodeURIComponent(thread.roleId)}/mcp`)
      .then((list) => { if (live) setMcp(Array.isArray(list) ? list : []); }).catch(() => { if (live) setMcp([]); });
    return () => { live = false; };
  }, [thread.roleId, revision]);
  const totals = changeTotals(files);
  const todo = session?.todo ?? [];
  const plan = planText(session?.plan);
  const subagents = useMemo(() => {
    const results = new Map(events.filter((e) => e.type === "tool_result" && e.callId).map((e) => [e.callId!, e]));
    return events.filter((e) => e.call && (e.call.name === "task" || e.call.name === "ask_role")).slice(-8).map((e) => ({
      id: e.call!.id, role: String(e.call!.args?.role ?? e.call!.args?.to ?? "子代理"), prompt: String(e.call!.args?.prompt ?? e.call!.args?.task ?? e.call!.args?.question ?? ""),
      done: results.has(e.call!.id), ok: results.get(e.call!.id)?.ok !== false,
    }));
  }, [events]);
  const ctx = session?.context;
  const branch = status?.git ? status.branch : thread.worktree?.branch;

  // One empty-value mark for every key/value row (was a mix of en and em dashes).
  const none = <span className="crane-dcard-none" aria-label="无">—</span>;
  const cards: Record<CardId, { title: string; icon: React.ReactNode; meta?: React.ReactNode; body: React.ReactNode; onOpen?: () => void }> = {
    environment: {
      title: "环境", icon: <FolderGit2 />,
      meta: <span className="crane-dcard-muted">{thread.worktree?.mode === "worktree" ? "Worktree" : "本地"}</span>,
      body: <dl className="crane-dcard-kv">
        <div><dt>项目</dt><dd>{project?.name ?? "默认工作区"}</dd></div>
        <div><dt>目录</dt><dd title={thread.worktree?.worktreePath ?? project?.primaryRepo}>{(thread.worktree?.worktreePath ?? project?.primaryRepo) ? <code>{shortPath((thread.worktree?.worktreePath ?? project?.primaryRepo)!)}</code> : none}</dd></div>
        <div><dt>分支</dt><dd>{branch ? <span className="inline-flex items-center gap-1"><GitBranch aria-hidden />{branch}</span> : none}{status?.git && status.ahead ? <span className="crane-dcard-muted"> ↑{status.ahead}</span> : null}</dd></div>
        {thread.worktree?.mode === "worktree" && <div><dt>基准</dt><dd>{thread.worktree.baseBranch}</dd></div>}
      </dl>,
    },
    context: {
      title: "上下文", icon: <CircleGauge />,
      meta: ctx?.window ? <span className="crane-dcard-muted tabular-nums">{Math.round(ctx.share * 100)}%</span> : undefined,
      body: ctx?.window ? <div>
        <div className="crane-ctx-bar" role="progressbar" aria-label="上下文用量" aria-valuemin={0} aria-valuemax={ctx.window} aria-valuenow={ctx.used}>
          <span data-part="system" style={{ width: `${(ctx.system / ctx.window) * 100}%` }} />
          <span data-part="tools" style={{ width: `${(ctx.tools / ctx.window) * 100}%` }} />
          <span data-part="messages" style={{ width: `${(ctx.messages / ctx.window) * 100}%` }} />
        </div>
        <p className="crane-dcard-line tabular-nums">{fmtTokens(ctx.used)} / {fmtTokens(ctx.window)} tokens</p>
        <p className="crane-ctx-legend"><i data-part="system" />系统 {fmtTokens(ctx.system)}<i data-part="tools" />工具 {fmtTokens(ctx.tools)}<i data-part="messages" />对话 {fmtTokens(ctx.messages)}</p>
      </div> : null,
    },
    changes: {
      title: "改动", icon: <FileDiff />, onOpen: () => onOpenTool("diff"),
      meta: files.length ? <span className="crane-diffstat"><span data-kind="add">+{totals.added}</span><span data-kind="del">−{totals.removed}</span></span> : undefined,
      body: files.length ? <ul className="crane-dcard-files">
        {files.slice(0, 5).map((f) => <li key={f.path}><span className="crane-file-status" data-status={f.status}>{f.status}</span><span className="crane-dcard-file">{f.path}</span>
          <span className="crane-diffstat"><span data-kind="add">+{f.added}</span><span data-kind="del">−{f.removed}</span></span></li>)}
        {files.length > 5 && <li className="crane-dcard-muted">还有 {files.length - 5} 个文件…</li>}
      </ul> : null,
    },
    plan: {
      title: "计划", icon: <ScrollText />, onOpen: plan ? () => onOpenTool("plan") : undefined,
      body: plan ? <p className="crane-dcard-clamp">{plan}</p> : null,
    },
    tasks: {
      title: "任务", icon: <ListChecks />,
      meta: todo.length ? <span className="crane-dcard-muted tabular-nums">{todo.filter((t) => t.status === "done").length}/{todo.length}</span> : undefined,
      body: todo.length ? <TodoList todo={todo} /> : null,
    },
    subagents: {
      title: "子代理", icon: <Bot />,
      meta: subagents.length ? <span className="crane-dcard-muted tabular-nums">{subagents.length}</span> : undefined,
      body: subagents.length ? <ul className="crane-dcard-list">
        {subagents.map((s) => <li key={s.id}><StatusDot attention={s.done ? (s.ok ? "doneUnread" : "error") : "running"} label={s.done ? (s.ok ? "已完成" : "失败") : "运行中"} />
          <span className="min-w-0 flex-1"><span className="block truncate font-medium">{s.role}</span>{s.prompt && <span className="crane-dcard-muted block truncate">{s.prompt}</span>}</span></li>)}
      </ul> : null,
    },
    connectors: {
      title: "连接器", icon: <Plug />,
      meta: mcp?.length ? <span className="crane-dcard-muted tabular-nums">{mcp.filter((m) => m.state === "ready").length}/{mcp.length}</span> : undefined,
      body: mcp?.length ? <ul className="crane-dcard-list">
        {mcp.map((m) => <li key={m.name}><StatusDot attention={m.state === "ready" ? "doneUnread" : m.error ? "error" : "idle"} label={m.state === "ready" ? "就绪" : m.error ? "出错" : `未就绪（${m.state}）`} />
          <span className="min-w-0 flex-1 truncate">{m.name}</span><span className="crane-dcard-muted">{m.tools?.length ? `${m.tools.length} 个工具` : m.state}</span></li>)}
      </ul> : null,
    },
  };

  return (
    <div className="crane-dcards" data-testid="session-details">
      {order.map((id) => {
        const card = cards[id];
        if (!card.body && !card.onOpen) return null;
        return <section key={id} className="crane-dcard" data-card={id} data-dragging={dragging === id} aria-label={card.title}
          draggable onDragStart={(event) => { setDragging(id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", id); }}
          onDragEnd={() => setDragging(null)}
          onDragOver={(event) => { if (dragging && dragging !== id) event.preventDefault(); }}
          onDrop={(event) => {
            event.preventDefault();
            if (!dragging) return;
            const next = reorderCards(order, dragging, id);
            setOrder(next); writeWorkspacePreference(CARD_ORDER_KEY, next); setDragging(null);
          }}>
          <header className="crane-dcard-head">
            <GripVertical aria-hidden className="crane-dcard-grip" />
            <span className="crane-dcard-icon" aria-hidden>{card.icon}</span>
            <h3>{card.title}</h3>
            <span className="flex-1" />
            {card.meta}
            {card.onOpen && <button type="button" className="crane-dcard-open" aria-label={`打开${card.title}`} onClick={card.onOpen}><MoreHorizontal /></button>}
          </header>
          {card.body && <div className="crane-dcard-body">{card.body}</div>}
        </section>;
      })}
    </div>
  );
}

function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : path;
}
function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

/* ---- tool bodies that AgentWorkbench does not already provide ---- */

function FilesTool({ thread }: { thread: ThreadSummaryItem }) {
  const [dir, setDir] = useState("");
  const [items, setItems] = useState<Array<{ name: string; dir: boolean; size: number }> | null>(null);
  const [file, setFile] = useState<{ path: string; text?: string | null; binary?: boolean; size: number } | null>(null);
  const [error, setError] = useState("");
  const base = `/api/roles/${encodeURIComponent(thread.roleId)}/files?session=${encodeURIComponent(thread.sessionId)}`;
  useEffect(() => {
    let live = true;
    setError("");
    void apiFetch<{ items?: Array<{ name: string; dir: boolean; size: number }> }>(`${base}&path=${encodeURIComponent(dir || ".")}`)
      .then((r) => { if (live) setItems(r.items ?? []); }).catch((problem: Error) => { if (live) { setItems([]); setError(problem.message); } });
    return () => { live = false; };
  }, [base, dir]);
  const crumbs = dir ? dir.split("/") : [];
  return <div className="crane-tool crane-files">
    <div className="crane-files-crumbs">
      <button type="button" onClick={() => { setDir(""); setFile(null); }}><Folder aria-hidden />根目录</button>
      {crumbs.map((part, i) => <React.Fragment key={i}><span aria-hidden>/</span><button type="button" onClick={() => { setDir(crumbs.slice(0, i + 1).join("/")); setFile(null); }}>{part}</button></React.Fragment>)}
    </div>
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense className="mx-2" />
    {file ? <div className="crane-files-view">
      <div className="crane-files-viewhead"><FileCode2 aria-hidden /><span className="truncate">{file.path}</span><IconButton aria-label="关闭文件" onClick={() => setFile(null)}><X /></IconButton></div>
      {file.binary || file.text == null ? <p className="crane-dcard-empty p-3">二进制文件，不显示内容（{file.size} 字节）</p>
        : <pre className="crane-files-pre">{file.text.split("\n").slice(0, 800).map((line, i) => <span key={i}><i>{i + 1}</i>{line || " "}{"\n"}</span>)}</pre>}
    </div> : <ul className="crane-files-list">
      {items === null ? <li className="crane-dcard-empty">读取中…</li> : items.length === 0 ? <li className="crane-dcard-empty">空目录</li> : items.map((item) => <li key={item.name}>
        <button type="button" onClick={() => {
          const path = dir ? `${dir}/${item.name}` : item.name;
          if (item.dir) setDir(path);
          else void apiFetch<{ path: string; text?: string | null; binary?: boolean; size: number }>(`${base}&path=${encodeURIComponent(path)}`).then(setFile).catch((problem: Error) => setError(problem.message));
        }}>
          {item.dir ? <Folder aria-hidden className="crane-files-dir" /> : <FileCode2 aria-hidden />}
          <span className="min-w-0 flex-1 truncate">{item.name}</span>
          {!item.dir && <span className="crane-dcard-muted tabular-nums">{item.size < 1024 ? `${item.size} B` : `${(item.size / 1024).toFixed(1)} KB`}</span>}
        </button>
      </li>)}
    </ul>}
  </div>;
}

function PreviewTool() {
  const [ports, setPorts] = useState<Array<{ port: number; url: string }> | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const load = useCallback(() => {
    void apiFetch<{ ports: Array<{ port: number; url: string }> }>("/api/ports").then((r) => setPorts(r.ports ?? [])).catch(() => setPorts([]));
  }, []);
  useEffect(() => { load(); }, [load]);
  return <div className="crane-tool crane-preview">
    <div className="crane-preview-bar">
      <Cloud aria-hidden />
      <select className="crane-select" aria-label="预览地址" value={url ?? ""} onChange={(event) => setUrl(event.target.value || null)}>
        <option value="">选择本机端口…</option>
        {(ports ?? []).map((p) => <option key={p.port} value={p.url}>{p.url}</option>)}
      </select>
      <IconButton aria-label="刷新" tooltip="刷新端口与页面" onClick={() => { load(); setNonce((n) => n + 1); }}><RefreshCw /></IconButton>
    </div>
    {url ? <iframe key={`${url}:${nonce}`} title="本机预览" src={url} className="crane-preview-frame" sandbox="allow-scripts allow-forms allow-same-origin" />
      : <p className="crane-dcard-empty p-4">{ports === null ? "正在查找本机监听端口…" : ports.length ? "选择端口预览" : "未发现本地监听端口"}</p>}
  </div>;
}

function TodoList({ todo }: { todo: NonNullable<SessionState["todo"]> }) {
  return <ul className="crane-todo">{todo.map((item) => <li key={item.id} data-status={item.status}>
    {item.status === "done" ? <Check aria-hidden /> : item.status === "in_progress" ? <CircleDot aria-hidden /> : <CircleDashed aria-hidden />}<span>{item.text}</span>
  </li>)}</ul>;
}

function PlanTool({ thread, events }: { thread: ThreadSummaryItem; events: SessionEventRecord[] }) {
  const revision = useAppStore((s) => s.workspaceRevision);
  const session = useSessionState(thread, false, revision + events.length);
  const plan = planText(session?.plan);
  const todo = session?.todo ?? [];
  return <div className="crane-tool crane-plan">
    {plan ? <pre className="crane-plan-text">{plan}</pre> : <p className="crane-dcard-empty">暂无计划</p>}
    {todo.length > 0 && <>
      <h4 className="crane-plan-h">待办</h4>
      <TodoList todo={todo} />
    </>}
  </div>;
}
