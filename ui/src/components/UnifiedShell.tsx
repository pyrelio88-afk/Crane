import React, { useEffect, useRef, useState } from "react";
import { Bot as BotIcon, Cpu, DatabaseBackup, FolderPlus, MessageSquarePlus, Plus, Search, Settings, Smartphone, SquarePen, UserRoundCog, X } from "./Icons.tsx";
import { useAppStore } from "../store/app-store.ts";
import { ResizablePane } from "./ResizablePane.tsx";
import { PANE_LIMITS, paneIds, DRAWER_QUERY } from "../lib/layout.ts";
import { Menu, MenuItem, Submenu } from "./ui/Menu.tsx";
import { useSheet } from "./ui/Sheet.ts";
import { ADD_BOT_EVENT, BOT_BACKUP_EVENT, NEW_ROOM_EVENT, NEW_THREAD_EVENT, NavSlotsContext, type BotCreationSource, type NavSlots } from "../lib/nav-slots.ts";
import { UnifiedSidebar } from "../features/sidebar/UnifiedSidebar.tsx";
import { useSidebarFolding } from "../features/sidebar/ui-state.ts";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { requestAddProject } from "../features/sidebar/code-view.ts";
import { useSessionFilter } from "../features/sidebar/filter.ts";
import { FilterChips, SidebarFilterButton } from "../features/sidebar/SidebarFilter.tsx";

/** Opens one of the existing create flows. Exported for tests and the command palette. */
export function openCreateFlow(kind: "thread" | "bot" | "room", source?: BotCreationSource) {
  const name = kind === "thread" ? NEW_THREAD_EVENT : kind === "bot" ? ADD_BOT_EVENT : NEW_ROOM_EVENT;
  window.dispatchEvent(new CustomEvent(name, { detail: source ? { source } : {} }));
}

const BOT_SOURCES = [
  ["subscription", "使用订阅"], ["api", "使用 API"], ["agent", "使用 Agent"], ["account", "导入账号 Bot"],
] as const;

/**
 * RB2 / R2a — the one shell (spec §4). One left column: Bot · 项目 · 群聊 · 会话, one search with its filter (which
 * also opens the archived and snoozed views), one 「+」 and one bottom entry (设置与算力舱); no Code/Bot split: the
 * main area and right panel are whatever the selected conversation renders.
 */
