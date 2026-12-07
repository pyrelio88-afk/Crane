import { useMemo, useRef, useState } from "react";
import { ChevronRight, CraneQuill, Trash2 } from "../../components/Icons.tsx";
import { useAppStore } from "../../store/app-store.ts";
import type { ConversationTarget } from "../../lib/navigation.ts";
import { NEW_SESSION_IN_PROJECT_EVENT, type NewSessionInProjectDetail } from "../../lib/nav-slots.ts";
import { buildSidebar, type ProjectGroup, type SidebarEntry } from "./model.ts";
import { useSidebarSources, type SourceActions } from "./sources.ts";
import type { SidebarFolding } from "./ui-state.ts";
import { filterNarrows, type SessionFilter } from "./filter.ts";
import { SidebarRow } from "./SidebarRow.tsx";
import { SidebarSection } from "./SidebarSection.tsx";
import { ComputeEntry } from "./ComputeEntry.tsx";
import { ProjectDeleteDialog, type ProjectToDelete } from "./ProjectDeleteDialog.tsx";
import { rowActions } from "./bot-row-actions.ts";
import { onSidebarKeyDown, useRovingFocus } from "./roving.ts";
import "./sidebar.css";

const NO_ACTIONS: SourceActions = {};

function targetOf(entry: SidebarEntry): ConversationTarget {
  if (entry.kind === "code") return { kind: "code", roleId: entry.roleId ?? "", sessionId: entry.sessionId ?? "" };
  if (entry.kind === "room") return { kind: "room", roomId: entry.id };
  return { kind: "bot", botId: entry.botId ?? entry.id, ...(entry.kind === "bot-session" ? { sessionId: entry.id } : {}) };
}

interface SidebarSlots {
  codeActions: (element: HTMLElement | null) => void;
  /** The Code list's remaining parts (dialogs, the 已归档 / 延后 views opened from the settings menu) until P4 moves them here. */
  code: (element: HTMLElement | null) => void;
  /** The Bot list's dialogs and create flows; never shown in the column (its rows are the Bot section's). */
  bot: (element: HTMLElement | null) => void;
  botActions: (element: HTMLElement | null) => void;
}

/**
 * The one conversation list (R2a, ADR-0007; spec §4), top down: Bot · 项目 · 会话 — at most three foldable
 * sections sharing one head and one row component; no item is listed twice, so one row at most is ever selected. No Code/Bot split anywhere:
 * every row is a conversation and its avatar or official icon says who it is with. The Bot list (modes/bot) stays
 * mounted in a hidden host for its dialogs; its management actions sit in the 「云栖台」（算力舱 + Bot 库） entry under 项目.
 * iter-1203 群聊并入项目: there is no 群聊 section; a session with members is a row inside its project.
 */
