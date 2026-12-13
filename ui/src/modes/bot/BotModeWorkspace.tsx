import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConversationListStatus } from "./ConversationListStatus.tsx";
import { apiFetch } from "../../lib/api.ts";
import { useMediaQuery } from "../../lib/use-media-query.ts";
import { useSheet } from "../../components/ui/Sheet.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { useAppStore } from "../../store/app-store.ts";
import { createPortal } from "react-dom";
import { BOT_RUNNING_EVENT, OPEN_BOT_WEB_EVENT, useNavSlots, type BotRunningDetail } from "../../lib/nav-slots.ts";
import { useSidebarSource } from "../../features/sidebar/sources.ts";
import { botSidebarActions } from "./sidebar-actions.ts";
import { fixMemberIssue } from "./room-members.tsx";
import { useBotSeen } from "../../lib/bot-seen.ts";
import { ResizablePane } from "../../components/ResizablePane.tsx";
import { BENCH_DRAWER_QUERY, DRAWER_QUERY, PANE_LIMITS, paneIds } from "../../lib/layout.ts";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { BotRosterRail, BotRosterSidebar, type BotSelection } from "./BotRosterSidebar.tsx";
import { BotStage } from "./BotStage.tsx";
import { RoomStage } from "./RoomStage.tsx";
import { BotWorkbench, type HermesState } from "./BotWorkbench.tsx";
import { applyRoomActivity, subscribeRoomActivity, type RoomActivity } from "./room-activity.ts";
import type { BotItem, CanvasQuoteItem, PlatformPresetItem, RoomItem } from "../../lib/types/bot.ts";

const SELECTED = "crane_bot_conversation";
const QUOTES_KEY = "crane_bot_quotes";
const quoteEvents = new EventTarget();