export function UnifiedShell({ children }: { children: React.ReactNode }) {
  const sideOpen = useAppStore((s) => s.sideOpen);
  const navigationOpen = useAppStore((s) => s.navigationOpen);
  const botPool = useAppStore((s) => s.botPoolSummary);
  const snoozed = useSidebarSources((s) => Boolean(s.code?.threads.some((thread) => thread.snoozedUntil)));
  const navRef = useRef<HTMLElement>(null);
  const [search, setSearch] = useState("");
  const folding = useSidebarFolding();
  const [filter, updateFilter] = useSessionFilter();
  const [codeSlot, setCodeSlot] = useState<HTMLElement | null>(null);
  const [botSlot, setBotSlot] = useState<HTMLElement | null>(null);
  const [codeActions, setCodeActions] = useState<HTMLElement | null>(null);
  const [botActions, setBotActions] = useState<HTMLElement | null>(null);
  const [railSlot, setRailSlot] = useState<HTMLElement | null>(null);
  const [railPlusOpen, setRailPlusOpen] = useState(false);
  const railPlusTrigger = useRef<HTMLButtonElement>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const plusTrigger = useRef<HTMLButtonElement>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const { sheetProps, modal: isMobileNav } = useSheet({
    open: navigationOpen,
    modalWhen: DRAWER_QUERY,
    panelRef: navRef,
    triggerId: "crane-nav-trigger",
    onClose: () => useAppStore.getState().toggleNavigation(false),
    inert: [".crane-shell-stage"],
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        useAppStore.getState().toggleSidebar(true);
        requestAnimationFrame(() => searchRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const slots: NavSlots = { code: codeSlot, bot: botSlot, codeActions, botActions, rail: railSlot, search };
  const create = (kind: "thread" | "bot" | "room", source?: BotCreationSource) => {
    setPlusOpen(false);
    setRailPlusOpen(false);
    // A folded section opens again so the new conversation is visible once it exists.
    if (kind === "thread") { folding.revealSection("code"); folding.revealSection("loose"); }
    else folding.revealSection(kind);
    openCreateFlow(kind, source);
  };

  const addBotMenu = () => <Submenu label="添加 Bot" className="crane-shell-menu-item" icon={<BotIcon aria-hidden />}
    onCompactClick={() => create("bot")}>
    {BOT_SOURCES.map(([source, label]) => <MenuItem key={source} className="crane-shell-menu-item" onClick={() => create("bot", source)}>{label}</MenuItem>)}
  </Submenu>;
  const newItems = () => <>
    <MenuItem className="crane-shell-menu-item" onClick={() => create("thread")}>
      <SquarePen aria-hidden /><span className="flex-1">新建会话</span><kbd className="crane-kbd" aria-hidden>Ctrl+N</kbd>
    </MenuItem>
    {addBotMenu()}
    <MenuItem className="crane-shell-menu-item" onClick={() => create("room")}>
      <MessageSquarePlus aria-hidden /><span className="flex-1">新建群聊</span>
    </MenuItem>
    {/* The 项目 head (and its 添加项目 action) is hidden while there is no project, so the 「+」 carries it too. */}
    <MenuItem className="crane-shell-menu-item" onClick={() => { setPlusOpen(false); setRailPlusOpen(false); requestAddProject(); }}>
      <FolderPlus aria-hidden /><span className="flex-1">添加项目</span>
    </MenuItem>
  </>;
  const openSetting = (which: "settingsOpen" | "quotaOpen" | "botPoolOpen", entry?: "devices") => {
    setSettingsOpen(false);
    useAppStore.getState().setModal(which, true, entry);
  };


  return (
    <NavSlotsContext.Provider value={slots}>
      <div className="crane-workspace crane-shell flex min-h-0 flex-1 overflow-hidden" data-shell="unified"
        data-navigation-open={navigationOpen} data-side-open={sideOpen}>
        <button type="button" className="crane-pane-backdrop" aria-label="关闭侧栏" onClick={() => useAppStore.getState().toggleNavigation(false)} />
        {/* RB2b S2: collapsed column → a slim rail with the 「+」 and the Bot avatars (master's BotRosterRail). */}
        {!sideOpen && !isMobileNav && <div className="crane-shell-rail" data-pane="shell-rail">
          <div className="relative">
            <button ref={railPlusTrigger} type="button" className="crane-round-btn crane-shell-plus" aria-label="新建" title="新建"
              aria-haspopup="menu" aria-expanded={railPlusOpen} onClick={() => setRailPlusOpen((v) => !v)}><Plus /></button>
            <Menu open={railPlusOpen} onClose={() => setRailPlusOpen(false)} triggerRef={railPlusTrigger} label="新建"
              className="crane-shell-menu crane-shell-menu-rail">{newItems()}</Menu>
          </div>
          <div ref={setRailSlot} className="crane-shell-rail-slot" />
        </div>}
        <aside ref={navRef} id={paneIds("code").left} data-pane="shell-left" {...sheetProps}
          className="crane-navigation crane-shell-nav flex shrink-0 flex-col overflow-hidden" aria-label="对话与项目">
          <div className="crane-shell-head">
            <label className="crane-nav-search crane-shell-search">
              <Search className="text-[var(--fg-3)]" aria-hidden />
              <input ref={searchRef} type="search" aria-label="搜索对话" placeholder="搜索"
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--fg)] outline-none placeholder:text-[var(--fg-3)]"
                value={search} onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Escape" && search) { event.preventDefault(); event.stopPropagation(); setSearch(""); } }} />
              {search && <button type="button" className="crane-row-action" aria-label="清除搜索" title="清除搜索"
                onClick={() => { setSearch(""); searchRef.current?.focus(); }}><X /></button>}
            </label>
            <SidebarFilterButton filter={filter} onChange={updateFilter} snoozed={snoozed} />
            {(sideOpen || isMobileNav) && <div className="relative">
              <button ref={plusTrigger} type="button" className="crane-round-btn crane-shell-plus" aria-label="新建" title="新建"
                aria-haspopup="menu" aria-expanded={plusOpen} aria-controls="crane-shell-plus-menu" onClick={() => setPlusOpen((v) => !v)}>
                <Plus />
              </button>
              <Menu id="crane-shell-plus-menu" open={plusOpen} onClose={() => setPlusOpen(false)} triggerRef={plusTrigger} label="新建"
                className="crane-shell-menu crane-shell-menu-plus">{newItems()}</Menu>
            </div>}
          </div>
          <FilterChips filter={filter} onChange={updateFilter} />
          <div className="crane-shell-scroll min-h-0 flex-1 overflow-y-auto">
            <UnifiedSidebar search={search} folding={folding} filter={filter}
              slots={{ code: setCodeSlot, codeActions: setCodeActions, bot: setBotSlot, botActions: setBotActions }} />
          </div>
          <footer className="crane-nav-foot crane-shell-foot">
            <div className="relative min-w-0 flex-1">
              <button ref={settingsTrigger} type="button" className="crane-nav-foot-main crane-shell-foot-main" aria-haspopup="menu"
                aria-expanded={settingsOpen} aria-controls="crane-shell-settings-menu" onClick={() => setSettingsOpen((v) => !v)}>
                <Settings aria-hidden />
                <span className="min-w-0 flex-1 truncate text-left">设置与算力舱</span>
                {botPool?.totalAccounts ? <span className="crane-row-meta tabular-nums" aria-label={`Bot 账号 ${botPool.signedIn}/${botPool.totalAccounts} 已登录`}>{botPool.signedIn}/{botPool.totalAccounts}</span> : null}
              </button>
              <Menu id="crane-shell-settings-menu" open={settingsOpen} onClose={() => setSettingsOpen(false)} triggerRef={settingsTrigger}
                label="设置与算力舱" className="crane-shell-menu crane-shell-menu-settings">
                <MenuItem className="crane-shell-menu-item" onClick={() => openSetting("settingsOpen")}>
                  <Settings aria-hidden /><span className="flex-1">设置</span><kbd className="crane-kbd" aria-hidden>Ctrl+,</kbd>
                </MenuItem>
                <MenuItem className="crane-shell-menu-item" onClick={() => openSetting("quotaOpen")}>
                  <Cpu aria-hidden /><span className="flex-1">Code 算力舱</span>
                </MenuItem>
                <MenuItem className="crane-shell-menu-item" data-pool="bot" onClick={() => openSetting("botPoolOpen")}>
                  <UserRoundCog aria-hidden /><span className="flex-1">Bot 账号与平台</span>
                </MenuItem>
                <MenuItem className="crane-shell-menu-item" onClick={() => openSetting("settingsOpen", "devices")}>
                  <Smartphone aria-hidden /><span className="flex-1">手机同步</span>
                </MenuItem>
                <MenuItem className="crane-shell-menu-item" onClick={() => window.dispatchEvent(new CustomEvent(BOT_BACKUP_EVENT))}>
                  <DatabaseBackup aria-hidden /><span className="flex-1">加密备份</span>
                </MenuItem>

              </Menu>
            </div>
          </footer>
        </aside>
        <div className="crane-left-resize"><ResizablePane cssVar="--side-w" defaultWidth={PANE_LIMITS.code.side.default} minWidth={PANE_LIMITS.code.side.min} maxWidth={PANE_LIMITS.code.side.max} direction="left" persistMode="code" ariaLabel="调整侧栏宽度" controls={paneIds("code").left} onCollapse={() => useAppStore.getState().toggleSidebar(false)} /></div>
        <div className="crane-shell-stage flex min-h-0 min-w-0 flex-1 overflow-hidden">{children}</div>
      </div>
    </NavSlotsContext.Provider>
  );
}