export function UnifiedSidebar({ search, folding, slots, filter }: { search: string; folding: SidebarFolding; slots: SidebarSlots; filter?: SessionFilter }) {
  const code = useSidebarSources((s) => s.code);
  const bot = useSidebarSources((s) => s.bot);
  const mode = useAppStore((s) => s.mode);
  const hidden = useAppStore((s) => s.pendingDeletes);
  const root = useRef<HTMLDivElement>(null);
  const [deleting, setDeleting] = useState<ProjectToDelete | null>(null); // iter-1203 12-04: a project goes with its sessions
  useRovingFocus(root);
  const { model, now } = useMemo(() => {
    const at = Date.now();
    return { now: at, model: buildSidebar({
      threads: code?.threads ?? [], projects: code?.projects ?? [], roles: code?.roles,
      bots: bot?.bots ?? [], rooms: bot?.rooms ?? [], running: bot?.running, unread: bot?.unread, hidden, search, filter, now: at,
    }) };
  }, [code, bot, hidden, search, filter]);
  const activeKey = mode === "code" ? (code?.activeKey ? `code:${code.activeKey}` : null) : bot?.activeKey ?? null;
  const projects = code?.projects ?? [];
  // Searching or a narrowing filter opens the sections that hold a match; a section holding none is hidden whole
  // (Bot keeps its head, folded) — N-7, lean column 2026-12-03.
  const searching = Boolean(search.trim()) || Boolean(filter && filterNarrows(filter));
  const nothing = searching && !model.recents.length && !model.projects.length && !model.bots.length;
  const shown = (id: Parameters<SidebarFolding["sectionOpen"]>[0], count = 0) => searching ? count > 0 : folding.sectionOpen(id);
  const actionsOf = (entry: SidebarEntry) => rowActions(entry, (entry.kind === "code" ? code?.actions : bot?.actions) ?? NO_ACTIONS);
  const open = (entry: SidebarEntry) => useAppStore.getState().openConversation(targetOf(entry));
  const row = (entry: SidebarEntry) => <SidebarRow key={entry.key} entry={entry} active={entry.key === activeKey} projects={projects}
    actions={actionsOf(entry)} now={now} onOpen={open} />;

  const project = ({ project: item, entries }: ProjectGroup) => {
    // A folded project still opens while it holds the open conversation, or while searching. Its toggle then has
    // nothing to do: it is marked unavailable, says why, and a press writes no fold state (BU-05).
    const holdsActive = entries.some((entry) => entry.key === activeKey);
    const forcedOpen = searching || holdsActive;
    const expanded = forcedOpen || !folding.projectFolded(item.id);
    const forcedWhy = holdsActive ? "含当前对话，不能折叠" : "搜索或筛选时显示全部匹配，不能折叠";
    const bodyId = `crane-sb-project-${encodeURIComponent(item.id)}`;
    const detail: NewSessionInProjectDetail = { projectId: item.id };
    return <div key={item.id} className="crane-sb-project" data-project={item.id}>
      <div className="crane-sb-project-head">
        <button type="button" className="crane-sb-project-toggle" data-sb-nav tabIndex={-1} aria-expanded={expanded} aria-controls={bodyId}
          aria-keyshortcuts="Shift+Enter" aria-disabled={forcedOpen || undefined} title={forcedOpen ? forcedWhy : undefined}
          onClick={() => { if (!forcedOpen) folding.toggleProject(item.id); }}>
          <ChevronRight aria-hidden className="crane-project-chevron" data-open={expanded} />
          <span className="crane-project-mono" aria-hidden>{Array.from(item.monogram || item.name)[0]}</span>
          <span className="crane-sb-title">{item.name}</span>
          {/* Count only (mock): a dot here would read as the head's own status in the rows' status column (N-3). */}
          <span className="crane-sb-time tabular-nums" aria-label={`${entries.length} 个对话`}>{entries.length}</span>
        </button>
        <button type="button" tabIndex={-1} className="crane-row-action crane-sb-more" aria-label={`在 ${item.name} 新建会话`} title="在此项目新建会话（Shift+Enter）"
          onClick={() => window.dispatchEvent(new CustomEvent(NEW_SESSION_IN_PROJECT_EVENT, { detail }))}><CraneQuill /></button>
        <button type="button" tabIndex={-1} className="crane-row-action crane-sb-more crane-sb-project-delete" aria-label={`删除项目 ${item.name}`} title="删除项目（连同其中的会话，可在回收区恢复）"
          onClick={() => setDeleting({ id: item.id, name: item.name })}><Trash2 /></button>
      </div>
      {/* Always present so aria-controls points at it; rows mount only while unfolded (an empty project shows nothing, as in the mock). */}
      <div id={bodyId} className="crane-sb-project-body" role="group" aria-label={item.name} hidden={!expanded}>
        {expanded && entries.map(row)}
      </div>
    </div>;
  };

  return <div ref={root} className="crane-sb" onKeyDown={onSidebarKeyDown} data-testid="unified-sidebar">
    {/* Lean column (user, 2026-12-03): plain text heads, no item twice, an empty section shows nothing at all. The Bot
        list's import / archived actions live in the one 「云栖台」（算力舱 + Bot 库） entry under 项目 (iter-1203). */}
    <SidebarSection id="bot" label="Bot" open={shown("bot", model.bots.length)} onToggle={() => folding.toggleSection("bot")}>
      {model.bots.map(row)}
    </SidebarSection>
    <SidebarSection id="code" label="项目" open={shown("code", model.projects.length)} hidden={!model.projects.length}
      onToggle={() => folding.toggleSection("code")} actionsRef={slots.codeActions}>
      {model.projects.map(project)}
    </SidebarSection>
    {/* iter-1203: 算力舱 + Bot 库 merged into one entry, right under 项目 (群聊 merged into 项目, user 2026-12-03). */}
    <ComputeEntry actionsRef={slots.botActions} />
    <SidebarSection id="loose" label="会话" open={shown("loose", model.recents.length)} hidden={!model.recents.length} onToggle={() => folding.toggleSection("loose")}>
      {model.recents.map(row)}
    </SidebarSection>
    {nothing && <p className="crane-sb-empty" role="status" data-testid="sidebar-search-empty">
      {search.trim() ? `没有匹配「${search.trim()}」的对话` : "没有匹配筛选的对话"}</p>}
    <ProjectDeleteDialog project={deleting} onClose={() => setDeleting(null)} />
    <div ref={slots.bot} className="crane-sb-bot-host" data-slot="bot-host" hidden data-sb-foreign />
    <div ref={slots.code} className="crane-shell-slot crane-sb-code-extras" data-slot="code-extras" data-sb-foreign />
  </div>;
}
