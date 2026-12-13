import React, { useEffect, useId, useRef, useState } from "react";
import { CornerDownLeft, TextSearch, Search, X } from "./Icons.tsx";
import { apiFetch } from "../lib/api.ts";
import { useAppStore } from "../store/app-store.ts";
import { Dialog } from "./ui/Dialog.tsx";
import { StatusDot } from "./ui/StatusDot.tsx";
import { IconButton } from "./ui/Button.tsx";
import { paletteActions, paletteMatches } from "./palette-actions.ts";
import { useActivity } from "../features/sidebar/activity.ts";
import { targetOf } from "../features/sidebar/target.ts";
import { ATTENTION_LABEL } from "../lib/attention.ts";

const scopes = { all: "全部", needsYou: "需处理", error: "失败", running: "运行中", recent: "最近", actions: "命令", history: "记录" };
type Scope = keyof typeof scopes;
const kinds = { code: "Code", bot: "Bot", "bot-session": "Bot", room: "群聊" };

export function CommandPaletteModal({
  onNavigateThread,
}: {
  onNavigateThread?: (item: any) => void;
}) {
  const open = useAppStore((s) => s.paletteOpen);
  const mode = useAppStore((s) => s.mode);
  const setModal = useAppStore((s) => s.setModal);

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<any[]>([]);
  const [hitsQuery, setHitsQuery] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [selected, select] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const paletteListId = useId().replace(/:/g, "");
  const trimmedQuery = query.trim();
  const remote = open && (scope === "all" || scope === "history") ? trimmedQuery : "";
  const { entries, counts, projects, reasons } = useActivity(trimmedQuery);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setScope("all");
      select("");
    }
  }, [open]);

  useEffect(() => {
    setFailed(false);
    setHits([]);
    setHitsQuery("");
    if (!remote) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch<any>(`/api/search?q=${encodeURIComponent(remote)}`, { signal });
        if (signal.aborted) return;
        setHits(Array.isArray(res) ? res : Array.isArray(res?.hits) ? res.hits : []);
      } catch {
        if (signal.aborted) return;
        setFailed(true);
      }
      setHitsQuery(remote);
    }, 120);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [remote, attempt]);

  const filteredActions = scope === "all" || scope === "actions"
    ? paletteActions(mode).filter((a) => paletteMatches(a, trimmedQuery)) : [];
  const pending = remote && hitsQuery !== remote;
  const activeHits = remote && !pending ? hits : [];
  const local = entries.filter((e) => scope === "all" || scope === "recent" || e.attention === scope)
    .sort((a, b) => b.updated - a.updated);
  const sessions = scope === "all" ? local.slice(0, 6) : local;
  const rows = [
    ...filteredActions.map((a) => ({ kind: "action" as const, id: a.id, title: a.title, item: a })),
    ...sessions.map((entry) => ({
      kind: "session" as const, id: entry.key, title: entry.title, item: entry,
      sub: [entry.projectId && projects.get(entry.projectId), kinds[entry.kind],
        entry.kind === "code" && reasons.has(entry.id) ? reasons.get(entry.id)
          : entry.unread ? "未读" : ATTENTION_LABEL[entry.attention]].filter(Boolean).join(" · "),
    })),
    ...activeHits.map((h, i) => ({
      kind: "search" as const,
      id: `hit-${i}`,
      title: h.title || h.sessionId || h.roomId || "对话记录",
      sub: h.snippet || h.role || h.roleId || "",
      item: h,
    })),
  ];

  const activeIdx = Math.max(0, rows.findIndex((row) => row.id === selected));
  const activeId = rows.length ? `${paletteListId}-${activeIdx}` : undefined;
  useEffect(() => {
    if (!open || !activeId) return;
    const option = document.getElementById(activeId);
    const list = option?.parentElement;
    if (!option || !list) return;

    // Keep the combobox in view: scrollIntoView also scrolls the dialog body.
    const reveal = () => {
      const item = option.getBoundingClientRect();
      const viewport = list.getBoundingClientRect();
      if (item.top < viewport.top) list.scrollTop += item.top - viewport.top;
      else if (item.bottom > viewport.bottom) list.scrollTop += item.bottom - viewport.bottom;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [open, activeId, selected, scope, query]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || !rows.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = activeIdx + (e.key === "ArrowDown" ? 1 : -1);
      select(rows[Math.max(0, Math.min(rows.length - 1, next))]?.id ?? "");
    } else if (e.key === "Enter" && rows[activeIdx]) {
      e.preventDefault();
      runRow(rows[activeIdx]);
    }
  };

  const runRow = (row: (typeof rows)[number]) => {
    setModal("paletteOpen", false);
    if (row.kind === "action") row.item.run();
    else if (row.kind === "session") useAppStore.getState().openConversation(targetOf(row.item));
    else onNavigateThread?.(row.item);
  };
  const renderRow = (row: (typeof rows)[number], idx: number) => {
    const active = idx === activeIdx;
    const Icon = row.kind === "action" ? row.item.icon : TextSearch;
    return (
      <button
        key={row.id} id={`${paletteListId}-${idx}`}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={active}
        data-active={active ? "true" : "false"}
        onMouseMove={() => { if (!active) select(row.id); }}
        onClick={() => runRow(row)}
        className="crane-palette-item"
      >
        <span className={row.kind === "session" ? "crane-session-dot" : "crane-palette-icon"} aria-hidden>{row.kind === "session" ? <StatusDot attention={row.item.attention} decorative /> : <Icon aria-hidden />}</span>
        <span className="crane-palette-text">
          <span className="crane-palette-title">{row.title}</span>
          {row.kind !== "action" && row.sub ? <span className="crane-palette-sub">{row.sub}</span> : null}
        </span>
        {row.kind === "action" && row.item.keys && (
          <span className="crane-palette-keys" aria-label={`快捷键 ${row.item.keys}`}>
            {row.item.keys.split(" ").map((k) => <kbd key={k} className="crane-kbd">{k}</kbd>)}
          </span>
        )}
        <span className="crane-palette-enter" aria-hidden><CornerDownLeft /></span>
      </button>
    );
  };
  const actionCount = rows.filter((r) => r.kind === "action").length;

  return (
    <Dialog open={open} onClose={() => setModal("paletteOpen", false)} title="搜索与命令" maxWidth="max-w-2xl crane-palette-dialog">
      <div className="crane-palette">
        <div className="crane-palette-search relative">
          <Search className="crane-palette-search-icon" aria-hidden />
          <input
            type="text"
            autoFocus ref={input} onKeyDown={handleKeyDown} aria-activedescendant={activeId}
            value={query}
            aria-label="搜索对话或命令"
            role="combobox"
            aria-expanded={rows.length > 0}
            aria-controls={rows.length ? `${paletteListId}-list` : undefined}
            onChange={(e) => {
              setQuery(e.target.value);
              select("");
            }}
            placeholder={scope === "actions" ? "搜索命令…" : scope === "history" ? "搜索消息正文…" : scope === "all" ? "输入关键字检索全部对话、项目或命令…" : "按项目或会话名称筛选…"}
            data-has-query={query ? "true" : undefined}
            className="crane-palette-input"
          />
          {query && <div className="absolute inset-y-0 right-2 flex items-center">
            <IconButton aria-label="清除搜索" tooltip="清除搜索" onClick={() => {
              setQuery(""); select(""); input.current?.focus();
            }}><X aria-hidden /></IconButton>
          </div>}
        </div>

        <div className="crane-scopes" role="group" aria-label="搜索范围">
          {(Object.keys(scopes) as Scope[]).map((key) => (
            <button key={key} type="button" aria-pressed={scope === key}
              onClick={() => { setScope(key); select(""); input.current?.focus(); }}>
              {scopes[key]}{key in counts && <strong>{counts[key as keyof typeof counts]}</strong>}
            </button>
          ))}
        </div>
        {rows.length > 0 && <div className="crane-palette-list" role="listbox" id={`${paletteListId}-list`} aria-label="结果">
          {actionCount > 0 && <div className="crane-palette-group" role="presentation">快捷命令</div>}
          {rows.slice(0, actionCount).map((row, idx) => renderRow(row, idx))}
          {sessions.length > 0 && <div className="crane-palette-group" role="presentation">会话 · {sessions.length < local.length ? `最近 ${sessions.length} / ${local.length}` : local.length}</div>}
          {rows.slice(actionCount, actionCount + sessions.length).map((row, i) => renderRow(row, actionCount + i))}
          {activeHits.length > 0 && <div className="crane-palette-group" role="presentation">对话记录</div>}
          {rows.slice(actionCount + sessions.length).map((row, i) => renderRow(row, actionCount + sessions.length + i))}
        </div>}
        {remote && failed ? <div className="crane-search-status">
          <span role="alert">对话搜索失败</span>{" "}
          <button type="button" onClick={() => { retry((n) => n + 1); input.current?.focus(); }}>重试</button>
        </div> : <div role="status" className="crane-search-status">
          {pending ? "正在搜索消息…" : !rows.length ? trimmedQuery ? `没有匹配「${trimmedQuery}」的结果`
            : scope === "history" ? "输入关键字查找消息" : "当前没有符合条件的会话" : null}
        </div>}
      </div>
    </Dialog>
  );
}