export function BotModeWorkspace({ active = true }: { active?: boolean } = {}) {
  // RB2: inside the one shell the Bot list lives in the shell column (portal); this workspace keeps
  // loading Bots and rooms for it even while a Code thread is selected, and only draws its stage when active.
  const slots = useNavSlots();
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const navigationOpen = useAppStore((s) => s.navigationOpen);
  const sideOpen = useAppStore((s) => s.sideOpen);
  const toggleWorkbench = useAppStore((s) => s.toggleWorkbench);
  const revision = useAppStore((s) => s.workspaceRevision);
  const pendingNavigation = useAppStore((s) => s.pendingNavigation);
  const clearNavigation = useAppStore((s) => s.clearNavigation);
  const [bots, setBots] = useState<BotItem[]>([]);
  const [presets, setPresets] = useState<PlatformPresetItem[]>([]);
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [selection, setSelection] = useState<BotSelection>(() => readWorkspacePreference<BotSelection>(SELECTED, null));
  const [inspectorRequest, setInspectorRequest] = useState<{ botId: string; section: "library" | "compute" } | null>(null);
  /** 去配置: the inspector opens on this Bot's run configuration (also from a room member that could not answer). */
  const openConfiguration = (botId: string) => { setInspectorRequest({ botId, section: "compute" }); toggleWorkbench(true); };
  const clearInspectorRequest = useCallback(() => setInspectorRequest(null), []);
  const [locateTarget, setLocateTarget] = useState<{ kind: "bot" | "room"; id: string; eventId: string | number } | null>(null);
  const clearLocateTarget = useCallback(() => setLocateTarget(null), []);
  const [quotes, setQuotes] = useState<Record<string, CanvasQuoteItem[]>>(() =>
    readWorkspacePreference<Record<string, CanvasQuoteItem[]>>(QUOTES_KEY, {}) ?? {},
  );
  const quotesRef = useRef(quotes);
  const [hermes, setHermes] = useState<{ botId: string; data: HermesState } | null>(null);
  const [{ error, loading }, setListState] = useState({ error: "", loading: true });
  const [hermesError, setHermesError] = useState("");
  const [runningBots, setRunningBots] = useState<string[]>([]);
  const [runningSubSessions, setRunningSubSessions] = useState<string[]>([]);
  const loadVersion = useRef(0);
  const loadRequest = useRef<AbortController | null>(null);
  const loadingRoomActivity = useRef(new Map<string, RoomActivity>());
  const workspaceActive = useRef(true);
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;
  const navRef = useRef<HTMLElement>(null);
  const workbenchRef = useRef<HTMLElement>(null);
  const isMobileNav = useMediaQuery(DRAWER_QUERY);
  const stageVisible = !slots || active;

  const select = useCallback((item: BotSelection) => {
    setSelection(item);
    writeWorkspacePreference(SELECTED, item);
    if (useAppStore.getState().navigationOpen) useAppStore.getState().toggleNavigation(false);
  }, []);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    // Silent background refresh: don't replace a usable empty state with a spinner.
    setListState((previous) => previous.error ? { ...previous, loading: true } : previous);
    loadRequest.current?.abort();
    const request = new AbortController();
    loadRequest.current = request;
    loadingRoomActivity.current.clear();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const current = () => version === loadVersion.current && !request.signal.aborted;
    const [botResult, roomResult] = await Promise.allSettled([
      apiFetch<{ bots?: BotItem[]; presets?: PlatformPresetItem[] }>("/api/bots", { signal }),
      apiFetch<RoomItem[]>("/api/rooms", { signal }),
    ]);
    if (!current()) return;
    loadRequest.current = null;
    const botData = botResult.status === "fulfilled" ? botResult.value : null;
    const validBots = Array.isArray(botData?.bots) ? botData.bots : null;
    const validRooms = roomResult.status === "fulfilled" && Array.isArray(roomResult.value) ? roomResult.value : null;
    if (validBots) setBots(validBots);
    if (Array.isArray(botData?.presets)) setPresets(botData.presets);
    if (validRooms) setRooms(validRooms.map((room) => {
      const change = loadingRoomActivity.current.get(room.id);
      return change ? applyRoomActivity(room, change) : room;
    }));
    loadingRoomActivity.current.clear();
    const visibleBots = (validBots ?? botsRef.current).filter((bot) => bot.kind !== "persona" && !bot.archivedAt);
    const nextRooms = validRooms ?? roomsRef.current;
    setSelection((selected) => {
      if (selected?.kind === "bot") {
        const matchedBot = visibleBots.find((bot) => bot.id === selected.id);
        if (matchedBot) {
          if (!selected.sessionId) return selected;
          if ((matchedBot.derivedSessions ?? []).some((s) => s.id === selected.sessionId)) return selected;
          if (!validBots) return selected;
          const fallback: BotSelection = { kind: "bot", id: matchedBot.id };
          writeWorkspacePreference(SELECTED, fallback);
          return fallback;
        }
      }
      if (selected?.kind === "room" && nextRooms.some((room) => room.id === selected.id)) return selected;
      if (selected?.kind === "bot" && !validBots || selected?.kind === "room" && !validRooms) return selected;
      const next: BotSelection = visibleBots[0] ? { kind: "bot", id: visibleBots[0].id }
        : nextRooms[0] ? { kind: "room", id: nextRooms[0].id } : null;
      writeWorkspacePreference(SELECTED, next);
      return next;
    });
    const error = [validBots ? "" : "Bot 列表加载失败", validRooms ? "" : "群聊列表加载失败"].filter(Boolean).join(" · ");
    setListState({ error, loading: false });
  }, []);

  useEffect(() => {
    workspaceActive.current = true;
    const unsubscribe = subscribeRoomActivity((roomId, change) => {
      if (loadRequest.current) {
        const previous = loadingRoomActivity.current.get(roomId);
        const combined = { ...previous, ...change };
        if (previous?.last && change.last && previous.last.id > change.last.id) combined.last = previous.last;
        loadingRoomActivity.current.set(roomId, combined);
      }
      setRooms((current) => {
        const index = current.findIndex((room) => room.id === roomId);
        if (index < 0) return current;
        const next = applyRoomActivity(current[index], change);
        if (next === current[index]) return current;
        return current.map((room, i) => i === index ? next : room);
      });
    });
    return () => {
      workspaceActive.current = false;
      loadRequest.current?.abort();
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    function syncQuotes(event: Event) {
      const next = (event as CustomEvent<Record<string, CanvasQuoteItem[]>>).detail;
      quotesRef.current = next;
      setQuotes(next);
    }
    quoteEvents.addEventListener("updated", syncQuotes);
    return () => quoteEvents.removeEventListener("updated", syncQuotes);
  }, []);

  useEffect(() => {
    const onRun = (event: Event) => {
      const detail = (event as CustomEvent<BotRunningDetail>).detail;
      if (!detail?.botId) return;
      if (detail.sessionId) {
        const subKey = `${detail.botId}::${detail.sessionId}`;
        setRunningSubSessions((list) => detail.running ? (list.includes(subKey) ? list : [...list, subKey]) : list.filter((id) => id !== subKey));
      } else {
        setRunningBots((list) => detail.running ? (list.includes(detail.botId) ? list : [...list, detail.botId]) : list.filter((id) => id !== detail.botId));
      }
    };
    window.addEventListener(BOT_RUNNING_EVENT, onRun);
    return () => window.removeEventListener(BOT_RUNNING_EVENT, onRun);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 90);
    return () => clearTimeout(timer);
  }, [load, revision]);

  useEffect(() => {
    if (!pendingNavigation) return;
    const { target } = pendingNavigation;
    if (target.kind === "bot") {
      const botId = target.botId;
      const knownBot = botsRef.current.find((b) => b.id === botId);
      if (knownBot?.archivedAt) {
        clearNavigation(pendingNavigation.nonce);
        useAppStore.getState().pushToast({ tone: "warning", message: "请在已归档 Bot 中恢复该 Bot" });
        return;
      }
      const nextSel: BotSelection = { kind: "bot", id: botId, ...(target.sessionId ? { sessionId: target.sessionId } : {}) };
      select(nextSel);
      setLocateTarget(target.eventId === undefined ? null : { kind: "bot", id: botId, eventId: target.eventId });
      const knownSub = !target.sessionId || Boolean(knownBot?.derivedSessions?.some((s) => s.id === target.sessionId));
      clearNavigation(pendingNavigation.nonce);
      if (target.eventId !== undefined || !knownBot || !knownSub) void load();
    } else if (target.kind === "room") {
      const roomId = target.roomId;
      const nextSel: BotSelection = { kind: "room", id: roomId };
      select(nextSel);
      setLocateTarget(target.eventId === undefined ? null : { ...nextSel, eventId: target.eventId });
      const known = roomsRef.current.some((r) => r.id === roomId);
      clearNavigation(pendingNavigation.nonce);
      if (target.eventId !== undefined || !known) void load();
    } else {
      clearLocateTarget();
    }
  }, [pendingNavigation, clearNavigation, clearLocateTarget, select, load]);

  const activeBot = selection?.kind === "bot" ? bots.find((bot) => bot.id === selection.id && bot.kind !== "persona" && !bot.archivedAt) ?? null : null;
  const activeSubSessionId = selection?.kind === "bot" ? selection.sessionId : undefined;
  const activeDerivedSession = activeBot && activeSubSessionId
    ? activeBot.derivedSessions?.find((s) => s.id === activeSubSessionId) ?? null
    : null;
  const activeRoom = selection?.kind === "room" ? rooms.find((room) => room.id === selection.id) ?? null : null;
  const hermesId = activeBot?.presetId === "hermes" ? activeBot.id : undefined;
  const hermesData = useMemo(() => {
    if (!hermes || hermes.botId !== hermesId) return undefined;
    const { data } = hermes;
    const sessionId = activeSubSessionId ?? data.configuration?.sessionId;
    // Filter the shared snapshot before either pane renders, including on a session switch.
    return { ...data, approvals: data.approvals?.filter(item => sessionId && item.sessionId === sessionId) };
  }, [hermes, hermesId, activeSubSessionId]);
  const hasWorkbench = Boolean(activeBot || activeRoom);
  const hasDesktopWebview = typeof window.CraneDesktop?.botView?.mount === "function";
  // Modal drawers over the stage count for the native-view occlusion guard through the Sheet primitive (D-07).
  const { sheetProps: navSheet } = useSheet({
    open: navigationOpen,
    modalWhen: DRAWER_QUERY,
    enabled: !slots,
    panelRef: navRef,
    triggerId: "crane-nav-trigger",
    onClose: () => useAppStore.getState().toggleNavigation(false),
  });
  const { mounted: workbenchMounted, openAttr: workbenchOpenAttr, sheetProps: workbenchSheet } = useSheet({
    open: stageVisible && workbenchOpen && hasWorkbench,
    modalWhen: BENCH_DRAWER_QUERY,
    panelRef: workbenchRef,
    triggerId: "crane-workbench-trigger",
    onClose: () => toggleWorkbench(false),
    inert: [".crane-main", ".crane-navigation"],
  });

  useEffect(() => {
    setHermesError("");
    if (!hermesId) return;
    let active = true;
    let loading = false;
    const getHermes = async () => {
      if (loading) return;
      loading = true;
      try {
        const data = await apiFetch<HermesState>(`/api/bots/${encodeURIComponent(hermesId)}/hermes`);
        if (active) { setHermes({ botId: hermesId, data }); setHermesError(""); }
      } catch (problem) {
        if (active) setHermesError(problem instanceof Error ? problem.message : "Hermes 连接失败");
      } finally { loading = false; }
    };
    void getHermes();
    const timer = hermesData?.running ? setInterval(() => void getHermes(), 3000) : undefined;
    return () => { active = false; clearInterval(timer); };
  }, [hermesId, revision, Boolean(hermesData?.running)]);

  function refresh() {
    useAppStore.getState().refreshWorkspace();
    if (workspaceActive.current) void load();
  }
  const activeHermesSession = activeBot?.presetId === "hermes" && hermesData?.configuration?.sessionId
    ? hermesData.configuration.sessionId
    : "default";
  const scope = selection
    ? selection.kind === "bot"
      ? `bot:${selection.id}:${selection.sessionId ?? activeHermesSession}`
      : `room:${selection.id}`
    : "";
  const pendingQuotes = quotes[scope] ?? [];
  const updateQuotes = (change: (previous: CanvasQuoteItem[]) => CanvasQuoteItem[]) => {
    const previous = readWorkspacePreference(QUOTES_KEY, quotesRef.current) ?? {};
    const next = { ...previous, [scope]: change(previous[scope] ?? []) };
    writeWorkspacePreference(QUOTES_KEY, next);
    quoteEvents.dispatchEvent(new CustomEvent("updated", { detail: next }));
  };
  const activeLabel = activeBot
    ? (activeDerivedSession ? `${activeBot.name} · ${activeDerivedSession.title}` : activeBot.name)
    : activeRoom?.title ?? "";
  useEffect(() => {
    useAppStore.getState().setCurrentConversation("bot", activeBot
      ? { target: { kind: "bot", botId: activeBot.id, ...(activeSubSessionId ? { sessionId: activeSubSessionId } : {}) }, label: activeLabel }
      : activeRoom ? { target: { kind: "room", roomId: activeRoom.id }, label: activeLabel } : null);
  }, [activeBot?.id, activeSubSessionId, activeRoom?.id, activeLabel]);

  // Context handed over from Code lands as a quote in the open conversation's composer.
  const pendingHandoff = useAppStore((s) => s.pendingHandoff);
  useEffect(() => {
    if (!pendingHandoff || !scope) return;
    const quote = useAppStore.getState().takeHandoff();
    if (quote) updateQuotes((items) => [...items, quote]);
    // updateQuotes is recreated each render; scope is the real dependency.
  }, [pendingHandoff, scope]);

  const quoteProps = {
    pendingQuotes,
    onRemoveQuote: (id: string) => updateQuotes((items) => items.filter((quote) => quote.id !== id)),
    onConsumeQuotes: (ids: string[]) => updateQuotes((items) => items.filter((quote) => !ids.includes(quote.id))),
    onRestoreQuotes: (restored: CanvasQuoteItem[]) => updateQuotes((items) => [
      ...restored.filter((quote) => !items.some((item) => item.id === quote.id)), ...items,
    ]),
    onClearQuotes: () => updateQuotes(() => []),
  };

  // R2a: conversations and rooms are listed by the shell's unified sidebar; this list stays as the Bot library.
  const shown = active ? selection : null;
  const activeEntry = !shown ? null : shown.kind === "room" ? `room:${shown.id}` : shown.sessionId ? `bot-session:${shown.id}::${shown.sessionId}` : `bot:${shown.id}`;
  const running = useMemo(() => [...runningBots, ...runningSubSessions], [runningBots, runningSubSessions]);
  const isUnread = useBotSeen(bots, shown?.kind === "bot" ? shown.id : null);
  const unread = useMemo(() => bots.filter(isUnread).map((bot) => bot.id), [bots, isUnread]);
  useSidebarSource("bot", slots ? { bots, rooms, running, unread, activeKey: activeEntry, listError: error, loading, retry: load } : null, botSidebarActions);

  const roster = <BotRosterSidebar
      embedded={Boolean(slots)}
      externalSearch={slots?.search ?? ""}
      actionsSlot={slots?.botActions ?? null}
      asideRef={navRef}
      sheet={navSheet}
      bots={bots}
      presets={presets}
      rooms={rooms}
      selection={active ? selection : null}
      isUnread={isUnread}
      runningBots={runningBots}
      runningSubSessions={runningSubSessions}
      onSelect={(item) => {
        if (!item) {
          select(null);
          return;
        }
        useAppStore.getState().openConversation(
          item.kind === "bot"
            ? { kind: "bot", botId: item.id, ...(item.sessionId ? { sessionId: item.sessionId } : {}) }
            : { kind: "room", roomId: item.id },
        );
      }}
      onRefresh={refresh}
    />;
  const rail = slots?.rail ? createPortal(<BotRosterRail bots={bots} rooms={rooms} selection={active ? selection : null} runningBots={runningBots}
      onSelect={(item) => item && useAppStore.getState().openConversation(item.kind === "bot" ? { kind: "bot", botId: item.id } : { kind: "room", roomId: item.id })} />, slots.rail) : null;
  const hasOtherConversations = !hasWorkbench && (rooms.length > 0 || bots.some((bot) => !bot.archivedAt && bot.kind !== "persona"));
  const stage = stageVisible && <div className="crane-workspace flex min-h-0 flex-1 overflow-hidden" data-navigation-open={navigationOpen} data-side-open={sideOpen} data-workbench-open={workbenchOpen && hasWorkbench}>
    {!slots && <button type="button" className="crane-pane-backdrop" aria-label="关闭会话列表" onClick={() => useAppStore.getState().toggleNavigation(false)} />}
    <button type="button" className="crane-workbench-backdrop" aria-label="关闭详情面板" onClick={() => toggleWorkbench(false)} />
    {!slots && roster}
    {!slots && !sideOpen && !isMobileNav && <BotRosterRail bots={bots} rooms={rooms} selection={selection} runningBots={runningBots}
      onSelect={(item) => item && useAppStore.getState().openConversation(item.kind === "bot" ? { kind: "bot", botId: item.id } : { kind: "room", roomId: item.id })} />}
    {!slots && <div className="crane-left-resize"><ResizablePane cssVar="--side-w" defaultWidth={PANE_LIMITS.bot.side.default} minWidth={PANE_LIMITS.bot.side.min} maxWidth={PANE_LIMITS.bot.side.max} direction="left" persistMode="bot" ariaLabel="调整 Bot 列表宽度" controls={paneIds("bot").left} onCollapse={() => useAppStore.getState().toggleSidebar(false)} /></div>}
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <ConversationListStatus selected={hasWorkbench} hasConversations={hasOtherConversations}
        error={error} loading={loading} onRetry={load} />
      {activeRoom
        ? <RoomStage key={activeRoom.id} room={activeRoom} bots={bots} {...quoteProps}
            locateEventId={locateTarget?.kind === "room" && locateTarget.id === activeRoom.id ? locateTarget.eventId : null}
            onLocated={clearLocateTarget}
            onRefreshRoom={refresh} onFixMember={(issue) => void fixMemberIssue(issue, openConfiguration, refresh)} />
        : activeBot
          ? <>
            <InlineBanner tone="error" message={hermesError} onDismiss={() => setHermesError("")} dense className="mx-4 mt-2" />
            <BotStage key={activeBot.id} bot={activeBot} hermes={hermesData}
              sessionIdOverride={activeSubSessionId}
              derivedSession={activeDerivedSession}
              {...quoteProps} onOpenLibrary={() => {
                setInspectorRequest({ botId: activeBot.id, section: "library" });
                toggleWorkbench(true);
              }}
              onOpenConfiguration={() => openConfiguration(activeBot.id)}
              locateEventId={locateTarget?.kind === "bot" && locateTarget.id === activeBot.id ? locateTarget.eventId : null}
              onLocated={clearLocateTarget}
              onBotUpdated={refresh} />
          </>
          : null}
    </div>
    {workbenchMounted && hasWorkbench && <>
      {workbenchOpen && <div className="crane-right-resize"><ResizablePane cssVar="--bench-w" defaultWidth={PANE_LIMITS.bot.bench.default} minWidth={PANE_LIMITS.bot.bench.min} maxWidth={PANE_LIMITS.bot.bench.max} direction="right" persistMode="bot" ariaLabel="调整详情面板宽度" controls={paneIds("bot").right} onCollapse={() => toggleWorkbench(false)} /></div>}
      <BotWorkbench asideRef={workbenchRef} drawerOpen={workbenchOpenAttr} sheet={workbenchSheet}
        activeBot={activeBot} activeRoom={activeRoom} bots={bots} rooms={rooms} hermes={hermesData}
        inspectorRequest={inspectorRequest} onInspectorRequestHandled={clearInspectorRequest}
        thinking={Boolean(activeBot && (selection?.kind === "bot" && selection.sessionId ? runningSubSessions.includes(`${activeBot.id}::${selection.sessionId}`) : runningBots.includes(activeBot.id)))}
        onOpenRoom={(roomId) => useAppStore.getState().openConversation({ kind: "room", roomId })} hermesError={hermesError}
        onOpenWebview={hasDesktopWebview && activeBot?.transport === "webview" && activeBot.url && /^https?:\/\//i.test(activeBot.url)
          ? () => window.dispatchEvent(new CustomEvent(OPEN_BOT_WEB_EVENT, { detail: { botId: activeBot.id } })) : undefined}
        onMountsChanged={refresh} onBotsChanged={refresh} onClose={() => toggleWorkbench(false)}
        onQuoteToChat={(quote) => updateQuotes((items) => [...items, quote])} />
    </>}
  </div>;
  return <>
    {slots?.bot && createPortal(roster, slots.bot)}
    {rail}
    {stage}
  </>;
}
