import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Bot, Code2, PanelRight, SquareTerminal } from "../../components/Icons.tsx";
import { apiFetch, connectTicketSSE, streamPostSSE, syncSessionTimeline, type CraneEventFrame, type SessionEventCursor } from "../../lib/api.ts";
import { useSheet } from "../../components/ui/Sheet.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { useAppStore } from "../../store/app-store.ts";
import { createPortal } from "react-dom";
import { DELETE_SESSION_EVENT, useNavSlots } from "../../lib/nav-slots.ts";
import { useSidebarSource } from "../../features/sidebar/sources.ts";
import { paneShortcutFor } from "../../lib/pane-shortcuts.ts";
import { streamStore } from "../../stream/stream-store.ts";
import { ResizablePane } from "../../components/ResizablePane.tsx";
import { BENCH_DRAWER_QUERY, DRAWER_QUERY, PANE_LIMITS, paneIds } from "../../lib/layout.ts";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { IconButton } from "../../components/ui/Button.tsx";
import { ProjectSidebar } from "./ProjectSidebar.tsx";
import { AgentThreadView, type SessionEventRecord } from "./AgentThreadView.tsx";
import { UnifiedComposer } from "./UnifiedComposer.tsx";
import { AgentWorkbench } from "./AgentWorkbench.tsx";
import { BranchToolbar, CodeSidePanel, GitActionsControl, requestOpenTool } from "./CodeChrome.tsx";
import type { BotItem, BotSessionItem } from "../../lib/types/bot.ts";
import { filedProjectId, type AgentProject, type CodeMessage, type ReviewCommentItem, type ThreadRuntime, type ThreadSummaryItem, type WorktreeBinding } from "./types.ts";
import { mergedWorktreePr, type ThreadPullRequest } from "./merged-pr.ts";

const THREAD_KEY = "crane_code_thread";
const META_STORAGE_KEY = "crane_agent_thread_meta";
type ThreadMeta = { pinned?: boolean; snoozedUntil?: number; closed?: boolean; mergedPrHandled?: string };

function saveThreadMeta(key: string, patch: ThreadMeta) {
  const meta = readWorkspacePreference<Record<string, ThreadMeta>>(META_STORAGE_KEY, {});
  meta[key] = { ...meta[key], ...patch };
  writeWorkspacePreference(META_STORAGE_KEY, meta);
}

type ThreadFromAPI = Partial<ThreadSummaryItem> & { role?: string; id?: string; kind?: string; turnStatus?: string; corrupt?: boolean };

