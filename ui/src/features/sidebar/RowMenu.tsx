import type { RefObject } from "react";
import { Archive, Check, Clock3, FolderInput, FolderMinus, PenLine, Pin, Trash2 } from "../../components/Icons.tsx";
import { ProjectMark } from "../../components/ProjectMark.tsx";
import { Menu, MenuItem, MenuSeparator, Submenu } from "../../components/ui/Menu.tsx";
import { noteReturnFocus } from "../../components/ui/layer.ts";
import { focusNeighbor, navIndex, rowNav } from "./roving.ts";
import type { ProjectInput, SidebarEntry } from "./model.ts";
import type { SourceActions } from "./sources.ts";

/**
 * A row's 「…」 menu (R2a; R2b-1 on the Menu primitive). Placement, dismissal, roving focus and Esc come from
 * components/ui/Menu. 「移到项目…」 is a Submenu (hover delay + safe triangle on desktop, inline on touch / narrow).
 * Items appear only when the entry's source can perform them, so a Code session (filed by its working directory)
 * never offers a move.
 */
export function RowMenu({ entry, projects, actions, triggerRef, onClose, onRename }: {
  entry: SidebarEntry;
  projects: readonly ProjectInput[];
  actions: SourceActions;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onRename: () => void;
}) {
  /**
   * Closes the menu, runs the action, then settles focus (R2a S-2):
   *   · "row" — back on this row's 「…」; an action that moves the row out of the list (延后, 归档, 移到被折叠的项目)
   *     leaves focus on the neighbouring row instead.
   *   · "dialog" — the action opens its own dialog (删除…): the row's main button takes focus first, so the dialog
   *     hands focus back to the row when cancelled or dismissed with Esc; when the row is gone by then (the delete
   *     was confirmed) the dialog falls back to the neighbouring row or section head (R2-03b), and so does an action
   *     that removed the row without a dialog (an undoable delete).
   *   · "none" — the action takes focus itself (重命名: its field), so nothing may take it back (BU-02).
   */
  const run = (action: () => void, focus: "row" | "dialog" | "none" = "row") => {
    const row = rowNav(triggerRef.current);
    const column = row?.closest<HTMLElement>(".crane-sb") ?? null;
    const at = column && row ? navIndex(column, row) : -1;
    const neighbour = () => {
      if (row?.isConnected) return row;
      if (column?.isConnected && at >= 0) focusNeighbor(column, at);
      return column?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    };
    onClose();
    if (focus === "none") { action(); return; }
    if (focus === "dialog") {
      row?.focus();
      noteReturnFocus(neighbour);
    }
    action();
    requestAnimationFrame(() => {
      if (focus === "dialog") {
        const now = document.activeElement;
        if (!now || now === document.body) neighbour();
        return;
      }
      if (triggerRef.current?.isConnected) triggerRef.current.focus();
      else if (column && at >= 0) focusNeighbor(column, at);
    });
  };
  // iter-1203 群聊并入项目: a session with members (room) moves between projects but never out of them (a one-member
  // session must stay in a project); a Code session is filed by its working directory.
  const move = actions.moveToProject;
  const canLeave = entry.kind !== "room";
  const label = entry.title || "对话";
  const item = "crane-shell-menu-item";

  return <Menu open onClose={onClose} triggerRef={triggerRef} label={`${label} 操作`} className="crane-shell-menu crane-sb-menu"
    placement={{ align: "end", gap: 4 }}>
    {actions.rename && <MenuItem className={item} onClick={() => run(onRename, "none")}>
      <PenLine aria-hidden /><span className="flex-1">重命名</span></MenuItem>}
    {actions.togglePin && <MenuItem className={item} onClick={() => run(() => actions.togglePin?.(entry))}>
      <Pin aria-hidden /><span className="flex-1">{entry.pinned ? "取消置顶" : "置顶"}</span></MenuItem>}
    {move && (projects.length || entry.projectId ? <Submenu label="移到项目…" className={item} icon={<FolderInput aria-hidden />} menuClassName="crane-sb-menu-list">
      {projects.map((project) => <MenuItem key={project.id} role="menuitemradio" aria-checked={entry.projectId === project.id}
        className={item} onClick={() => run(() => move(entry, project.id))}>
        <ProjectMark monogram={project.monogram} />
        <span className="min-w-0 flex-1 truncate">{project.name}</span>
        {entry.projectId === project.id && <Check aria-hidden />}
      </MenuItem>)}
      {entry.projectId && canLeave && <MenuItem className={item} onClick={() => run(() => move(entry, null))}>
        <FolderMinus aria-hidden /><span className="flex-1">移出项目</span></MenuItem>}
    </Submenu> : <MenuItem className={item} disabled><FolderInput aria-hidden /><span className="flex-1">移到项目…</span></MenuItem>)}
    {actions.snooze && <MenuItem className={item} onClick={() => run(() => actions.snooze?.(entry))}>
      <Clock3 aria-hidden /><span className="flex-1">延后 1 小时</span></MenuItem>}
    {actions.archive && <MenuItem className={item} onClick={() => run(() => actions.archive?.(entry))}>
      <Archive aria-hidden /><span className="flex-1">归档</span></MenuItem>}
    {actions.remove && <>
      <MenuSeparator className="crane-sb-menu-sep" />
      <MenuItem className={item} data-danger="true" disabled={entry.running}
        title={entry.running ? (entry.kind === "room" ? "成员正在发言，先停止再删除" : "运行中的会话不能删除") : undefined} onClick={() => run(() => actions.remove?.(entry), "dialog")}>
        {/* A Bot or a room is deleted with an undo toast (no confirm dialog), so its item carries no ellipsis. */}
        <Trash2 aria-hidden /><span className="flex-1">{entry.kind === "bot" ? "删除 Bot" : entry.kind === "room" ? "删除" : "删除…"}</span></MenuItem>
    </>}
  </Menu>;
}