export function AgentModeWorkspace({ startAreaRef }: { startAreaRef?: React.Ref<HTMLDivElement> } = {}) {
  const navigationOpen = useAppStore((s) => s.navigationOpen);
  const sideOpen = useAppStore((s) => s.sideOpen);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const workspaceRevision = useAppStore((s) => s.workspaceRevision);
  const pendingNavigation = useAppStore((s) => s.pendingNavigation);
  const clearNavigation = useAppStore((s) => s.clearNavigation);
  const [projects, setProjects] = useState<AgentProject[]>([]);
  const [roles, setRoles] = useState<Array<{ id: string; name: string; runtime?: unknown }>>([]);
  const [threads, setThreads] = useState<ThreadSummaryItem[]>([]);
  const [activeKey, setActiveKey] = useState(() => readWorkspacePreference<string | null>(THREAD_KEY, null));
  const [locateTarget, setLocateTarget] = useState<{ threadKey: string; eventId: string | number } | null>(null);
  const [closedStack, setClosedStack] = useState<ThreadSummaryItem[]>([]);
  const [archived, setArchived] = useState<ThreadSummaryItem[]>([]);
  const [terminalKey, setTerminalKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const loadVersion = useRef(0);
  const threadsRef = useRef<ThreadSummaryItem[]>(threads);
  threadsRef.current = threads;
  const navRef = useRef<HTMLElement>(null);

  const isFront = useAppStore((s) => s.mode === "code");
  // RB2: in the one shell the thread list is re-hosted in the shell column through a portal.
  const slots = useNavSlots();
  const renderNav = (node: React.ReactElement) => slots ? (slots.code ? createPortal(node, slots.code) : null) : node;
  const { sheetProps: navSheet } = useSheet({
    open: navigationOpen,
    modalWhen: DRAWER_QUERY,
    enabled: !slots && isFront,
    panelRef: navRef,
    triggerId: "crane-nav-trigger",
    onClose: () => useAppStore.getState().toggleNavigation(false),
  });

  const select = useCallback((key: string | null) => {
    setActiveKey(key);
    writeWorkspacePreference(THREAD_KEY, key);
    if (useAppStore.getState().navigationOpen) useAppStore.getState().toggleNavigation(false);
  }, []);

  const refresh = useCallback(async () => {
    const version = ++loadVersion.current;
    try {
      const [projectData, roleData, bindings, raw] = await Promise.all([
        apiFetch<{ projects: AgentProject[] }>("/api/projects"),
        apiFetch<Array<{ id: string; name: string; runtime?: unknown }>>("/api/roles"),
        apiFetch<{ bindings: WorktreeBinding[] }>("/api/worktrees"),
        apiFetch<ThreadFromAPI[]>("/api/threads"),
      ]);
      if (version !== loadVersion.current) return;
      const meta = readWorkspacePreference<Record<string, ThreadMeta>>(META_STORAGE_KEY, {});
      const worktrees = new Map(bindings.bindings.map((binding) => [binding.threadKey, binding]));
      const all: Array<ThreadSummaryItem & { archived?: boolean }> = Array.isArray(raw) ? raw.flatMap((item) => {
        const roleId = item.roleId ?? item.role;
        const sessionId = item.sessionId ?? item.id;
        if (item.kind === "room" || !roleId || !sessionId) return [];
        const key = `${roleId}/${sessionId}`;
        const worktree = worktrees.get(key);
        return [{ key, roleId, sessionId, worktree, projectId: filedProjectId(worktree),
          title: item.corrupt ? "无法读取的线程" : !item.title || item.title === sessionId ? "新线程" : item.title,
          corrupt: item.corrupt || undefined,
          updated: item.updated ?? 0, running: Boolean(item.running),
          failed: item.turnStatus === "error" || item.turnStatus === "budget",
          pendingApprovals: item.pendingApprovals, pinned: meta[key]?.pinned ?? item.pinned,
          snoozedUntil: meta[key]?.snoozedUntil, archived: Boolean(meta[key]?.closed),
        }];
      }) : [];
      setArchived(all.filter((thread) => thread.archived).sort((a, b) => b.updated - a.updated));
      const list = all.filter((thread) => !thread.archived);
      setProjects(projectData.projects);
      setRoles(roleData ?? []);
      setThreads(list.sort((a, b) => b.updated - a.updated));
      setActiveKey((key) => {
        const next = key && list.some((thread) => thread.key === key) ? key : list[0]?.key ?? null;
        if (key !== next) writeWorkspacePreference(THREAD_KEY, next);
        return next;
      });
      setError("");
    } catch (problem) {
      if (version === loadVersion.current) setError(problem instanceof Error ? problem.message : "工作区加载失败");
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void refresh(), 70);
    return () => clearTimeout(timer);
  }, [refresh, workspaceRevision]);

  useEffect(() => {
    if (!pendingNavigation || pendingNavigation.target.kind !== "code") return;
    const { roleId, sessionId, eventId } = pendingNavigation.target;
    const key = `${roleId}/${sessionId}`;
    saveThreadMeta(key, { closed: false });
    setClosedStack((prev) => prev.filter((item) => item.key !== key));
    setActiveKey(key);
    writeWorkspacePreference(THREAD_KEY, key);
    if (useAppStore.getState().navigationOpen) useAppStore.getState().toggleNavigation(false);
    if (eventId !== undefined) setLocateTarget({ threadKey: key, eventId });
    const known = threadsRef.current.some((item) => item.key === key);
    clearNavigation(pendingNavigation.nonce);
    if (eventId !== undefined || !known) void refresh();
  }, [pendingNavigation, clearNavigation, refresh]);

  useEffect(() => {
    const next = threads.reduce((soonest, thread) => thread.snoozedUntil && thread.snoozedUntil > Date.now()
      ? Math.min(soonest, thread.snoozedUntil) : soonest, Infinity);
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setThreads((list) => list.map((thread) => {
      if (!thread.snoozedUntil || thread.snoozedUntil > Date.now()) return thread;
      saveThreadMeta(thread.key, { snoozedUntil: undefined });
      return { ...thread, snoozedUntil: undefined };
    })), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [threads]);

  const restore = useCallback(() => {
    const latest = closedStack[0];
    if (!latest) return;
    saveThreadMeta(latest.key, { closed: false });
    setClosedStack((previous) => previous.slice(1));
    setArchived((list) => list.filter((item) => item.key !== latest.key));
    setThreads((previous) => previous.some((thread) => thread.key === latest.key) ? previous : [latest, ...previous]);
    useAppStore.getState().openConversation({ kind: "code", roleId: latest.roleId, sessionId: latest.sessionId });
  }, [closedStack]);

  const activeThread = threads.find((thread) => thread.key === activeKey);
  const activeThreadKey = activeThread?.key;
  const toggleTerminal = useCallback(() => {
    if (!activeThreadKey) return;
    setTerminalKey((current) => current === activeThreadKey ? null : activeThreadKey);
  }, [activeThreadKey]);

  useLayoutEffect(() => { // layout, not passive: Ctrl+J works from the first frame the thread's 终端 button is shown
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
      if (useAppStore.getState().mode !== "code") return;
      if (event.shiftKey && event.key.toLowerCase() === "t" && closedStack.length) {
        event.preventDefault();
        restore();
      }
      const pane = paneShortcutFor(event);
      if (activeThreadKey && (pane === "terminal" || pane === "terminalOrDetails")) {
        event.preventDefault();
        if (!event.repeat) toggleTerminal();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [activeThreadKey, closedStack.length, restore, toggleTerminal]);

  const archiveMergedThreads = useCallback((byRepo: ReadonlyMap<string, ThreadPullRequest[]>) => {
    const meta = readWorkspacePreference<Record<string, ThreadMeta>>(META_STORAGE_KEY, {});
    const toArchive = threadsRef.current.filter((thread) => {
      if (thread.key === activeKey || thread.pinned || thread.running || thread.pendingApprovals || thread.corrupt
        || meta[thread.key]?.closed || readWorkspacePreference(`crane_code_draft:${thread.key}`, "")) return false;
      const pr = mergedWorktreePr(thread.worktree, byRepo.get(thread.worktree?.repoPath ?? "") ?? []);
      if (!pr || meta[thread.key]?.mergedPrHandled === pr.url) return false;
      meta[thread.key] = { ...meta[thread.key], closed: true, mergedPrHandled: pr.url };
      return true;
    });
    if (!toArchive.length) return;
    const keys = new Set(toArchive.map((thread) => thread.key));
    writeWorkspacePreference(META_STORAGE_KEY, meta);
    setThreads((list) => list.filter((thread) => !keys.has(thread.key)));
    setArchived((list) => [...toArchive, ...list.filter((thread) => !keys.has(thread.key))]);
    useAppStore.getState().pushToast({
      tone: "info",
      message: toArchive.length === 1 ? `PR 已合并，已归档「${toArchive[0].title}」` : `PR 已合并，已归档 ${toArchive.length} 个会话`,
      actionLabel: "撤销",
      onAction: () => {
        for (const key of keys) saveThreadMeta(key, { closed: false });
        void refresh();
      },
    });
  }, [activeKey, refresh]);
  const activeLabel = activeThread ? activeThread.title || "新线程" : "";
  useEffect(() => {
    useAppStore.getState().setCurrentConversation("code", activeThread
      ? { target: { kind: "code", roleId: activeThread.roleId, sessionId: activeThread.sessionId }, label: activeLabel }
      : null);
  }, [activeThread?.roleId, activeThread?.sessionId, activeLabel]);

  const closeThread = (key: string) => {
    const target = threads.find((thread) => thread.key === key);
    if (!target) return;
    saveThreadMeta(key, { closed: true });
    setClosedStack((stack) => [target, ...stack].slice(0, 15));
    setArchived((list) => [target, ...list.filter((item) => item.key !== key)]);
    setThreads((list) => list.filter((thread) => thread.key !== key));
    if (activeKey === key) select(threads.find((thread) => thread.key !== key)?.key ?? null);
    useAppStore.getState().pushToast({
      tone: "info",
      message: `已归档会话「${target.title || "新线程"}」`,
      actionLabel: "撤销",
      onAction: () => {
        saveThreadMeta(key, { closed: false });
        setClosedStack((stack) => stack.filter((item) => item.key !== key));
        setArchived((list) => list.filter((item) => item.key !== key));
        setThreads((list) => (list.some((item) => item.key === key) ? list : [target, ...list].sort((a, b) => b.updated - a.updated)));
        useAppStore.getState().openConversation({ kind: "code", roleId: target.roleId, sessionId: target.sessionId });
      },
    });
  };
  const togglePin = (key: string) => setThreads((list) => list.map((thread) => {
    if (thread.key !== key) return thread;
    saveThreadMeta(key, { pinned: !thread.pinned });
    return { ...thread, pinned: !thread.pinned };
  }));
  const renameThread = async (key: string, title: string) => {
    const target = threads.find((item) => item.key === key) ?? archived.find((item) => item.key === key);
    if (!target) return;
    const result = await apiFetch<{ title: string }>(`/api/roles/${encodeURIComponent(target.roleId)}/sessions/${encodeURIComponent(target.sessionId)}`, {
      method: "PATCH", body: JSON.stringify({ title }),
    });
    if (result?.title) {
      const rename = (list: ThreadSummaryItem[]) => list.map((item) => item.key === key ? { ...item, title: result.title } : item);
      setThreads(rename);
      setArchived(rename);
    } else await refresh();
  };
  const snoozeThread = (key: string) => {
    const thread = threads.find((item) => item.key === key);
    const snoozedUntil = thread?.snoozedUntil && thread.snoozedUntil > Date.now() ? undefined : Date.now() + 60 * 60_000;
    saveThreadMeta(key, { snoozedUntil });
    setThreads((list) => list.map((item) => item.key === key ? { ...item, snoozedUntil } : item));
  };
  // R2a: the shell's unified list (features/sidebar) reads this workspace's sessions; row actions call back here.
  useSidebarSource("code", slots ? { threads, projects, roles, activeKey: isFront ? activeKey : null } : null, {
    togglePin: (entry) => togglePin(entry.id),
    archive: (entry) => closeThread(entry.id),
    rename: (entry, title) => renameThread(entry.id, title),
    snooze: (entry) => snoozeThread(entry.id),
    // Deleting goes through the Code list's own confirm dialog and onDeleteThread below (same path as its row menu).
    remove: (entry) => window.dispatchEvent(new CustomEvent(DELETE_SESSION_EVENT, { detail: { key: entry.id } })),
  });

  return (
    <div className="crane-workspace flex min-h-0 flex-1 overflow-hidden" data-navigation-open={navigationOpen} data-side-open={sideOpen} data-workbench-open={workbenchOpen && Boolean(activeThread)}>
      {!slots && <button type="button" className="crane-pane-backdrop" aria-label="关闭会话列表" onClick={() => useAppStore.getState().toggleNavigation(false)} />}
      <button type="button" className="crane-workbench-backdrop" aria-label="关闭审阅面板" onClick={() => useAppStore.getState().toggleWorkbench(false)} />
      {renderNav(<ProjectSidebar embedded={Boolean(slots)} externalSearch={slots?.search ?? ""} asideRef={navRef} sheet={navSheet} projects={projects} threads={threads} roles={roles} activeThreadKey={isFront ? activeKey : null} hasClosedThreads={Boolean(closedStack.length)}
        onPullRequests={archiveMergedThreads}
        onSelectThread={(thread) => useAppStore.getState().openConversation({ kind: "code", roleId: thread.roleId, sessionId: thread.sessionId })} onRestoreClosedThread={restore}
        onCloseThread={closeThread}
        onTogglePin={togglePin}
        onSnoozeThread={snoozeThread}
        onCreateThread={async ({ roleId, projectId, useWorktree, baseBranch }) => {
          const result = await apiFetch<{ id: string }>(`/api/roles/${encodeURIComponent(roleId)}/sessions`, {
            method: "POST", body: JSON.stringify({ projectId, worktree: useWorktree, baseBranch, greet: false }),
          });
          await refresh();
          useAppStore.getState().openConversation({ kind: "code", roleId, sessionId: result.id });
        }}
        onProjectCreated={() => void refresh()}
        archivedThreads={archived}
        onRenameThread={renameThread}
        onDeleteThread={(key) => {
          const target = threads.find((item) => item.key === key) ?? archived.find((item) => item.key === key);
          ++loadVersion.current; // Ignore lists started before the confirmed move.
          const meta = readWorkspacePreference<Record<string, ThreadMeta>>(META_STORAGE_KEY, {});
          delete meta[key];
          writeWorkspacePreference(META_STORAGE_KEY, meta);
          setThreads((list) => list.filter((item) => item.key !== key));
          setArchived((list) => list.filter((item) => item.key !== key));
          setClosedStack((stack) => stack.filter((item) => item.key !== key));
          if (activeKey === key) select(threads.find((item) => item.key !== key)?.key ?? null);
          useAppStore.getState().pushToast({ tone: "info", message: `已删除会话「${target?.title || "新线程"}」` });
        }}
        onUnarchiveThread={(key) => {
          const target = archived.find((item) => item.key === key);
          saveThreadMeta(key, { closed: false });
          setArchived((list) => list.filter((item) => item.key !== key));
          setClosedStack((stack) => stack.filter((item) => item.key !== key));
          if (target) {
            setThreads((list) => (list.some((item) => item.key === key) ? list : [target, ...list].sort((a, b) => b.updated - a.updated)));
            useAppStore.getState().openConversation({ kind: "code", roleId: target.roleId, sessionId: target.sessionId });
          }
        }}
        onRunScript={(project, script) => {
          if (!activeThread || activeThread.projectId !== project.id) return;
          const targetThreadKey = activeThread.key;
          void apiFetch<{ id?: string }>("/api/terminals", {
            method: "POST", body: JSON.stringify({ threadKey: targetThreadKey, cwd: script.cwd || activeThread.worktree?.worktreePath || project.primaryRepo, command: script.command }),
          }).then((created) => {
            if (created?.id) {
              const map = readWorkspacePreference<Record<string, string>>("crane_code_active_terms", {});
              writeWorkspacePreference("crane_code_active_terms", { ...map, [targetThreadKey]: created.id });
            }
            setTerminalKey(targetThreadKey);
            useAppStore.getState().refreshWorkspace();
          })
            .catch((problem: Error) => setError(problem.message));
        }}
      />)}
      {!slots && <div className="crane-left-resize"><ResizablePane cssVar="--side-w" defaultWidth={PANE_LIMITS.code.side.default} minWidth={PANE_LIMITS.code.side.min} maxWidth={PANE_LIMITS.code.side.max} direction="left" persistMode="code" ariaLabel="调整会话列表宽度" controls={paneIds("code").left} onCollapse={() => useAppStore.getState().toggleSidebar(false)} /></div>}
      {activeThread ? (
        <CodeConversation key={activeThread.key} thread={activeThread} project={projects.find((p) => p.id === activeThread.projectId)}
          terminalOpen={terminalKey === activeThread.key} onToggleTerminal={toggleTerminal}
          locateEventId={locateTarget?.threadKey === activeThread.key ? locateTarget.eventId : null}
          onLocated={() => setLocateTarget(null)}
          onProjectUpdated={() => void refresh()}
          onIssueThreadCreated={async (created) => {
            await refresh();
            if (created?.threadKey) {
              const slash = created.threadKey.indexOf("/");
              if (slash > 0) {
                useAppStore.getState().openConversation({
                  kind: "code",
                  roleId: created.threadKey.slice(0, slash),
                  sessionId: created.threadKey.slice(slash + 1),
                });
              } else {
                select(created.threadKey);
              }
            }
          }}
          workspaceError={error} />
      ) : (
        <main className="crane-main flex min-w-0 flex-1 flex-col items-center justify-center-safe overflow-y-auto p-4 sm:p-8">
          <div ref={startAreaRef} className="w-full max-w-md text-center">
            <Code2 className="mx-auto mb-3 text-[var(--accent)]" />
            <h1 className="text-xl font-semibold">开始一个开发线程</h1>
            <InlineBanner tone="error" message={error} onDismiss={() => setError("")} className="mt-3 text-left" />
          </div>
        </main>
      )}
    </div>
  );
}

function CodeConversation({ thread, project, terminalOpen, onToggleTerminal, locateEventId, onLocated, onProjectUpdated, onIssueThreadCreated, workspaceError }: {
  thread: ThreadSummaryItem;
  project?: AgentProject;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  locateEventId?: string | number | null;
  onLocated?: () => void;
  onProjectUpdated: () => void;
  onIssueThreadCreated: (created: { threadKey?: string }) => void;
  workspaceError: string;
}) {
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const toggleWorkbench = useAppStore((s) => s.toggleWorkbench);
  const revision = useAppStore((s) => s.workspaceRevision);
  const [events, setEvents] = useState<SessionEventRecord[]>([]);
  const [runtime, setRuntime] = useState<ThreadRuntime | null>(null);
  const [running, setRunning] = useState(thread.running);
  const [timelineDisconnected, setTimelineDisconnected] = useState(false);
  const [comments, setComments] = useState<ReviewCommentItem[]>(() => readWorkspacePreference(`crane_code_comments:${thread.key}`, []));
  const [liveTurn, setLiveTurn] = useState<string | null>(null);
  const [queued, setQueued] = useState<Array<{ id: string; text: string; status?: "queued" | "failed" | "paused"; error?: string; steer?: boolean }>>([]);
  const [pendingStarter, setPendingStarter] = useState<{ nonce: number; text: string } | null>(null);
  const starterNonce = useRef(0);
  const lastId = useRef(0);
  const timelineEpoch = useRef<string | undefined>(undefined);
  const live = useRef<string | null>(null);
  const stableTurns = useRef(new Map<number, string>());
  const workbenchRef = useRef<HTMLElement>(null);
  const isFront = useAppStore((s) => s.mode === "code");
  const { mounted: workbenchMounted, openAttr: workbenchOpenAttr, sheetProps: workbenchSheet } = useSheet({
    open: workbenchOpen,
    modalWhen: BENCH_DRAWER_QUERY,
    enabled: isFront,
    panelRef: workbenchRef,
    triggerId: "crane-workbench-trigger",
    onClose: () => toggleWorkbench(false),
    inert: [".crane-main", ".crane-navigation"],
  });

  const sessionPath = `/api/roles/${encodeURIComponent(thread.roleId)}/sessions/${encodeURIComponent(thread.sessionId)}`;
  const switchPath = `/api/threads/${encodeURIComponent(thread.key)}/switch-runtime`;

  function updateComments(next: ReviewCommentItem[]) {
    setComments(next);
    writeWorkspacePreference(`crane_code_comments:${thread.key}`, next);
  }

  const updateQueue = useCallback(() => apiFetch<{ items: Array<{ id: string; text: string; status?: "queued" | "failed" | "paused"; error?: string; steer?: boolean }> }>(`${sessionPath}/queue`)
    .then((result) => setQueued(result.items ?? [])).catch(() => {}), [sessionPath]);

  const syncAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    syncAbortRef.current = controller;
    return () => controller.abort();
  }, []);

  const ingestBatch = useCallback((batch: readonly CraneEventFrame[], options?: { replay?: boolean; replace?: boolean }) => {
    const replay = options?.replay ?? false;
    const replace = options?.replace ?? false;
    if (replace) {
      if (live.current) streamStore.finishTurn(live.current);
      live.current = null;
      stableTurns.current.clear();
      setLiveTurn(null);
      lastId.current = 0;
    }
    const added: SessionEventRecord[] = [];
    let shouldRefreshOnDone = false;
    for (const event of batch) {
      if (event.type === "session_state" && typeof event.running === "boolean") {
        setRunning(event.running);
        setTimelineDisconnected(false);
        continue;
      }
      if ((event.type === "delta" || event.type === "thought") && typeof event.text === "string") {
        if (!live.current) {
          live.current = `${thread.key}:live:${lastId.current}`;
          streamStore.seed(live.current, "", "", false);
          setLiveTurn(live.current);
        }
        if (event.snapshot) streamStore.seed(live.current, event.text, "", false);
        else streamStore.pushDelta(live.current, event.type === "delta" ? "text" : "reasoning", event.text);
        continue;
      }
      if (typeof event.id !== "number" || event.id <= lastId.current) continue;
      lastId.current = event.id;
      let decorated = event as unknown as SessionEventRecord;
      if (event.type === "assistant" && live.current) {
        stableTurns.current.set(event.id, live.current);
        decorated = { ...decorated, stableTurnId: live.current };
        streamStore.finishTurn(live.current, event.text, event.reasoning);
        live.current = null;
        setLiveTurn(null);
      } else if (event.type === "done" || event.type === "user") {
        if (live.current) streamStore.finishTurn(live.current);
        live.current = null;
        setLiveTurn(null);
      } else if (event.type === "assistant" && stableTurns.current.has(event.id)) {
        decorated = { ...decorated, stableTurnId: stableTurns.current.get(event.id) };
      }
      if (event.type === "user") {
        if (!replay) setRunning(true);
        if (event.roleCardId !== undefined) setRuntime((value) => value ? { ...value, roleCardId: event.roleCardId } : value);
      }
      if (event.type === "done" && !replay) {
        setRunning(false);
        shouldRefreshOnDone = true;
      }
      if (event.type === "mode") setRuntime((value) => value ? { ...value, mode: event.mode } : value);
      added.push(decorated);
    }
    if (shouldRefreshOnDone) {
      void updateQueue();
      void apiFetch<ThreadRuntime>(switchPath).then(setRuntime).catch(() => {});
    }
    if (replace) setEvents(added);
    else if (added.length) setEvents((list) => [...list, ...added]);
  }, [thread.key, updateQueue, switchPath]);

  const ingest = useCallback((event: CraneEventFrame, replay = false) => {
    ingestBatch([event], { replay });
  }, [ingestBatch]);

  const syncTimeline = useCallback((signal: AbortSignal) => syncSessionTimeline<SessionEventRecord>(
    sessionPath,
    { id: lastId.current, epoch: timelineEpoch.current },
    (pageEvents, cursor: SessionEventCursor, replace) => {
      ingestBatch(pageEvents, { replay: true, replace });
      timelineEpoch.current = cursor.epoch;
    },
    signal,
  ), [sessionPath, ingestBatch]);

  useEffect(() => {
    const prepare = async (signal: AbortSignal) => {
      const result = await syncTimeline(signal);
      setRunning(result.running);
      if (!result.running && live.current) {
        streamStore.finishTurn(live.current);
        live.current = null;
        setLiveTurn(null);
      }
      const params = new URLSearchParams({ since: String(result.cursor.id) });
      if (result.cursor.epoch) params.set("epoch", result.cursor.epoch);
      return `${sessionPath}/events?${params}`;
    };
    const fallback = new AbortController();
    const disconnect = typeof EventSource === "undefined"
      ? (void prepare(fallback.signal).catch(() => {}), () => {})
      : connectTicketSSE(prepare, ingest, (status) => {
        if (status === "closed") setTimelineDisconnected(true);
        if (status === "open" && !timelineEpoch.current) setTimelineDisconnected(false);
      });
    return () => {
      fallback.abort();
      disconnect();
      if (live.current) streamStore.finishTurn(live.current);
    };
  }, [sessionPath, ingest, syncTimeline]);

  useEffect(() => {
    let active = true;
    apiFetch<ThreadRuntime>(switchPath).then((result) => { if (active) setRuntime(result); }).catch(() => {});
    void updateQueue();
    return () => { active = false; };
  }, [switchPath, revision, updateQueue]);

  async function send(message: CodeMessage) {
    if (running) {
      await apiFetch(`${sessionPath}/queue`, {
        method: "POST",
        body: JSON.stringify({ ...message, steer: runtime?.canSteer === true && message.roleCardId === undefined && !message.images?.length }),
      });
      void updateQueue();
      return;
    }
    setRunning(true);
    await new Promise<void>((accept, reject) => {
      void streamPostSSE(`${sessionPath}/messages`, message, (frame) => {
        if (frame.data) {
          accept();
          if (typeof EventSource === "undefined") ingest(frame.data);
        }
      }).then(accept, (error) => {
        setRunning(false);
        reject(error);
      }).finally(() => {
        if (typeof EventSource === "undefined") {
          const signal = syncAbortRef.current?.signal ?? new AbortController().signal;
          void syncTimeline(signal).then((result) => setRunning(result.running)).catch(() => setRunning(false));
        }
        useAppStore.getState().refreshWorkspace();
      });
    });
  }

  async function mentionBot(payload: { bot: BotItem; prompt: string }) {
    return apiFetch<{ session: BotSessionItem }>(
      `/api/threads/${encodeURIComponent(thread.roleId)}/${encodeURIComponent(thread.sessionId)}/mention-bot`,
      {
        method: "POST",
        body: JSON.stringify({
          botId: payload.bot.id,
          prompt: payload.prompt,
          threadTitle: thread.title,
        }),
      },
    );
  }

  const displayEvents = liveTurn ? [...events, { id: 0, type: "assistant", liveTurnId: liveTurn }] : events;
  return (
    <>
      <main className="crane-main flex min-w-0 flex-1 flex-col overflow-hidden">
        <InlineBanner tone="error" message={workspaceError} dense className="crane-stage-top mx-4 mt-2" />
        {timelineDisconnected && <p role="status" className="crane-sync-note crane-stage-top mx-4">连接中断，正在重新同步会话…</p>}
        <AgentThreadView thread={thread} events={displayEvents} projectName={project?.name} running={running}
          locateEventId={locateEventId} onLocated={onLocated}
          onPickStarter={(prompt) => setPendingStarter({ nonce: ++starterNonce.current, text: prompt })}
          onCheckpointCaptured={() => useAppStore.getState().refreshWorkspace()}
          branchBar={<BranchToolbar thread={thread} project={project} />}
          gitActions={<GitActionsControl thread={thread} onOpenTool={requestOpenTool} />}
          actionButtons={<>
            <IconButton tooltip="终端 (Ctrl+J / Ctrl+`)" aria-label="终端" aria-pressed={terminalOpen} onClick={onToggleTerminal}><SquareTerminal /></IconButton>
            <IconButton tooltip="带到 Bot 讨论：选中的文字，没选就带最后一条回复" aria-label="带到 Bot"
              onClick={() => useAppStore.getState().handoffToBot({ id: `handoff-${thread.key}-${Date.now()}`, sourceLabel: `Code · ${thread.title || "新线程"}`, text: handoffText(events, thread.title) })}><Bot /></IconButton>
            <IconButton className="crane-thread-workbench-toggle" tooltip="变更与审阅" aria-label="变更与审阅" aria-pressed={workbenchOpen} onClick={() => toggleWorkbench()}><PanelRight /></IconButton>
          </>}
        />
        {queued.length > 0 && <div className="mx-auto w-full max-w-[760px] space-y-1 px-3 pb-1 text-xs text-[var(--fg-2)] sm:px-5">
          {queued.map((item) => (
            <div className={`flex items-center gap-2 rounded-[var(--radius-sm)] px-3 py-1.5 ${item.status === "failed" ? "border border-[var(--err)]/35 bg-[var(--err)]/8 text-[var(--fg)]" : item.status === "paused" ? "border border-[var(--warn)]/35 bg-[var(--warn)]/8 text-[var(--fg)]" : ""}`} key={item.id}>
              <span className="min-w-0 flex-1 truncate">
                {item.status === "failed" ? "启动失败 · " : item.status === "paused" ? "待继续 · " : item.steer ? "实时补充 · " : "排队中 · "}
                {item.text}
                {item.error ? `（${item.error}）` : ""}
              </span>
              {(item.status === "failed" || item.status === "paused") && (
                <button
                  type="button"
                  className="shrink-0 font-medium text-[var(--accent)] hover:underline"
                  onClick={() => void apiFetch(`${sessionPath}/queue/${encodeURIComponent(item.id)}/retry`, { method: "POST" })
                    .then(() => { void updateQueue(); useAppStore.getState().refreshWorkspace(); })
                    .catch(() => void updateQueue())}
                >
                  {item.status === "paused" ? "继续发送" : "重试"}
                </button>
              )}
              <button
                type="button"
                className="shrink-0 hover:text-[var(--err)]"
                onClick={() => void apiFetch(`${sessionPath}/queue/${encodeURIComponent(item.id)}`, { method: "DELETE" }).then(updateQueue)}
              >
                撤回
              </button>
            </div>
          ))}
        </div>}
        <UnifiedComposer thread={thread} project={project} runtime={runtime} running={running} reviewComments={comments}
          pendingStarter={pendingStarter}
          onRemoveComment={(id) => updateComments(comments.filter((comment) => comment.id !== id))}
          onClearComments={() => updateComments([])} onSend={send} onMentionBot={mentionBot} onRuntimeUpdated={setRuntime} onProjectUpdated={onProjectUpdated}
          onCancel={() => apiFetch(`${sessionPath}/cancel`, { method: "POST" })} />
        {terminalOpen && <AgentWorkbench thread={thread} activeTab="terminal" onChangeTab={() => {}} onAddReviewComment={() => {}} terminalDock onClose={onToggleTerminal} />}
      </main>
      {workbenchMounted && (
        <>
          {workbenchOpen && <div className="crane-right-resize"><ResizablePane cssVar="--bench-w" defaultWidth={PANE_LIMITS.code.bench.default} minWidth={PANE_LIMITS.code.bench.min} maxWidth={PANE_LIMITS.code.bench.max} direction="right" persistMode="code" ariaLabel="调整工作台宽度" controls={paneIds("code").right} onCollapse={() => toggleWorkbench(false)} /></div>}
          <CodeSidePanel
            asideRef={workbenchRef}
            drawerOpen={workbenchOpenAttr}
            sheet={workbenchSheet}
            thread={thread}
            project={project}
            events={events}
            running={running}
            onClose={() => toggleWorkbench(false)}
            checks={events.filter((event) => event.type === "tool_result" && /\b(?:test|typecheck|lint|check)\b/i.test(String(events.find((call) => call.call?.id === event.callId)?.call?.args?.command ?? ""))).slice(-12)}
            onAddReviewComment={(comment) => updateComments([...comments, comment])}
            onIssueThreadCreated={onIssueThreadCreated}
          />
        </>
      )}
    </>
  );
}

const HANDOFF_LIMIT = 4000;
/** What "带到 Bot" carries: the user's selection inside the transcript, else the latest reply, else the thread title. */
export function handoffText(events: ReadonlyArray<{ type?: string; text?: string }>, title: string): string {
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  const anchor = selection?.anchorNode instanceof Element ? selection.anchorNode : selection?.anchorNode?.parentElement;
  const picked = selection && !selection.isCollapsed && anchor?.closest(".crane-main") ? selection.toString().trim() : "";
  const latest = [...events].reverse().find((event) => event.type === "assistant" && typeof event.text === "string" && event.text.trim())?.text?.trim();
  const text = picked || latest || `Code 线程「${title || "新线程"}」`;
  return text.length > HANDOFF_LIMIT ? `${text.slice(0, HANDOFF_LIMIT)}…` : text;
}
