import { newId } from "../../lib/ids.ts";
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CalendarClock, Check, ChevronRight, Copy, ExternalLink, FileText, FolderOpen, Link2, Pencil, Plus, RefreshCw, Server, Sparkles, Trash2, Users, Wrench, X, AppWindow, Import, Laptop, MessagesSquare, Route, ShieldAlert } from "../../components/Icons.tsx";
import { ApiError, apiFetch } from "../../lib/api.ts";
import { VendorBrandIcon } from "../../components/BrandIcons.tsx";
import { CraneAvatarStack, CraneBotAvatar, type CraneBotStatus } from "../../components/CraneBotAvatar.tsx";
import { useAppStore } from "../../store/app-store.ts";
import { fetchBotPool, type BotAccountItem } from "../../lib/bot-pool.ts";
import { EmptyLine, InspectorSection, QuotaBar } from "./InspectorSection.tsx";
import { demoInspector, platformInspector, resolvePlatformTab, useDemoEnvironment, webSessionUrl } from "./inspector-model.ts";
import { ConfirmActionButton, FieldError, InlineBanner, isValidHttpUrl } from "../../components/InlineFeedback.tsx";
import { BotNetworkSection, BotPermissionsSection } from "./BotNetworkSection.tsx";
import { StreamingMessage } from "../../stream/StreamingMessage.tsx";
import { StatusDot } from "../../components/ui/StatusDot.tsx";
import { toAttention } from "../../lib/attention.ts";
import { getPlatformCapability, inspectorTabs, resolveInspectorTab, type InspectorTabId } from "./platform-capabilities.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { BotAccountsSection } from "./BotAccountsSection.tsx";
import { paneIds } from "../../lib/layout.ts";
import { EDIT_BOT_EVENT } from "../../lib/nav-slots.ts";
import { BotNameHeading } from "./BotNameHeading.tsx";
import { roomMode } from "./room-mode.ts";
import type { SheetProps } from "../../components/ui/Sheet.ts";
import type {
  BotComputeCapabilities,
  BotComputeHostMode,
  BotComputeProbeResult,
  BotCredentialSource,
  BotItem,
  BotRuntimeMode,
  BotSubscriptionAgent,
  CanvasQuoteItem,
  RoomItem,
  VaultMountItem,
} from "../../lib/types/bot.ts";

type Row = Record<string, unknown>;
export type HermesState = {
  configuration?: { baseUrl: string; model?: string; sessionId?: string } | null;
  models?: Row[]; sessions?: Row[]; skills?: Row[]; toolsets?: Row[]; jobs?: Row[];
  approvals?: Array<{ id: string; command: string; description: string }>;
  running?: boolean;
};

const platformLabels: Record<string, string> = {
  grok: "Grok Bot", muse: "Meta Muse", dot: "ChatGPT Dot", hark: "Hark",
  "antigravity-web": "Antigravity", hermes: "Hermes", cue: "Cue",
};

const INSPECTOR_TAB_KEY = "crane_bot_inspector_tab";

/**
 * R17.6 · Bot / room details pane, rebuilt on BotArk's InfoPanel information architecture
 * (components/info/InfoPanel.tsx + Section.tsx + platformInspector.ts + rooms/RoomInspectorPanel.tsx, MIT):
 *   close ✕ → hero (animated avatar 48 · name · ● status · platform · ✎) → per-platform segmented tabs →
 *   stacked collapsible sections (账号 · 协作 · 套餐与额度 · 审批 · 会话与控制 · 后台任务与子代理 · 定时任务 · 记忆 · 技能 · 智能建议).
 * Rooms get members + scheduling (手动 @ / 自动接力, per-turn limit) + rename + workspace.
 */
export function BotWorkbench({ activeBot, activeRoom, bots = [], rooms = [], mounts, hermes, hermesError, inspectorRequest, onInspectorRequestHandled, onMountsChanged, onBotsChanged, onQuoteToChat, onClose, onOpenWebview, onOpenRoom, thinking = false, asideRef, drawerOpen, sheet }: {
  activeBot: BotItem | null;
  activeRoom: RoomItem | null;
  /** For the room header's member faces. */
  bots?: BotItem[];
  /** For the bot's 协作 section (rooms it belongs to). */
  rooms?: RoomItem[];
  mounts?: VaultMountItem[];
  hermes?: HermesState | null;
  hermesError?: string;
  inspectorRequest?: { botId: string; section: "library" | "compute" } | null;
  onInspectorRequestHandled?: () => void;
  onMountsChanged: () => void;
  onBotsChanged: () => void;
  onQuoteToChat: (quote: CanvasQuoteItem) => void;
  onClose?: () => void;
  onOpenWebview?: () => void;
  onOpenRoom?: (roomId: string) => void;
  thinking?: boolean;
  asideRef?: React.RefObject<HTMLElement | null>;
  drawerOpen?: "true" | "false";
  /** Modal-drawer attributes from useSheet (narrow viewport). */
  sheet?: SheetProps;
}) {
  const tabIdPrefix = useId();
  const panelScroll = useRef<HTMLDivElement>(null);
  const scopeKey = activeRoom ? `room:${activeRoom.id}` : activeBot ? `bot:${activeBot.id}` : "";
  const connected = Boolean(hermes?.configuration);
  const spec = platformInspector(activeBot?.presetId, { hermesSessions: connected && Boolean(hermes?.sessions) });
  const roomTabs = inspectorTabs({ kind: "room" });
  const [savedTabs, setSavedTabs] = useState<Record<string, string>>(() => readWorkspacePreference(INSPECTOR_TAB_KEY, {}) ?? {});
  const botTab = resolvePlatformTab(spec, savedTabs[scopeKey]);
  const roomTab = resolveInspectorTab(roomTabs, savedTabs[scopeKey]);
  const tabs = activeRoom ? roomTabs.map((t) => ({ id: t.id as string, label: t.label })) : spec.tabs.map((t) => ({ id: t.id as string, label: t.label }));
  const tab = activeRoom ? roomTab : botTab;
  const chooseTab = useCallback((id: string) => setSavedTabs((map) => {
    const next = { ...map, [scopeKey]: id };
    writeWorkspacePreference(INSPECTOR_TAB_KEY, next);
    return next;
  }), [scopeKey]);
  useLayoutEffect(() => {
    if (!inspectorRequest || (activeRoom && inspectorRequest.botId !== activeBot?.id)) return; // from a room: wait until that Bot opens
    if (inspectorRequest.botId === activeBot?.id) {
      if (inspectorRequest.section === "library") chooseTab("library");
      else if (tab !== "overview") { chooseTab("overview"); return; }
    }
    onInspectorRequestHandled?.();
  }, [activeBot?.id, activeRoom, chooseTab, inspectorRequest, onInspectorRequestHandled, tab]);
  useLayoutEffect(() => {
    if (panelScroll.current && inspectorRequest?.section !== "compute") panelScroll.current.scrollTop = 0;
  }, [scopeKey, tab]);
  if (!activeBot && !activeRoom) return null;
  const status: CraneBotStatus | null = activeBot
    ? thinking ? "busy" : activeBot.presetId === "hermes" ? (connected ? "online" : "offline") : activeBot.transport === "webview" ? null : "online"
    : activeRoom!.running ? "busy" : "online";
  return (
    <aside
      ref={asideRef}
      data-open={drawerOpen}
      {...sheet}
      aria-label={activeRoom ? "房间详情" : "Bot 详情"}
      id={paneIds("bot").right}
      data-pane="bot-right"
      className="crane-workbench crane-drawer-right crane-bot-inspector crane-bi flex shrink-0 flex-col overflow-hidden"
      style={{ width: "var(--bench-w)" }}
    >
      <header className="crane-bi-hero crane-bot-identity shrink-0">
        {activeBot
          ? <CraneBotAvatar seed={activeBot.id} name={activeBot.name} shape={activeBot.avatarShape} color={activeBot.avatarColor} avatar={activeBot.avatar}
              avatarExpression={activeBot.avatarExpression} avatarAccessory={activeBot.avatarAccessory} avatarAccessories={activeBot.avatarAccessories}
              size={48} status={status} thinking={thinking} follow="global" ring="var(--bi-bg)" label={`${activeBot.name} 的形象`} />
          : <CraneAvatarStack members={activeRoom!.members} size={30} max={3} resolve={(id) => {
              const bot = bots.find((item) => item.id === id || item.roleId === id);
              return bot ? { name: bot.name, shape: bot.avatarShape, color: bot.avatarColor, avatar: bot.avatar,
                avatarExpression: bot.avatarExpression, avatarAccessory: bot.avatarAccessory, avatarAccessories: bot.avatarAccessories } : undefined;
            }} />}
        <div className="min-w-0 flex-1">
          {activeBot ? <BotNameHeading key={activeBot.id} bot={activeBot} onRenamed={onBotsChanged} /> : <h2 className="crane-bot-identity-name crane-bi-name">{activeRoom!.title}</h2>}
        </div>
        <div className="crane-bi-heading-actions">
          {activeBot && <button type="button" className="crane-round-btn crane-round-btn-sm" title="编辑形象" aria-label="编辑 Bot 形象"
            onClick={() => window.dispatchEvent(new CustomEvent(EDIT_BOT_EVENT, { detail: { botId: activeBot.id } }))}><Pencil /></button>}
          <button type="button" className="crane-round-btn crane-round-btn-sm" title="刷新" aria-label="刷新详情" onClick={onBotsChanged}><RefreshCw /></button>
          {onClose && <button type="button" className="crane-round-btn crane-round-btn-sm" title="关闭 (Ctrl+Alt+B)" aria-label="关闭详情" onClick={onClose}><X /></button>}
        </div>
      </header>
      {tabs.length > 1 && <GlideTabs tabs={tabs} active={tab} onChange={chooseTab} idPrefix={tabIdPrefix} />}
      <div ref={panelScroll} className="min-h-0 flex-1 overflow-y-auto pb-5" data-inspector-scroll>
        <div id={`${tabIdPrefix}-panel`} role="tabpanel" aria-labelledby={`${tabIdPrefix}-tab-${tab}`} key={`${scopeKey}:${tab}`} className="crane-bot-inspector-body crane-veil-in">
          {activeBot && tab === "overview" && <BotOverview key={activeBot.id} bot={activeBot} rooms={rooms} hermes={hermes} hermesError={hermesError} thinking={thinking}
            revealCompute={inspectorRequest?.botId === activeBot.id && inspectorRequest?.section === "compute"}
            onShowWebSettings={tabs.some((item) => item.id === "computer") ? () => {
              chooseTab("computer");
              document.getElementById(`${tabIdPrefix}-tab-computer`)?.focus();
            } : undefined} onChanged={onBotsChanged} onOpenRoom={onOpenRoom} />}
          {activeBot && tab === "computer" && <BotComputer bot={activeBot} hermes={hermes} hermesError={hermesError}
            onOpenWebview={onOpenWebview ? () => { if (sheet?.role === "dialog") onClose?.(); onOpenWebview(); } : undefined} onChanged={onBotsChanged} />}
          {activeBot && tab === "sessions" && <BotConnection key={`s:${activeBot.id}`} bot={activeBot} hermes={hermes} hermesError={hermesError} onChanged={onBotsChanged} section="sessions" />}
          {activeBot && tab === "devices" && <DevicesTab />}
          {activeBot && tab === "agents" && <AgentsTab bot={activeBot} />}
          {activeRoom && tab === "overview" && <RoomInspector key={activeRoom.id} room={activeRoom} bots={bots} onChanged={onBotsChanged}
            onOpenFiles={() => chooseTab("files")} />}
          {activeRoom && tab === "tools" && <RoomTools key={`tools:${activeRoom.id}`} room={activeRoom} />}
          {(tab === "files" || tab === "library") && drawerOpen !== "false" &&
            <WorkspaceDocuments key={scopeKey} mounts={mounts} scope={activeRoom ?? activeBot!} room={Boolean(activeRoom)}
              onChanged={onMountsChanged} onQuote={onQuoteToChat} />
          }
        </div>
      </div>
    </aside>
  );
}

/** Segmented control with a gliding thumb (BotArk useGlide idea, re-implemented). Scrolls instead of truncating. */
export function GlideTabs({ tabs, active, onChange, label = "详情分区", idPrefix }: { tabs: Array<{ id: string; label: string }>; active: string; onChange: (id: string) => void; label?: string; idPrefix?: string }) {
  const list = useRef<HTMLDivElement>(null);
  const fallbackId = useId();
  const ids = idPrefix ?? fallbackId;
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);
  const tabLayout = JSON.stringify(tabs);

  useLayoutEffect(() => {
    const track = list.current;
    const selected = track?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (!track || !selected) {
      setThumb(null);
      return;
    }
    const measure = () => {
      const left = selected.offsetLeft;
      const width = selected.offsetWidth;
      setThumb((previous) => width > 0
        ? previous?.left === left && previous.width === width ? previous : { left, width }
        : null);
    };
    measure();
    if (selected.offsetLeft < track.scrollLeft) track.scrollLeft = selected.offsetLeft;
    const end = selected.offsetLeft + selected.offsetWidth;
    if (end > track.scrollLeft + track.clientWidth) track.scrollLeft = end - track.clientWidth;

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    for (const button of track.querySelectorAll("button")) observer.observe(button);
    return () => observer.disconnect();
  }, [active, tabLayout]);
  return (
    <div ref={list} className="crane-bot-tabs crane-glide-tabs shrink-0" role="tablist" aria-label={label} data-thumb={Boolean(thumb)}
      onKeyDown={(event) => {
        const current = Math.max(0, tabs.findIndex((item) => item.id === active));
        let next = current;
        switch (event.key) {
          case "Home": next = 0; break;
          case "End": next = tabs.length - 1; break;
          case "ArrowLeft": next = (current + tabs.length - 1) % tabs.length; break;
          case "ArrowRight": next = (current + 1) % tabs.length; break;
          default: return;
        }
        const target = tabs[next];
        if (!target) return;
        event.preventDefault();
        onChange(target.id);
        list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
      }}>
      {thumb && <span aria-hidden className="crane-glide-thumb" style={{ transform: `translateX(${thumb.left}px)`, width: thumb.width }} />}
      {tabs.map((item) => (
        <button key={item.id} type="button" role="tab" data-tab={item.id} id={`${ids}-tab-${item.id}`} aria-selected={active === item.id}
          tabIndex={active === item.id ? 0 : -1} aria-controls={idPrefix ? `${idPrefix}-panel` : undefined} className="crane-bot-tab" onClick={() => onChange(item.id)}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

type BotMemoryFact = {
  key: string;
  note: string;
  recordedAt: number;
  source?: { sessionId: string; turn: number; origin?: "code" | "bot" };
};

type BotMemoryState = {
  notes: string;
  enabled?: boolean;
  facts?: BotMemoryFact[];
  factsUnavailable?: boolean;
  nextBefore?: number;
  namespaceDir?: string;
  origin?: "code" | "bot";
};

function formatMemoryError(problem: unknown, fallback: string): string {
  if (problem instanceof ApiError) {
    const code = typeof problem.payload?.code === "string" ? problem.payload.code : "";
    if (code === "memory_pollution_rejected" || problem.status === 400) {
      return `防污染拦截（400）：${problem.message || "记忆内容包含疑似注入或非法控制字符，已拒绝写入"}`;
    }
    if (code === "memory_write_blocked" || problem.status === 403) {
      return `写入被阻断（403）：${problem.message || "共享群聊上下文禁止写入长期记忆"}`;
    }
    if (problem.message) return problem.message;
  }
  return problem instanceof Error && problem.message ? problem.message : fallback;
}

export function BotMemoryPanel({ roleId, botId, revision }: { roleId?: string; botId?: string; revision: number }) {
  const path = botId
    ? `/api/bots/${encodeURIComponent(botId)}/memory`
    : `/api/roles/${encodeURIComponent(roleId ?? "")}/memory`;
  const [memory, setMemory] = useState<BotMemoryState | null>(null);
  const [error, setError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draftKey, setDraftKey] = useState("");
  const [draftNote, setDraftNote] = useState("");
  const [reload, setReload] = useState(0);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    setMemory(null);
    setNotice("");
    setWriteError("");
  }, [path]);

  useEffect(() => {
    const request = new AbortController();
    controller.current = request;
    setPending(false);
    setError("");
    void apiFetch<BotMemoryState>(path, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]) })
      .then((result) => { if (!request.signal.aborted) setMemory(result); })
      .catch((problem) => { if (!request.signal.aborted) setError(formatMemoryError(problem, "读取记忆失败")); });
    return () => request.abort();
  }, [path, revision, reload]);

  const facts = memory?.facts ?? [];
  const notes = (memory?.notes ?? "").split("\n").map((line) => line.replace(/^[-*]\s*/, "").trim()).filter(Boolean).slice(-6);
  const panelOrigin = memory?.origin ?? (botId ? "bot" : undefined);

  async function loadOlder() {
    const before = memory?.nextBefore;
    const signal = controller.current?.signal;
    if (before === undefined || !signal || pending) return;
    setPending(true);
    setError("");
    try {
      const page = await apiFetch<BotMemoryState>(`${path}?before=${before}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
      if (signal.aborted) return;
      if (page.factsUnavailable) throw new Error();
      setMemory((current) => {
        if (!current) return current;
        const currentFacts = current.facts ?? [];
        const keys = new Set(currentFacts.map((fact) => fact.key));
        const nextBefore = page.nextBefore !== undefined && page.nextBefore < before ? page.nextBefore : undefined;
        return { ...current, facts: [...currentFacts, ...(page.facts ?? []).filter((row) => !keys.has(row.key))], nextBefore };
      });
    } catch {
      if (!signal.aborted) setError("读取更早的记忆失败");
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }

  async function submitMemory(event: React.FormEvent) {
    event.preventDefault();
    if (!botId) return;
    setSaving(true);
    setWriteError("");
    setNotice("");
    try {
      await apiFetch(path, {
        method: "POST",
        body: JSON.stringify({
          ...(draftKey.trim() ? { key: draftKey.trim() } : {}),
          note: draftNote,
        }),
      });
      setDraftNote("");
      setDraftKey("");
      setNotice("已写入 Bot 隔离记忆");
      setReload((n) => n + 1);
    } catch (problem) {
      setWriteError(formatMemoryError(problem, "写入记忆失败"));
    } finally {
      setSaving(false);
    }
  }

  return <div className="space-y-2">
    {(memory?.namespaceDir || panelOrigin) && (
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-2)]" data-testid="memory-namespace">
        {panelOrigin && <span className="crane-bi-chip">origin: {panelOrigin}</span>}
        {memory?.namespaceDir && <code className="truncate rounded bg-[var(--panel-muted)] px-1.5 py-0.5">{memory.namespaceDir}</code>}
      </div>
    )}
    <InlineBanner tone="info" message={notice} onDismiss={() => setNotice("")} dense />
    <InlineBanner tone="error" message={writeError} onDismiss={() => setWriteError("")} dense />
    {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-1"><EmptyLine>{error}</EmptyLine>
      <button type="button" className="crane-secondary crane-btn-sm" onClick={() => { setNotice(""); setReload((n) => n + 1); }}>重试</button></div>}
    {!memory && !error && <EmptyLine>正在读取记忆…</EmptyLine>}
    {memory?.enabled === false && <EmptyLine>此角色已暂停使用记忆</EmptyLine>}
    {memory?.factsUnavailable && <EmptyLine>结构化记忆暂时无法读取</EmptyLine>}
    {memory && memory.enabled !== false && !memory.factsUnavailable && !facts.length && !notes.length && <EmptyLine>还没有记忆条目</EmptyLine>}
    {facts.length > 0 && <ul className="crane-bi-list">{facts.map((fact) =>
      <BotMemoryRow key={`${fact.key}:${fact.recordedAt}`} fact={fact} path={path} defaultOrigin={panelOrigin} onRemoved={() => {
        setNotice("");
        setMemory((current) => current ? { ...current, facts: (current.facts ?? []).filter((row) => row.key !== fact.key) } : current);
      }} onStale={() => { setNotice("记忆已更新，请查看最新内容"); setReload((n) => n + 1); }} />)}</ul>}
    {memory?.nextBefore !== undefined && <button type="button" className="crane-secondary crane-btn-sm" disabled={pending} onClick={() => void loadOlder()}>{pending ? "读取中…" : "显示更早的记忆"}</button>}
    {notes.length > 0 && <ul className="crane-bi-bullets">{notes.map((line, i) => <li key={i}>{line}</li>)}</ul>}
    {botId && (
      <form noValidate onSubmit={(e) => void submitMemory(e)} className="grid gap-1.5 border-t border-[var(--line)] pt-2" data-testid="bot-memory-add-form">
        <input className="crane-field" aria-label="记忆键名（可选）" placeholder="键名（可选，如 user.preference）"
          value={draftKey} onChange={(e) => setDraftKey(e.target.value)} />
        <div className="flex gap-1.5">
          <input className="crane-field min-w-0 flex-1" aria-label="记忆内容" placeholder="写入一条长期记忆…"
            value={draftNote} onChange={(e) => { setDraftNote(e.target.value); if (writeError) setWriteError(""); }} />
          <button type="submit" className="crane-secondary crane-btn-sm shrink-0" disabled={saving}>写入记忆</button>
        </div>
      </form>
    )}
  </div>;
}

export function BotMemoryRow({ fact, path, defaultOrigin, onRemoved, onStale }: {
  fact: BotMemoryFact;
  path: string;
  defaultOrigin?: "code" | "bot";
  onRemoved: () => void;
  onStale: () => void;
}) {
  const url = `${path}/facts?key=${encodeURIComponent(fact.key)}`;
  const [show, setShow] = useState(false);
  const [history, setHistory] = useState<{ history: BotMemoryFact[]; revisionCount: number } | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const historyId = useId();
  const originLabel = fact.source?.origin ?? defaultOrigin;
  useEffect(() => {
    if (!show) return;
    const request = new AbortController();
    setError(false);
    void apiFetch<typeof history>(url, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]) })
      .then((result) => { if (!request.signal.aborted) setHistory(result); })
      .catch(() => { if (!request.signal.aborted) setError(true); });
    return () => request.abort();
  }, [show, url, attempt]);
  return <li className="space-y-1 border-b border-[var(--line)] py-2 last:border-0">
    <div className="flex items-start justify-between gap-1.5">
      <p className="min-w-0 flex-1 break-words text-xs">{fact.note}</p>
      {originLabel && <span className="crane-bi-chip shrink-0">origin: {originLabel}</span>}
    </div>
    <div className="crane-bi-meta break-words">{fact.key} · {new Date(fact.recordedAt).toLocaleString()}</div>
    <div className="flex flex-wrap items-center justify-between gap-1">
      <button type="button" className="crane-secondary crane-btn-sm" aria-expanded={show} aria-controls={historyId} onClick={() => setShow(!show)}>来源与历史</button>
      <ConfirmActionButton ariaLabel={`删除记忆 ${fact.key}`} confirmLabel="删除所有版本" onConfirm={async () => {
        try {
          await apiFetch(`${url}&revision=${fact.recordedAt}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) });
          onRemoved();
        } catch (error) {
          if (error instanceof ApiError && error.payload?.error === "memory_revision_changed") onStale();
          else throw new Error("删除记忆失败，请重试");
        }
      }}><Trash2 aria-hidden /></ConfirmActionButton>
    </div>
    {show && <div id={historyId} className="mt-2 space-y-1">
      {error ? <button type="button" className="crane-secondary crane-btn-sm" onClick={() => setAttempt((n) => n + 1)}>读取历史失败，重试</button>
        : !history ? <EmptyLine>正在读取历史…</EmptyLine>
          : !history.history.length ? <EmptyLine>没有可用的版本</EmptyLine>
            : <ul className="crane-bi-bullets">{history.history.map((row) => <li key={row.recordedAt} className="break-words">
              <div>{row.note}</div>
              <div className="crane-bi-meta">
                {new Date(row.recordedAt).toLocaleString()}
                {row.source ? ` · 会话 ${row.source.sessionId} · 第 ${row.source.turn} 轮` : ""}
                {(row.source?.origin ?? originLabel) ? ` · origin: ${row.source?.origin ?? originLabel}` : ""}
              </div>
            </li>)}</ul>}
      {history && history.revisionCount > history.history.length && <EmptyLine>显示最近 {history.history.length} 个版本</EmptyLine>}
    </div>}
  </li>;
}


const INSTABOX_CMD = "npx instabox@latest sh";

const CLI_LABEL: Record<BotSubscriptionAgent, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  antigravity: "Antigravity",
  copilot: "GitHub Copilot",
  opencode: "OpenCode",
};

function BotComputeSection({ bot, onChanged }: { bot: BotItem; onChanged: () => void }) {
  const [hostMode, setHostMode] = useState<BotComputeHostMode>(bot.computeHost?.mode ?? "local");
  const [sshHost, setSshHost] = useState(bot.computeHost?.sshHost ?? "");
  const [sshPort, setSshPort] = useState(String(bot.computeHost?.sshPort ?? 22));
  const [sshUser, setSshUser] = useState(bot.computeHost?.sshUser ?? "");
  const [gatewayUrl, setGatewayUrl] = useState(bot.computeHost?.gatewayUrl ?? "");
  const [instaboxHint, setInstaboxHint] = useState(bot.computeHost?.instaboxSessionHint ?? "");
  const [mode, setMode] = useState<BotRuntimeMode>(bot.runtimeBinding?.mode ?? "chat");
  const [credSource, setCredSource] = useState<BotCredentialSource>(bot.runtimeBinding?.credentialSource ?? "none");
  const [subAgent, setSubAgent] = useState<BotSubscriptionAgent>(bot.runtimeBinding?.subscriptionAgent ?? "claude-code");
  const [cliProfileMode, setCliProfileMode] = useState<"inherit" | "isolated">(bot.runtimeBinding?.cliProfileMode ?? "inherit");
  const [apiProvider, setApiProvider] = useState(bot.runtimeBinding?.botApiProvider ?? "openai");
  const [apiModel, setApiModel] = useState(bot.runtimeBinding?.botApiModel ?? "");
  const [apiBaseUrl, setApiBaseUrl] = useState(bot.runtimeBinding?.botApiBaseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [caps, setCaps] = useState<BotComputeCapabilities | null>(null);
  const [probe, setProbe] = useState<BotComputeProbeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [loggingInCli, setLoggingInCli] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setHostMode(bot.computeHost?.mode ?? "local");
    setSshHost(bot.computeHost?.sshHost ?? "");
    setSshPort(String(bot.computeHost?.sshPort ?? 22));
    setSshUser(bot.computeHost?.sshUser ?? "");
    setGatewayUrl(bot.computeHost?.gatewayUrl ?? "");
    setInstaboxHint(bot.computeHost?.instaboxSessionHint ?? "");
    setMode(bot.runtimeBinding?.mode ?? "chat");
    setCredSource(bot.runtimeBinding?.credentialSource ?? "none");
    setSubAgent(bot.runtimeBinding?.subscriptionAgent ?? "claude-code");
    setCliProfileMode(bot.runtimeBinding?.cliProfileMode ?? "inherit");
    setApiProvider(bot.runtimeBinding?.botApiProvider ?? "openai");
    setApiModel(bot.runtimeBinding?.botApiModel ?? "");
    setApiBaseUrl(bot.runtimeBinding?.botApiBaseUrl ?? "");
    setApiKey("");
    setProbe(null);
  }, [bot]);

  useEffect(() => {
    let active = true;
    void apiFetch<BotComputeCapabilities>("/api/bot-compute/capabilities")
      .then((res) => { if (active && res && Array.isArray(res.clis)) setCaps(res); })
      .catch(() => {});
    return () => { active = false; };
  }, [bot.id]);

  const buildHostPayload = () => ({
    mode: hostMode,
    ...(hostMode === "vps" && sshHost.trim() ? { sshHost: sshHost.trim() } : {}),
    ...(hostMode === "vps" && sshPort.trim() && Number.isInteger(Number(sshPort)) ? { sshPort: Number(sshPort) } : {}),
    ...(hostMode === "vps" && sshUser.trim() ? { sshUser: sshUser.trim() } : {}),
    ...(hostMode !== "local" && gatewayUrl.trim() ? { gatewayUrl: gatewayUrl.trim() } : {}),
    ...(hostMode === "instabox" && instaboxHint.trim() ? { instaboxSessionHint: instaboxHint.trim() } : {}),
  });

  async function saveCompute(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      await apiFetch(`/api/bots/${encodeURIComponent(bot.id)}/compute`, {
        method: "PATCH",
        body: JSON.stringify({
          transport: "native",
          computeHost: buildHostPayload(),
          runtimeBinding: {
            mode,
            credentialSource: credSource,
            ...(credSource === "subscription-cli" ? { subscriptionAgent: subAgent, cliProfileMode } : {}),
            ...(credSource === "bot-api" ? {
              botApiProvider: apiProvider.trim() || "openai",
              ...(apiModel.trim() ? { botApiModel: apiModel.trim() } : {}),
              ...(apiBaseUrl.trim() ? { botApiBaseUrl: apiBaseUrl.trim() } : {}),
            } : {}),
          },
          ...(credSource === "bot-api" && apiKey.trim() ? { botApiKey: apiKey.trim() } : {}),
        }),
      });
      setApiKey("");
      setNotice("已保存 Bot 算力与运行配置");
      onChanged();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "保存运行配置失败");
    } finally {
      setBusy(false);
    }
  }

  async function loginCliAccount() {
    setLoggingInCli(true); setError(""); setNotice("");
    try {
      const res = await apiFetch<{ launched?: boolean; command?: string; hint?: string }>(`/api/bots/${encodeURIComponent(bot.id)}/compute/login-cli`, {
        method: "POST",
        body: JSON.stringify({ agent: subAgent, cliProfileMode, launch: true }),
      });
      setNotice(res.hint || (res.command ? `已触发登录：${res.command}` : "已拉起 CLI 登录"));
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "拉起 CLI 登录失败");
    } finally {
      setLoggingInCli(false);
    }
  }

  async function runProbe() {
    setProbing(true); setError("");
    try {
      const res = await apiFetch<BotComputeProbeResult>(`/api/bots/${encodeURIComponent(bot.id)}/compute/probe`, {
        method: "POST",
        body: JSON.stringify({ computeHost: buildHostPayload() }),
      });
      setProbe(res);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "连通性探测失败");
    } finally {
      setProbing(false);
    }
  }

  async function copyInstaBox() {
    try {
      await navigator.clipboard?.writeText(INSTABOX_CMD);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  }

  return <div className="space-y-2 text-xs">
    {credSource === "bot-api" && <p className="crane-bi-meta" role="status">
      {bot.hasBotApiKey ? "已绑定 Bot 专用 Key" : "未绑定专用 Key"}
    </p>}

    <form noValidate onSubmit={(e) => void saveCompute(e)} className="grid gap-1.5">
      <label className="grid gap-1">
        <span className="text-[var(--fg-2)]">运行模式</span>
        <select className="crane-select" aria-label="检查器运行模式" value={mode} onChange={(e) => setMode(e.target.value as BotRuntimeMode)}>
          <option value="chat">普通对话 (chat)</option>
          <option value="agent">OpenBot Agent 模式 (agent)</option>
        </select>
      </label>

      <label className="grid gap-1">
        <span className="text-[var(--fg-2)]">认证来源</span>
        <select className="crane-select" aria-label="检查器认证来源" value={credSource} onChange={(e) => setCredSource(e.target.value as BotCredentialSource)}>
          <option value="none">无需额外凭据</option>
          <option value="subscription-cli">订阅 CLI 账号（隔离 profile）</option>
          <option value="bot-api">Bot 专用 API（独立加密存储）</option>
        </select>
      </label>

      {credSource === "subscription-cli" && (
        <div className="space-y-1.5">
          <label className="grid gap-1">
            <span className="text-[var(--fg-2)]">订阅 CLI</span>
            <select className="crane-select" aria-label="检查器订阅 CLI" value={subAgent} onChange={(e) => setSubAgent(e.target.value as BotSubscriptionAgent)}>
              {(Object.keys(CLI_LABEL) as BotSubscriptionAgent[]).map((id) => {
                const cap = caps?.clis.find((c) => c.id === id);
                return <option key={id} value={id}>{CLI_LABEL[id]}{cap ? (cap.installed ? "（已安装）" : "（未安装）") : ""}</option>;
              })}
            </select>
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            <select className="crane-select flex-1" aria-label="检查器 CLI 配置模式" value={cliProfileMode}
              onChange={(e) => setCliProfileMode(e.target.value as "inherit" | "isolated")}>
              <option value="inherit">复用本机已登录 CLI (inherit)</option>
              <option value="isolated">Bot 独立隔离登录 (isolated)</option>
            </select>
            <button type="button" className="crane-secondary crane-btn-sm shrink-0" disabled={loggingInCli} onClick={() => void loginCliAccount()}>
              {loggingInCli ? "拉起中…" : "登录 CLI 账号"}
            </button>
          </div>
        </div>
      )}

      {credSource === "bot-api" && (
        <div className="grid gap-1.5">
          <div className="grid grid-cols-2 gap-1.5">
            <input className="crane-field" aria-label="检查器 API 供应商" placeholder="供应商" value={apiProvider} onChange={(e) => setApiProvider(e.target.value)} />
            <input className="crane-field" aria-label="检查器 API 模型" placeholder="模型" value={apiModel} onChange={(e) => setApiModel(e.target.value)} />
          </div>
          <input className="crane-field" aria-label="检查器 API Base URL" placeholder="Base URL（可选）" value={apiBaseUrl} onChange={(e) => setApiBaseUrl(e.target.value)} />
          <input className="crane-field" type="password" autoComplete="off" aria-label="检查器 Bot 专用 API Key"
            placeholder={bot.hasBotApiKey ? "留空保留现有 Bot 专用 Key" : "输入 Bot 专用 API Key"} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        </div>
      )}

      <label className="grid gap-1">
        <span className="text-[var(--fg-2)]">承载主机</span>
        <select className="crane-select" aria-label="检查器承载主机" value={hostMode} onChange={(e) => setHostMode(e.target.value as BotComputeHostMode)}>
          <option value="local">本机电脑 (local)</option>
          <option value="instabox">InstaBox 免费云电脑 (instabox)</option>
          <option value="vps">自由 VPS (vps)</option>
        </select>
      </label>

      {hostMode === "vps" && (
        <div className="grid gap-1.5">
          <div className="grid grid-cols-3 gap-1.5">
            <input className="crane-field col-span-2" aria-label="检查器 VPS 主机" placeholder="SSH 主机 / IP" value={sshHost} onChange={(e) => setSshHost(e.target.value)} />
            <input className="crane-field" aria-label="检查器 VPS 端口" placeholder="22" value={sshPort} onChange={(e) => setSshPort(e.target.value)} />
          </div>
          <input className="crane-field" aria-label="检查器 VPS 用户" placeholder="SSH 用户名" value={sshUser} onChange={(e) => setSshUser(e.target.value)} />
          <input className="crane-field" aria-label="检查器 VPS 网关" placeholder="HTTP 网关 URL（可选）" value={gatewayUrl} onChange={(e) => setGatewayUrl(e.target.value)} />
        </div>
      )}

      {hostMode === "instabox" && (
        <div className="space-y-1.5 border-t border-[var(--line)] pt-2" data-testid="instabox-guide-card">
          <div className="flex items-center gap-1.5 font-medium">
            <VendorBrandIcon idOrName="instabox" size={14} framed={false} />
            <span>InstaBox 免费云电脑指南</span>
          </div>
          <p className="text-[11px] text-[var(--fg-2)]">免费 4 vCPU / 8 GB RAM Firecracker 微虚机（持久化 <code>/data</code>）。</p>
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded bg-[var(--panel-muted)] px-1.5 py-1 font-mono text-[11px]">{INSTABOX_CMD}</code>
            <button type="button" className="crane-secondary crane-btn-sm inline-flex shrink-0 items-center gap-1" onClick={() => void copyInstaBox()}>
              {copied ? <Check /> : <Copy />}
              <span>{copied ? "已复制" : "复制命令"}</span>
            </button>
          </div>
          <input className="crane-field" aria-label="检查器 InstaBox 网关" placeholder="网关 URL（可选）" value={gatewayUrl} onChange={(e) => setGatewayUrl(e.target.value)} />
          <input className="crane-field" aria-label="检查器 InstaBox 会话标识" placeholder="会话标识（可选）" value={instaboxHint} onChange={(e) => setInstaboxHint(e.target.value)} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <button type="submit" className="crane-primary crane-btn-sm" disabled={busy}>保存配置</button>
        <button type="button" className="crane-secondary crane-btn-sm" disabled={probing} onClick={() => void runProbe()}>
          {probing ? "探测中…" : "连通性探测"}
        </button>
      </div>
    </form>

    {probe && (
      <div className="rounded-lg border border-[var(--line)] bg-[var(--panel-muted)] p-2 text-[11px]" data-testid="bot-compute-probe-result">
        <div className="flex items-center justify-between gap-1 font-medium">
          <span>{probe.reachable ? "连通正常" : "未连通 / 待配置"}</span>
          {probe.latencyMs !== undefined && <span className="tabular-nums text-[var(--fg-2)]">{probe.latencyMs}ms</span>}
        </div>
        <p className="mt-0.5 text-[var(--fg-2)]">{probe.summary}</p>
        {probe.error && <p className="mt-0.5 text-[var(--err)]">{probe.error}</p>}
      </div>
    )}
    <InlineBanner tone="success" message={notice} onDismiss={() => setNotice("")} dense />
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
  </div>;
}

function BotOverview({ bot, rooms, hermes, hermesError, thinking, onShowWebSettings, onChanged, onOpenRoom, revealCompute }: {
  bot: BotItem; rooms: RoomItem[]; hermes?: HermesState | null; hermesError?: string; thinking: boolean; onShowWebSettings?: () => void; onChanged: () => void; onOpenRoom?: (id: string) => void;
  revealCompute?: boolean;
}) {
  const demo = useDemoEnvironment();
  const sample = demo ? demoInspector(bot.name) : null;
  const approvals = useAppStore((s) => s.approvals);
  const revision = useAppStore((s) => s.workspaceRevision);
  const roleId = bot.roleId ?? bot.personaRoleId;
  const mine = approvals.filter((item) => item.botId === bot.id);
  const hermesApprovals = hermes?.approvals ?? [];
  const memberOf = rooms.filter((room) => room.members.includes(bot.id) || (roleId ? room.members.includes(roleId) : false));
  const [pool, setPool] = useState<BotAccountItem[]>([]);
  const [busy, setBusy] = useState(false);
  const actionPending = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [computeRequested, setComputeRequested] = useState(Boolean(revealCompute));
  useLayoutEffect(() => {
    if (revealCompute) setComputeRequested(true);
  }, [revealCompute]);
  const path = `/api/bots/${encodeURIComponent(bot.id)}`;

  useEffect(() => {
    let live = true;
    void fetchBotPool().then((data) => { if (live) setPool(data.accounts.filter((a) => a.botIds.includes(bot.id))); }).catch(() => {});
    return () => { live = false; };
  }, [bot.id, revision]);

  const quotas = pool.flatMap((account) => account.quota ? [{ account, quota: account.quota }] : []);
  const hermesSkills = hermes?.skills ?? [];
  const jobs = hermes?.jobs ?? [];

  async function run<T>(action: () => Promise<T>, done?: string | ((result: T) => string)) {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await action();
      if (done) setNotice(typeof done === "function" ? done(result) : done);
      onChanged();
    }
    catch (problem) { setError(problem instanceof Error ? problem.message : "操作失败"); }
    finally { actionPending.current = false; setBusy(false); }
  }

  const showComputeSection = !bot.presetId || bot.transport === "native" || Boolean(bot.computeHost) || Boolean(bot.runtimeBinding);
  const showBotMemory = Boolean(roleId) || showComputeSection;
  const importedBot = bot.migratedFrom === "botark";

  return <div className="crane-bi-sections">
    <InspectorSection id="account" title="账号" count={pool.length || undefined}>
      {(bot.transport !== "webview" || bot.hasProxy) && <div className="crane-bi-account">
        {bot.transport !== "webview" && <span className="crane-bi-kv"><span>运行方式</span><strong>{bot.presetId === "hermes" ? "Hermes 网关" : "Crane 本机会话"}</strong></span>}
        {bot.hasProxy && <span className="crane-bi-kv"><span>专用代理</span><strong>{bot.proxyLabel || "已设置"}</strong></span>}
      </div>}
      <BotConnection bot={bot} hermes={hermes} hermesError={hermesError} onChanged={onChanged} section="overview" />
      {bot.transport === "webview" && onShowWebSettings && <button type="button" className="crane-secondary crane-btn-sm crane-bi-action mt-2" onClick={onShowWebSettings}>
        <AppWindow aria-hidden />查看网页连接<ChevronRight aria-hidden />
      </button>}
    </InspectorSection>

    {(showComputeSection || revealCompute || computeRequested) && (
      <InspectorSection id="compute" title="算力承载与运行配置" reveal={revealCompute} defaultOpen={!bot.presetId || Boolean(bot.computeHost) || Boolean(bot.runtimeBinding)}>
        <BotComputeSection bot={bot} onChanged={onChanged} />
      </InspectorSection>
    )}

    {memberOf.length > 0 && <InspectorSection id="coordination" title="群聊" count={memberOf.length}>
      <ul className="crane-bi-list">
        {memberOf.map((room) => <li key={room.id}>
          <button type="button" className="crane-bi-row" onClick={() => onOpenRoom?.(room.id)}>
            <Users aria-hidden /><span className="min-w-0 flex-1 truncate">{room.title}</span>
            <ChevronRight aria-hidden />
          </button>
        </li>)}
      </ul>
    </InspectorSection>}

    {(quotas.length > 0 || sample) && <InspectorSection id="plan" title="套餐与额度" demo={!quotas.length && Boolean(sample)}>
      {quotas.length ? quotas.map(({ account, quota }) => <div key={account.id} className="crane-bi-plan">
        <p className="crane-bi-plan-name">{account.displayName}</p>
        {quota.limit != null && Number.isFinite(quota.limit) && quota.limit > 0 && quota.remaining != null && Number.isFinite(quota.remaining)
          ? <QuotaBar label={quota.label} used={Math.max(0, Math.min(quota.limit, quota.limit - quota.remaining))} limit={quota.limit} />
          : <p className="crane-bi-hint">{quota.label} · 剩余额度{quota.remaining != null && Number.isFinite(quota.remaining) ? ` ${quota.remaining}` : "未知"}</p>}
      </div>) : <div className="crane-bi-plan">
        <p className="crane-bi-plan-name">{sample!.plan.name}</p>
        {sample!.plan.bars.map((bar, i) => <QuotaBar key={bar.label} label={bar.label} used={bar.used} limit={bar.limit} unit={bar.unit} tone={i === 1 ? "accent" : "neutral"} />)}
      </div>}
    </InspectorSection>}

    <InspectorSection id="approvals" title="审批" count={mine.length + hermesApprovals.length || undefined}>
      {mine.length + hermesApprovals.length === 0 ? <EmptyLine>没有待处理的审批</EmptyLine> : <ul className="crane-bi-list">
        {mine.map((item) => <li key={item.requestId} className="crane-bi-approval">
          <ShieldAlert aria-hidden /><span className="min-w-0 flex-1"><span className="block truncate">{item.call.name}</span><span className="crane-bi-meta block truncate">{item.reason}</span></span>
          <span className="crane-bi-chip" data-tone="warn">{item.risk}</span>
        </li>)}
        {hermesApprovals.map((item) => <li key={item.id} className="crane-bi-approval">
          <ShieldAlert aria-hidden /><span className="min-w-0 flex-1"><span className="block truncate">{item.description}</span><code className="crane-bi-meta block truncate">{item.command}</code></span>
        </li>)}
      </ul>}
    </InspectorSection>

    <InspectorSection id="session" title="会话与控制">
      <div className="crane-bi-actions">
        {bot.presetId === "hermes"
          ? <button type="button" className="crane-secondary crane-btn-sm crane-bi-action" disabled={busy || !hermes?.configuration || hermes?.running}
              onClick={() => void run(() => apiFetch(`${path}/hermes/action`, { method: "POST", body: JSON.stringify({ action: "new-session" }) }), "已新建 Hermes 会话")}>
              <Plus aria-hidden />新对话
            </button>
          : <ConfirmActionButton ariaLabel="新对话（清空本地记录）" confirmLabel="确认清空本地记录" className="crane-secondary crane-btn-sm crane-bi-action" disabled={busy || thinking}
              onConfirm={() => run(() => apiFetch(`${path}/messages`, { method: "DELETE" }), "已开始新对话")}>
              <Plus aria-hidden />新对话
            </ConfirmActionButton>}
        <button type="button" className="crane-secondary crane-btn-sm crane-bi-action" disabled={busy} onClick={() => useAppStore.getState().refreshWorkspace()}>
          <RefreshCw aria-hidden />刷新记录
        </button>
        {importedBot && <button type="button" className="crane-secondary crane-btn-sm crane-bi-action" disabled={busy || thinking || hermes?.running} onClick={() => void run(async () => {
          const result = await apiFetch<{ addedMessages: number }>(`${path}/sync-botark`, { method: "POST" });
          if (!Number.isSafeInteger(result?.addedMessages) || result.addedMessages < 0) throw new Error("服务器没有返回同步结果");
          return result.addedMessages;
        }, (count) => count ? `已从 BotArk 同步 ${count} 条新消息` : "BotArk 暂无新消息")}>
          <Import aria-hidden />从 BotArk 同步
        </button>}
      </div>
      <p className="crane-bi-hint">{bot.presetId === "hermes" ? "新对话在 Hermes 服务器上新建会话。" : "新对话会清空这个 Bot 在 Crane 本机保存的对话记录；平台网页里的历史不受影响。"}</p>
      {notice && <p role="status" className="crane-bi-hint">{notice}</p>}
      <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
    </InspectorSection>

    {(jobs.length > 0 || sample) && <InspectorSection id="tasks" title="后台任务与子代理" count={jobs.length || sample?.tasks.length} demo={!jobs.length && Boolean(sample)}>
      <ul className="crane-bi-list">
        {jobs.length ? jobs.map((job, index) => <li key={String(job.id ?? index)} className="crane-bi-task">
          <StatusDot attention={job.enabled === false || job.paused === true ? "idle" : "running"} decorative />
          <span className="min-w-0 flex-1 truncate">{String(job.name ?? job.title ?? job.id ?? "")}</span>
          <span className="crane-bi-meta">{job.enabled === false || job.paused === true ? "已暂停" : "运行中"}</span>
        </li>) : sample!.tasks.map((task) => <li key={task.id} className="crane-bi-task">
          <StatusDot attention={toAttention(task.state)} decorative />
          <span className="min-w-0 flex-1 truncate">{task.title}</span>
          {task.progress !== undefined ? <span className="crane-bi-mini-bar" aria-label={`进度 ${Math.round(task.progress * 100)}%`}><i style={{ width: `${task.progress * 100}%` }} /></span>
            : <span className="crane-bi-meta">{task.state === "queued" ? "排队中" : "已完成"}</span>}
        </li>)}
      </ul>
    </InspectorSection>}

    {sample && <InspectorSection id="schedules" title="定时任务与例行" count={sample.schedules.length} demo>
      <ul className="crane-bi-list">
        {sample.schedules.map((item) => <li key={item.id} className="crane-bi-task">
          <CalendarClock aria-hidden /><span className="min-w-0 flex-1 truncate">{item.title}</span>
          <span className="crane-bi-meta tabular-nums">{item.when}</span>
          <span className="crane-switch" data-on={item.enabled} aria-label={item.enabled ? "已启用" : "已暂停"} />
        </li>)}
      </ul>
    </InspectorSection>}

    {(showBotMemory || sample) && <InspectorSection id="memory" title={showBotMemory ? "记忆" : "云端记忆"} count={showBotMemory ? undefined : sample?.memory.length} demo={!showBotMemory && Boolean(sample)} defaultOpen={false}>
      {showBotMemory
        ? <BotMemoryPanel key={bot.id} botId={bot.id} revision={revision} />
        : <ul className="crane-bi-bullets">{sample!.memory.map((line) => <li key={line}>{line}</li>)}</ul>}
    </InspectorSection>}

    {importedBot && bot.botArkNotes && <InspectorSection id="botark-notes" title="BotArk 备注" defaultOpen={false}>
      <p className="whitespace-pre-wrap break-words text-xs text-[var(--fg-2)]">{bot.botArkNotes}</p>
    </InspectorSection>}

    {(hermesSkills.length > 0 || sample) && <InspectorSection id="skills" title="技能" count={hermesSkills.length || sample?.skills.length}
      demo={!hermesSkills.length && Boolean(sample)} defaultOpen={false}>
      {hermesSkills.length ? <ul className="crane-bi-list">
        {hermesSkills.map((skill, i) => <li key={`h${i}`} className="crane-bi-skill"><Sparkles aria-hidden /><span className="min-w-0 flex-1 truncate">{String(skill.name ?? skill.id ?? "")}</span></li>)}
      </ul> : <ul className="crane-bi-list">
        {sample!.skills.map((skill) => <li key={skill.id} className="crane-bi-skill"><Sparkles aria-hidden /><span className="min-w-0 flex-1"><span className="block truncate">{skill.name}</span><span className="crane-bi-meta block truncate">{skill.description}</span></span></li>)}
      </ul>}
    </InspectorSection>}

    {sample && <InspectorSection id="suggestions" title="智能建议" count={sample.suggestions.filter((s) => !dismissed.includes(s.id)).length} demo>
      <div className="crane-bi-suggestions">
        {sample.suggestions.filter((s) => !dismissed.includes(s.id)).map((item) => <article key={item.id} className="crane-bi-suggestion">
          <h4>{item.title}</h4>
          <p>{item.body}</p>
          <div className="flex items-center gap-1.5">
            <button type="button" className="crane-pill-primary" title="演示数据：不会执行真实任务" onClick={() => setNotice(`演示：「${item.title}」不会真正执行`)}>执行</button>
            <button type="button" className="crane-pill-ghost" onClick={() => setDismissed((list) => [...list, item.id])}>忽略</button>
          </div>
        </article>)}
        {sample.suggestions.every((s) => dismissed.includes(s.id)) && <EmptyLine>暂无建议</EmptyLine>}
      </div>
    </InspectorSection>}

    <InspectorSection id="about" title="关于" defaultOpen={false}>
      <dl className="crane-bot-about-list">
        <div><dt>平台</dt><dd>{getPlatformCapability(bot.presetId)?.label ?? platformLabels[bot.presetId ?? ""] ?? "Crane 角色"}</dd></div>
        <div><dt>分组</dt><dd>{bot.group?.trim() || "未分组"}</dd></div>
        <div><dt>置顶</dt><dd>{bot.pinned ? "已置顶" : "否"}</dd></div>
      </dl>
      {bot.description && <p className="crane-bi-hint">{bot.description}</p>}
    </InspectorSection>
  </div>;
}

/** 电脑 / 沙盒 / 环境 / 工具 tab: the platform connection itself. */
function BotComputer({ bot, hermes, hermesError, onOpenWebview, onChanged }: { bot: BotItem; hermes?: HermesState | null; hermesError?: string; onOpenWebview?: () => void; onChanged: () => void }) {
  const cap = getPlatformCapability(bot.presetId);
  if (bot.presetId === "hermes") {
    return <div className="crane-bi-sections">
      <BotConnection key={`t:${bot.id}`} bot={bot} hermes={hermes} hermesError={hermesError} onChanged={onChanged} section="tools" />
      <BotConnection key={`j:${bot.id}`} bot={bot} hermes={hermes} hermesError={hermesError} onChanged={onChanged} section="jobs" />
      {!hermes?.configuration && <InspectorSection id="hermes-offline" title="Hermes 工具"><EmptyLine>连接 Hermes 后这里列出工具组与技能。</EmptyLine></InspectorSection>}
    </div>;
  }
  if (bot.transport !== "webview") return <div className="crane-bi-sections">
    <InspectorSection id="computer-session" title="运行环境"><EmptyLine>当前使用 Crane 本机会话。</EmptyLine></InspectorSection>
  </div>;
  const destination = webSessionUrl(bot.url || cap?.defaultUrl);
  const openNative = destination && onOpenWebview && Boolean(bot.url);
  const proxyProtected = Boolean(bot.hasProxy || bot.webProxyProtected);
  const openExternal = destination && !proxyProtected;

  return <div className="crane-bi-sections">
    <InspectorSection id="computer-session" title="网页连接">
      {destination ? <div className="crane-web-inspector">
        <div className="crane-web-inspector-target">
          {bot.presetId ? <VendorBrandIcon idOrName={bot.presetId} size={20} framed={false} /> : <AppWindow aria-hidden />}
          <div className="min-w-0">
            <strong>{cap?.label ?? bot.name}</strong>
            <span title={destination.host}>{destination.host}</span>
          </div>
        </div>
        {proxyProtected && <p className="crane-web-inspector-policy"><Route aria-hidden />{openNative ? "专用代理" : "需在桌面版通过专用代理打开"}</p>}
        {openNative && <button type="button" className="crane-primary crane-btn-sm crane-web-inspector-primary" onClick={onOpenWebview}>
          <AppWindow aria-hidden />打开原生页面
        </button>}
        {openExternal && <a className="crane-secondary crane-btn-sm crane-web-inspector-external" href={destination.href} target="_blank" rel="noopener noreferrer">
          <ExternalLink aria-hidden />在系统浏览器打开
        </a>}
      </div> : <EmptyLine>没有可打开的网页地址。</EmptyLine>}
    </InspectorSection>
  </div>;
}

function DevicesTab() {
  const [devices, setDevices] = useState<Array<{ id: string; name: string; current?: boolean; lastSeen?: number }> | null>(null);
  useEffect(() => {
    let live = true;
    void apiFetch<typeof devices>("/api/devices").then((list) => { if (live) setDevices(Array.isArray(list) ? list : []); }).catch(() => { if (live) setDevices([]); });
    return () => { live = false; };
  }, []);
  return <div className="crane-bi-sections">
    <InspectorSection id="devices" title="已配对的 Crane 设备" count={devices?.length || undefined}>
      {devices === null ? <EmptyLine>读取中…</EmptyLine> : devices.length === 0 ? <EmptyLine>还没有配对的设备</EmptyLine> : <ul className="crane-bi-list">
        {devices.map((device) => <li key={device.id} className="crane-bi-task"><Laptop aria-hidden /><span className="min-w-0 flex-1 truncate">{device.name}</span>{device.current && <span className="crane-bi-chip" data-tone="ok">本机</span>}</li>)}
      </ul>}
      <p className="crane-bi-hint">这些是能访问这台 Crane 的设备，可在设置里撤销。</p>
    </InspectorSection>
  </div>;
}

function AgentsTab({ bot }: { bot: BotItem }) {
  const [roles, setRoles] = useState<Array<{ id: string; name: string; description?: string }> | null>(null);
  useEffect(() => {
    let live = true;
    void apiFetch<typeof roles>("/api/roles").then((list) => { if (live) setRoles(Array.isArray(list) ? list : []); }).catch(() => { if (live) setRoles([]); });
    return () => { live = false; };
  }, []);
  const bound = bot.roleId ?? bot.personaRoleId;
  return <div className="crane-bi-sections">
    <InspectorSection id="agents" title="可协作的 Crane 角色" count={roles?.length || undefined}>
      {roles === null ? <EmptyLine>读取中…</EmptyLine> : roles.length === 0 ? <EmptyLine>还没有角色</EmptyLine> : <ul className="crane-bi-list">
        {roles.map((role) => <li key={role.id} className="crane-bi-task">
          <CraneBotAvatar seed={role.id} name={role.name} size={22} follow={false} still />
          <span className="min-w-0 flex-1 truncate">{role.name}</span>
          {bound === role.id && <span className="crane-bi-chip" data-tone="ok">已绑定</span>}
        </li>)}
      </ul>}
      <p className="crane-bi-hint">在群聊里 @ 这些角色即可把工作交给它们。</p>
    </InspectorSection>
  </div>;
}

/** Room inspector: members, scheduling mode, per-turn limit, name, workspace. BotArk RoomInspectorPanel idea (MIT). */
function RoomInspector({ room, bots, onChanged, onOpenFiles }: { room: RoomItem; bots: BotItem[]; onChanged: () => void; onOpenFiles: () => void }) {
  const [roles, setRoles] = useState<Array<{ id: string; name: string }>>([]);
  const [title, setTitle] = useState(room.title);
  const [adding, setAdding] = useState("");
  const [error, setError] = useState("");
  const path = `/api/rooms/${encodeURIComponent(room.id)}`;
  useEffect(() => {
    let live = true;
    void apiFetch<Array<{ id: string; name: string }>>("/api/roles").then((list) => { if (live && Array.isArray(list)) setRoles(list); }).catch(() => {});
    return () => { live = false; };
  }, []);
  useEffect(() => setTitle(room.title), [room.title]);
  const patch = (data: object) => void apiFetch(path, { method: "PATCH", body: JSON.stringify(data) }).then(onChanged).catch((problem: Error) => setError(problem.message));
  const nameOf = (id: string) => bots.find((b) => b.id === id || b.roleId === id)?.name ?? roles.find((r) => r.id === id)?.name ?? id;
  const candidates = [...roles.map((r) => ({ id: r.id, name: r.name })), ...bots.filter((b) => b.kind !== "persona" && (b.transport === "native" || b.roleId)).map((b) => ({ id: b.id, name: b.name }))]
    .filter((item, index, all) => !room.members.includes(item.id) && all.findIndex((x) => x.id === item.id) === index);
  const mode = roomMode(room);
  const attachedCount = room.vaultMountIds?.length ?? 0;
  return <div className="crane-bi-sections">
    <InspectorSection id="room-members" title="成员" count={room.members.length}>
      <ul className="crane-bi-list">
        {room.members.map((id) => {
          const bot = bots.find((b) => b.id === id || b.roleId === id);
          return <li key={id} className="crane-bi-member">
            <CraneBotAvatar seed={bot?.id ?? id} name={nameOf(id)} shape={bot?.avatarShape} color={bot?.avatarColor} avatar={bot?.avatar}
              avatarExpression={bot?.avatarExpression} avatarAccessory={bot?.avatarAccessory} avatarAccessories={bot?.avatarAccessories}
              size={26} follow="near" ring="var(--bi-card)" />
            <span className="min-w-0 flex-1"><span className="block truncate">{nameOf(id)}</span><span className="crane-bi-meta block truncate">{bot ? (bot.kind === "platform" ? "平台 Bot" : "Bot") : "Crane 角色"}</span></span>
            <ConfirmActionButton ariaLabel={`移出 ${nameOf(id)}`} confirmLabel="确认移出" className="crane-round-btn crane-round-btn-sm" disabled={room.members.length <= 2 || room.running}
              onConfirm={() => patch({ members: room.members.filter((m) => m !== id) })}><X /></ConfirmActionButton>
          </li>;
        })}
      </ul>
      {candidates.length > 0 && <div className="crane-bi-inline-form">
        <select className="crane-select" aria-label="添加成员" value={adding} onChange={(event) => setAdding(event.target.value)}>
          <option value="">添加成员…</option>
          {candidates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <button type="button" className="crane-pill-primary" disabled={!adding || room.running} onClick={() => { patch({ members: [...room.members, adding] }); setAdding(""); }}>添加</button>
      </div>}
      {room.members.length <= 2 && <p className="crane-bi-hint">群聊至少需要两位成员。</p>}
    </InspectorSection>

    <InspectorSection id="room-schedule" title="调度方式">
      <div className="crane-seg" role="radiogroup" aria-label="房间接力方式">
        {([["manual", "手动 @", "只有被 @ 的成员回复"], ["auto", "自动接力", "成员按顺序接力回复"]] as const).map(([value, label, hint]) =>
          <button key={value} type="button" role="radio" aria-checked={mode === value} className="crane-seg-item" title={hint} disabled={room.running}
            onClick={() => mode !== value && patch({ mode: value })}>{label}</button>)}
      </div>
      <p className="crane-bi-hint">{mode === "manual" ? "只有被 @ 的成员会回复。" : "收到消息后成员依次接力；结构化辩论在对话区底部发起。"}</p>
      {mode !== "manual" && <label className="crane-bi-field">每轮最多回复
        <select className="crane-select" aria-label="每条消息最多回复次数" value={room.maxReplies ?? 10} onChange={(event) => patch({ maxReplies: Number(event.target.value) })}>
          {Array.from({ length: 10 }, (_, i) => i + 1).map((count) => <option value={count} key={count}>{count} 次</option>)}
        </select>
      </label>}
    </InspectorSection>

    <InspectorSection id="room-name" title="房间">
      <form noValidate className="crane-bi-inline-form" onSubmit={(event) => { event.preventDefault(); if (title.trim() && title.trim() !== room.title) patch({ title: title.trim() }); }}>
        <input className="crane-field" aria-label="房间名称" value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} />
        <button type="submit" className="crane-pill-ghost" disabled={!title.trim() || title.trim() === room.title}>重命名</button>
      </form>
      <button type="button" className="crane-bi-row" onClick={onOpenFiles}>
        <FolderOpen aria-hidden /><span className="min-w-0 flex-1 truncate">工作区资料</span>
        <span className="crane-bi-meta">{attachedCount ? `${attachedCount} 个目录` : "未授权"}</span><ChevronRight aria-hidden />
      </button>
      {room.seal && <p className="crane-bi-hint">已定稿：{room.seal.title}</p>}
      <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
    </InspectorSection>
    <RoomSettings room={room} onChanged={onChanged} hideRelay />
  </div>;
}

function BotConnection({ bot, hermes, hermesError, onChanged, section = "overview" }: { bot: BotItem; hermes?: HermesState | null; hermesError?: string; onChanged: () => void; section?: InspectorTabId }) {
  const at = (id: InspectorTabId) => section === id;
  const baseErrorId = useId();
  const baseInputRef = useRef<HTMLInputElement>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const connected = hermes?.configuration;
  const authFailed = /401|403|unauthorized|forbidden|key|认证|鉴权/i.test(hermesError ?? "");
  const [base, setBase] = useState(connected?.baseUrl ?? bot.hermesDetected?.apiBase ?? "http://127.0.0.1:8642");
  const [baseError, setBaseError] = useState("");
  const [key, setKey] = useState("");
  const [model, setModel] = useState(connected?.model ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const path = `/api/bots/${encodeURIComponent(bot.id)}`;

  async function run(action: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await action(); onChanged(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : "操作失败"); }
    finally { setBusy(false); }
  }
  const doHermes = (action: string, id?: unknown, allow?: boolean) => run(() => apiFetch(`${path}/hermes/action`, {
    method: "POST", body: JSON.stringify({ action, id, allow }),
  }));

  return <>
    {bot.presetId === "hermes" ? <>
      {at("overview") && connected && hermes?.approvals?.length ? <details className="crane-inspector-section" open>
        <summary><ShieldAlert aria-hidden />待审批 ({hermes.approvals.length})</summary>
        {hermes.approvals.map((approval) => <div key={approval.id} className="space-y-1 py-2 text-xs">
          <p>{approval.description}</p>
          <pre className="max-h-20 overflow-auto whitespace-pre-wrap break-all">{approval.command}</pre>
          <div className="flex gap-2">
            <button type="button" className="crane-primary" disabled={busy} onClick={() => void doHermes("approve", approval.id, true)}>允许一次</button>
            <button type="button" className="crane-icon-button" disabled={busy} onClick={() => void doHermes("approve", approval.id, false)}>拒绝</button>
          </div>
        </div>)}
      </details> : null}
      {at("jobs") && connected && hermes?.jobs && <details className="crane-inspector-section" open={hermes.jobs.some((j) => j.enabled !== false && j.paused !== true)}>
        <summary><CalendarClock />正在运行的任务与定时任务</summary>
        {hermes.jobs.length === 0 && <p className="pt-2 text-xs text-[var(--fg-2)]">暂无任务</p>}
        {hermes.jobs.map((job, index) => <div key={String(job.id ?? index)} className="space-y-1 border-t border-[var(--line)] py-2 text-xs">
          <p className="truncate">{String(job.name ?? job.title ?? job.id ?? "")}</p>
          <div className="flex gap-1">
            <button type="button" className="crane-icon-button text-xs" disabled={busy || !job.id}
              onClick={() => void doHermes(job.enabled === false || job.paused === true ? "job-resume" : "job-pause", job.id)}>
              {job.enabled === false || job.paused === true ? "恢复" : "暂停"}
            </button>
            <button type="button" className="crane-icon-button text-xs" disabled={busy || !job.id} onClick={() => void doHermes("job-run", job.id)}>执行一次</button>
          </div>
        </div>)}
      </details>}
      {at("sessions") && connected && hermes?.sessions && <details className="crane-inspector-section" open>
        <summary><MessagesSquare aria-hidden />会话</summary>
        <div className="max-h-44 space-y-1 overflow-y-auto pt-2">
          <button type="button" disabled={busy || hermes.running} className="crane-primary" onClick={() => void doHermes("new-session")}>新建会话</button>
          {hermes.sessions.map((session) => {
            const id = session.id ?? session.session_id;
            if (typeof id !== "string") return null;
            return <button type="button" key={id} disabled={busy || hermes.running} aria-pressed={connected.sessionId === id}
              className="block w-full truncate rounded-md px-1.5 py-1.5 text-left text-xs hover:bg-[var(--surface-2)] aria-pressed:bg-[var(--surface-2)]"
              onClick={() => void doHermes("session", id)}>{String(session.title || id)}</button>;
          })}
        </div>
      </details>}
      {at("overview") && <details open={!connected || authFailed} className="crane-inspector-section">
        <summary><Server />{connected ? "Hermes 连接" : "连接 Hermes API"}</summary>
        {authFailed && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--warn)]/40 bg-[var(--warn)]/10 px-2.5 py-1.5 text-xs">
            <span className="text-[var(--fg)]">Hermes 认证失效，请重新输入凭据</span>
            <button type="button" className="crane-secondary crane-btn-sm shrink-0" onClick={() => keyInputRef.current?.focus()}>
              重新认证
            </button>
          </div>
        )}
        <form noValidate className="grid gap-2 pt-2" onSubmit={(event) => {
          event.preventDefault();
          if (!isValidHttpUrl(base)) {
            setBaseError("请输入有效的 HTTP/HTTPS 地址，例如 http://127.0.0.1:8642");
            baseInputRef.current?.focus();
            return;
          }
          setBaseError("");
          void run(async () => {
            await apiFetch(`${path}/hermes`, { method: "POST", body: JSON.stringify({ baseUrl: base.trim(), apiKey: key || undefined, model }) });
            setKey("");
          });
        }}>
          <div className="grid gap-1 text-xs">
            <label htmlFor={`hermes-base-${bot.id}`}>API 地址</label>
            <input ref={baseInputRef} id={`hermes-base-${bot.id}`} className="crane-field" type="text" inputMode="url"
              autoCorrect="off" autoCapitalize="none" spellCheck={false}
              aria-invalid={baseError ? "true" : "false"} aria-describedby={baseError ? baseErrorId : undefined}
              placeholder="http://127.0.0.1:8642" value={base}
              onChange={(event) => { setBase(event.target.value); if (baseError) setBaseError(""); }} />
            <FieldError id={baseErrorId} message={baseError} />
          </div>
          <label className="grid gap-1 text-xs">API Server Key<input ref={keyInputRef} className="crane-field" type="password" autoComplete="off" placeholder={connected ? "留空保留现有凭据" : "Hermes API Server Key"}
            value={key} onChange={(event) => setKey(event.target.value)} /></label>
          <label className="grid gap-1 text-xs">默认模型<input className="crane-field" list={`hermes-model-${bot.id}`} value={model} placeholder="Hermes 默认值" onChange={(event) => setModel(event.target.value)} /></label>
          <datalist id={`hermes-model-${bot.id}`}>{hermes?.models?.map((item) => <option key={String(item.id)} value={String(item.id)} />)}</datalist>
          <button type="submit" className="crane-primary" disabled={busy || hermes?.running}>{connected ? "更新连接" : "测试并连接"}</button>
        </form>
      </details>}
      {at("tools") && connected && hermes?.skills && <Inventory label="技能" rows={hermes.skills} open />}
      {at("tools") && connected && hermes?.toolsets && <Inventory label="工具组" rows={hermes.toolsets} open />}
    </> : at("overview") && bot.transport === "webview" ? <>
      <BotAccountsSection bot={bot} />
      <BotNetworkSection bot={bot} onChanged={onChanged} />
      <BotPermissionsSection bot={bot} />
    </> : null}
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
  </>;
}

function RoomTools({ room }: { room: RoomItem }) {
  const mcpErrorId = useId();
  const portErrorId = useId();
  const tokenErrorId = useId();
  const mcpInputRef = useRef<HTMLTextAreaElement>(null);
  const portInputRef = useRef<HTMLInputElement>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const [servers, setServers] = useState<Array<{ name: string; transport: string }>>([]);
  const [opened, setOpened] = useState(true);
  const [json, setJson] = useState("");
  const [jsonError, setJsonError] = useState("");
  const [port, setPort] = useState("8797");
  const [portError, setPortError] = useState("");
  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const path = `/api/rooms/${encodeURIComponent(room.id)}/tools`;
  useEffect(() => {
    if (!opened) return;
    let active = true;
    void apiFetch<{ servers: typeof servers }>(path).then((result) => { if (active) setServers(result.servers ?? []); })
      .catch((problem: Error) => { if (active) setError(problem.message); });
    return () => { active = false; };
  }, [path, opened]);

  async function change(body: unknown) {
    setBusy(true); setError("");
    try {
      const result = await apiFetch<{ servers: typeof servers }>(path, { method: "POST", body: JSON.stringify(body) });
      setServers(result.servers);
      setJson(""); setToken("");
    } catch (problem) { setError(problem instanceof Error ? problem.message : "工具配置失败"); }
    finally { setBusy(false); }
  }

  return <details className="crane-inspector-section" open onToggle={(event) => setOpened(event.currentTarget.open)}>
    <summary><Wrench />房间工具</summary>
    <p className="py-1.5 text-xs text-[var(--fg-2)]">Crane 运行器的每次 MCP 调用都需要审批。</p>
    {servers.map((item) => <div key={item.name} className="flex items-center gap-1.5 text-xs">
      <span className="min-w-0 flex-1 truncate">{item.name} · {item.transport}</span>
      <ConfirmActionButton
        ariaLabel={`移除 ${item.name}`}
        confirmLabel="确认移除"
        disabled={busy || room.running}
        className="crane-icon-button"
        onConfirm={() => change({ remove: item.name })}
      >
        <X />
      </ConfirmActionButton>
    </div>)}
    <form noValidate onSubmit={(event) => {
      event.preventDefault();
      if (!json.trim()) {
        setJsonError("请粘贴 mcpServers JSON 配置");
        mcpInputRef.current?.focus();
        return;
      }
      try {
        const parsed = JSON.parse(json);
        setJsonError("");
        void change({ mcpServers: parsed?.mcpServers ?? parsed });
      } catch {
        setJsonError("请输入有效的 MCP JSON 配置");
        mcpInputRef.current?.focus();
      }
    }} className="grid gap-1.5 py-2">
      <div>
        <textarea ref={mcpInputRef} className="crane-field" aria-label="房间 MCP 配置" aria-invalid={jsonError ? "true" : "false"}
          aria-describedby={jsonError ? mcpErrorId : undefined} placeholder="粘贴 mcpServers JSON" rows={3} value={json}
          onChange={(event) => { setJson(event.target.value); if (jsonError) setJsonError(""); }} />
        <FieldError id={mcpErrorId} message={jsonError} />
      </div>
      <button type="submit" className="crane-primary" disabled={busy || room.running}>导入 MCP 配置</button>
    </form>
    <form noValidate className="grid gap-1.5 border-t border-[var(--line)] pt-2 text-xs" onSubmit={(event) => {
      event.preventDefault();
      const portNum = Number(port);
      let firstInvalid: HTMLInputElement | null = null;
      if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
        setPortError("请输入 1024–65535 之间的有效端口");
        firstInvalid = portInputRef.current;
      } else {
        setPortError("");
      }
      if (!token.trim()) {
        setTokenError("请输入 DS Bot 客户端令牌");
        if (!firstInvalid) firstInvalid = tokenInputRef.current;
      } else {
        setTokenError("");
      }
      if (firstInvalid) { firstInvalid.focus(); return; }
      void change({ dsBot: { port: portNum, token: token.trim() } });
    }}>
      <span className="font-medium">DS Bot</span>
      <div>
        <input ref={portInputRef} className="crane-field" type="text" inputMode="numeric" aria-label="DS Bot 端口"
          aria-invalid={portError ? "true" : "false"} aria-describedby={portError ? portErrorId : undefined}
          value={port} onChange={(event) => { setPort(event.target.value); if (portError) setPortError(""); }} />
        <FieldError id={portErrorId} message={portError} />
      </div>
      <div>
        <input ref={tokenInputRef} className="crane-field" type="password" aria-label="DS Bot 客户端令牌" placeholder="客户端令牌"
          aria-invalid={tokenError ? "true" : "false"} aria-describedby={tokenError ? tokenErrorId : undefined}
          autoComplete="off" value={token} onChange={(event) => { setToken(event.target.value); if (tokenError) setTokenError(""); }} />
        <FieldError id={tokenErrorId} message={tokenError} />
      </div>
      <button type="submit" className="crane-primary" disabled={busy || room.running}>连接 DS Bot</button>
    </form>
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense className="mt-2" />
  </details>;
}

function Inventory({ label, rows, open }: { label: string; rows: Row[]; open?: boolean }) {
  return <details className="crane-inspector-section" open={open}>
    <summary><Wrench />{label}</summary>
    <ul className="space-y-1 pt-2 text-xs text-[var(--fg-2)]">
      {rows.length ? rows.map((item, index) => <li key={index}>{String(item.name ?? item.title ?? item.id ?? "")}</li>) : <li>暂无记录</li>}
    </ul>
  </details>;
}

function RoomSettings({ room, onChanged, hideRelay = false }: { room: RoomItem; onChanged: () => void; hideRelay?: boolean }) {
  const appErrId = useId();
  const botErrId = useId();
  const chanErrId = useId();
  const appRef = useRef<HTMLInputElement>(null);
  const botRef = useRef<HTMLInputElement>(null);
  const chanRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [appToken, setAppToken] = useState("");
  const [botToken, setBotToken] = useState("");
  const [channelId, setChannelId] = useState("");
  const [threadTs, setThreadTs] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ app?: string; bot?: string; channel?: string }>({});
  const [pairing, setPairing] = useState("");
  const path = `/api/rooms/${encodeURIComponent(room.id)}`;

  const patch = (data: object) => void apiFetch(path, { method: "PATCH", body: JSON.stringify(data) }).then(onChanged)
    .catch((problem: Error) => setError(problem.message));
  return <>
    {!hideRelay && <section className="crane-inspector-section crane-room-settings space-y-2 text-xs" aria-label="房间设置">
      {/* Title and member count live in the identity header above (R17.5). */}
      <h3 className="crane-bot-about-title">接力设置</h3>
      <label className="grid gap-1">接力方式
        <select className="crane-select" aria-label="房间接力方式" value={roomMode(room)} onChange={(event) => patch({ mode: event.target.value })}>
          <option value="manual">手动指派</option><option value="auto">自动接力</option>
        </select>
      </label>
      {roomMode(room) !== "manual" && <label className="grid gap-1">每条消息最多回复次数
        <select className="crane-select" value={room.maxReplies ?? 10} onChange={(event) => patch({ maxReplies: Number(event.target.value) })}>
          {Array.from({ length: 10 }, (_, i) => i + 1).map((count) => <option value={count} key={count}>{count}</option>)}
        </select>
      </label>}
    </section>}
    <details className="crane-inspector-section">
      <summary><Link2 />Slack Socket Mode</summary>
      <form noValidate className="grid gap-2 pt-2" onSubmit={(event) => {
        event.preventDefault();
        const nextErrors: { app?: string; bot?: string; channel?: string } = {};
        if (!appToken.trim()) nextErrors.app = "请输入 Slack App Token (xapp-…)";
        if (!botToken.trim()) nextErrors.bot = "请输入 Slack Bot Token (xoxb-…)";
        if (!channelId.trim()) nextErrors.channel = "请输入 Slack 频道 ID";
        if (nextErrors.app || nextErrors.bot || nextErrors.channel) {
          setFieldErrors(nextErrors);
          if (nextErrors.app) appRef.current?.focus();
          else if (nextErrors.bot) botRef.current?.focus();
          else chanRef.current?.focus();
          return;
        }
        setFieldErrors({});
        setError(""); setPairing("");
        void apiFetch<{ id: string }>("/api/channels", { method: "POST", body: JSON.stringify({
          kind: "slack-socket", role: `room:${room.id}`, name: room.title, token: `${appToken.trim()}|${botToken.trim()}`,
          options: { channelId: channelId.trim(), threadTs: threadTs.trim() },
        }) }).then(async (channel) => {
          setAppToken(""); setBotToken("");
          const pair = await apiFetch<{ code: string }>(`/api/channels/${encodeURIComponent(channel.id)}/pair`, { method: "POST" });
          setPairing(pair.code);
        }).catch((problem: Error) => setError(problem.message));
      }}>
        <div>
          <input ref={appRef} className="crane-field" type="password" aria-label="Slack App Token" placeholder="App Token (xapp-…)" autoComplete="off"
            aria-invalid={fieldErrors.app ? "true" : "false"} aria-describedby={fieldErrors.app ? appErrId : undefined}
            value={appToken} onChange={(event) => { setAppToken(event.target.value); if (fieldErrors.app) setFieldErrors((c) => ({ ...c, app: undefined })); }} />
          <FieldError id={appErrId} message={fieldErrors.app} />
        </div>
        <div>
          <input ref={botRef} className="crane-field" type="password" aria-label="Slack Bot Token" placeholder="Bot Token (xoxb-…)" autoComplete="off"
            aria-invalid={fieldErrors.bot ? "true" : "false"} aria-describedby={fieldErrors.bot ? botErrId : undefined}
            value={botToken} onChange={(event) => { setBotToken(event.target.value); if (fieldErrors.bot) setFieldErrors((c) => ({ ...c, bot: undefined })); }} />
          <FieldError id={botErrId} message={fieldErrors.bot} />
        </div>
        <div>
          <input ref={chanRef} className="crane-field" placeholder="频道 ID" aria-label="Slack 频道 ID"
            aria-invalid={fieldErrors.channel ? "true" : "false"} aria-describedby={fieldErrors.channel ? chanErrId : undefined}
            value={channelId} onChange={(event) => { setChannelId(event.target.value); if (fieldErrors.channel) setFieldErrors((c) => ({ ...c, channel: undefined })); }} />
          <FieldError id={chanErrId} message={fieldErrors.channel} />
        </div>
        <input className="crane-field" placeholder="线程时间戳（可选）" aria-label="Slack 线程时间戳" value={threadTs} onChange={(event) => setThreadTs(event.target.value)} />
        <button className="crane-primary" type="submit">连接房间</button>
        {pairing && <InlineBanner tone="success" dense>在已绑定的对话中发送配对码 <code className="font-mono font-semibold">{pairing}</code>。</InlineBanner>}
      </form>
    </details>
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
  </>;
}

function WorkspaceDocuments({ mounts: suppliedMounts, scope, room, onChanged, onQuote }: {
  mounts?: VaultMountItem[]; scope: BotItem | RoomItem; room: boolean; onChanged: () => void; onQuote: (quote: CanvasQuoteItem) => void;
}) {
  const rootErrId = useId();
  const rootRef = useRef<HTMLInputElement>(null);
  const [location, setLocation] = useState<{ id: string; dir: string } | null>(null);
  const [files, setFiles] = useState<Array<{ rel: string; name: string; kind: string; isDir?: boolean }>>([]);
  const [document, setDocument] = useState<{ rel: string; mime: string; base64?: string; text?: string } | null>(null);
  const [root, setRoot] = useState("");
  const [rootError, setRootError] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const readRequest = useRef<AbortController | null>(null);
  const [loadedMounts, setLoadedMounts] = useState<VaultMountItem[]>();
  const [mountError, setMountError] = useState("");
  const [mountRevision, setMountRevision] = useState(0);
  const mounts = suppliedMounts ?? loadedMounts;
  const scopeMounts = scope.vaultMountIds?.join(",") ?? "";
  useEffect(() => {
    if (suppliedMounts) return;
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    setMountError("");
    void apiFetch<{ mounts?: VaultMountItem[] }>("/api/vault/mounts", { signal }).then((data) => {
      if (!Array.isArray(data?.mounts)) throw new Error("服务器没有返回目录列表");
      if (!request.signal.aborted) setLoadedMounts(data.mounts);
    }).catch((problem: unknown) => {
      if (!request.signal.aborted) setMountError(problem instanceof Error ? problem.message : "文件库加载失败");
    });
    return () => request.abort();
  }, [suppliedMounts, mountRevision, scopeMounts]);
  const refreshMounts = () => setMountRevision((value) => value + 1);
  const allowed = scope.vaultMountIds ?? [];
  const list = mounts?.filter((mount) => allowed.includes(mount.id)) ?? [];
  const missingCount = allowed.filter((id) => !mounts?.some((mount) => mount.id === id)).length;
  const visibleLocation = location && list.some((mount) => mount.id === location.id) ? location : null;
  const startRead = useCallback(() => {
    readRequest.current?.abort();
    const request = new AbortController();
    readRequest.current = request;
    setLoading(true);
    setDocument(null);
    setError("");
    return request;
  }, []);
  const load = useCallback(async (id: string, dir: string) => {
    const request = startRead();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    setLocation({ id, dir });
    setFiles([]);
    try {
      const body = await apiFetch<{ entries?: typeof files }>(`/api/vault/mounts/${encodeURIComponent(id)}/files?dir=${encodeURIComponent(dir)}`, { signal });
      if (signal.aborted) return;
      if (!Array.isArray(body?.entries)) throw new Error("目录读取失败：服务器没有返回文件列表");
      setFiles(body.entries.filter((entry) => typeof entry?.rel === "string" && typeof entry.name === "string"));
    } catch (problem) {
      if (!request.signal.aborted) setError(problem instanceof Error ? problem.message : "读取目录失败");
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [startRead]);
  async function preview(id: string, rel: string) {
    const request = startRead();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    try {
      const body = await apiFetch<NonNullable<typeof document>>(`/api/vault/mounts/${encodeURIComponent(id)}/read?path=${encodeURIComponent(rel)}`, { signal });
      if (signal.aborted) return;
      if (typeof body?.rel !== "string" || typeof body?.mime !== "string") throw new Error("文件读取失败：服务器没有返回有效文件");
      setDocument({
        rel: body.rel,
        mime: body.mime,
        text: typeof body.text === "string" ? body.text : undefined,
        base64: typeof body.base64 === "string" ? body.base64 : undefined,
      });
    } catch (problem) {
      if (!request.signal.aborted) setError(problem instanceof Error ? problem.message : "读取文件失败");
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }
  const attach = (ids: string[]) => apiFetch(`/api/${room ? "rooms" : "bots"}/${encodeURIComponent(scope.id)}${room ? "/vault" : ""}`, {
    method: room ? "POST" : "PATCH", body: JSON.stringify(room ? { mountIds: ids } : { vaultMountIds: ids }),
  });
  const media = document?.base64 && /^(image\/(?:gif|jpeg|png|webp)|audio\/(?:mpeg|wav)|video\/mp4|application\/pdf)$/.test(document.mime)
    ? `data:${document.mime};base64,${document.base64}` : undefined;

  useEffect(() => () => readRequest.current?.abort(), []);
  useEffect(() => {
    if (!location || visibleLocation) return;
    readRequest.current?.abort();
    setLocation(null);
    setFiles([]);
    setDocument(null);
    setLoading(false);
  }, [location, visibleLocation]);

  return <>
    {mountError && <InlineBanner tone="error" dense className="mb-2">
      <span>文件库加载失败 · {mountError}</span>
      <button type="button" className="ml-2 underline" onClick={refreshMounts}>重试</button>
    </InlineBanner>}
    {!mounts && !mountError && <p role="status" className="crane-bi-hint">正在读取文件库…</p>}
    {mounts && <InspectorSection id="workspace-library" title="授权目录与文件" count={list.length}
      action={!suppliedMounts && <button type="button" className="crane-round-btn crane-round-btn-sm" aria-label="刷新文件库" onClick={refreshMounts}><RefreshCw /></button>}>
    <div className="space-y-2">
      {!list.length && <EmptyLine>暂无授权目录。</EmptyLine>}
      {missingCount > 0 && <InlineBanner tone="warning" dense message={`${missingCount} 个目录授权已失效。请重新授权原目录。`} />}
      {list.map((mount) => <div key={mount.id} className="flex items-center gap-1 text-xs">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1 truncate py-1 text-left hover:text-[var(--accent)]" onClick={() => void load(mount.id, ".")}><FolderOpen />{mount.label}</button>
        <button type="button" className="crane-icon-button" aria-label={`取消授权 ${mount.label}`} onClick={() => void attach(allowed.filter((id) => id !== mount.id)).then(onChanged)
          .catch((problem: Error) => setError(problem.message))}><X /></button>
      </div>)}
      {mounts.some((mount) => !allowed.includes(mount.id)) && <select className="crane-select" aria-label="授权已有目录" value="" onChange={(event) => {
        if (event.target.value) void attach([...allowed, event.target.value]).then(onChanged).catch((problem: Error) => setError(problem.message));
      }}>
        <option value="">授权已有目录</option>
        {mounts.filter((mount) => !allowed.includes(mount.id)).map((mount) => <option key={mount.id} value={mount.id}>{mount.label}</option>)}
      </select>}
      <form noValidate className="space-y-1" onSubmit={(event) => {
        event.preventDefault();
        if (!root.trim()) {
          setRootError("请输入要授权的本地目录路径");
          rootRef.current?.focus();
          return;
        }
        setRootError("");
        void apiFetch<VaultMountItem>("/api/vault/mounts", { method: "POST", body: JSON.stringify({ rootPath: root.trim() }) })
          .then((mount) => {
            refreshMounts();
            return attach([...allowed, mount.id]);
          }).then(() => { setRoot(""); onChanged(); }).catch((problem: Error) => setError(problem.message));
      }}>
        <div className="flex gap-1.5">
          <input ref={rootRef} className="crane-field" aria-label="授权本地目录" placeholder="本地目录路径"
            aria-invalid={rootError ? "true" : "false"} aria-describedby={rootError ? rootErrId : undefined}
            value={root} onChange={(event) => { setRoot(event.target.value); if (rootError) setRootError(""); }} />
          <button type="submit" className="crane-primary shrink-0">授权</button>
        </div>
        <FieldError id={rootErrId} message={rootError} />
      </form>
      {visibleLocation && <div className="space-y-1 rounded-lg border border-[var(--line)] p-1.5 text-xs">
        {visibleLocation.dir !== "." && <button type="button" className="text-[var(--accent)]" onClick={() => void load(visibleLocation.id, visibleLocation.dir.split("/").slice(0, -1).join("/") || ".")}>↑ 返回上一级</button>}
        {loading && <p role="status" className="px-1 text-[var(--fg-2)]">正在读取…</p>}
        {!loading && !error && !files.length && <p className="px-1 text-[var(--fg-2)]">空目录</p>}
        {files.map((file) => <button type="button" key={file.rel} className="flex w-full items-center gap-1.5 truncate rounded-md px-1 py-1.5 text-left hover:bg-[var(--surface-2)]" onClick={() => {
          if (file.kind === "dir" || file.isDir) void load(visibleLocation.id, file.rel);
          else void preview(visibleLocation.id, file.rel);
        }}>{file.kind === "dir" || file.isDir ? <ChevronRight /> : <FileText />}<span className="truncate">{file.name}</span></button>)}
      </div>}
      {visibleLocation && document && <section className="space-y-2 rounded-lg border border-[var(--line)] p-2 text-xs" aria-label="文件预览">
        <p className="truncate font-medium">{document.rel}</p>
        {document.text != null ? <div className="max-h-70 overflow-y-auto"><StreamingMessage turnId={`document:${scope.id}:${visibleLocation.id}:${document.rel}`} staticText={document.text} streaming={false} /></div> : null}
        {media && document.mime.startsWith("image/") && <img src={media} alt={document.rel} className="w-full rounded" />}
        {media && document.mime.startsWith("video/") && <video controls src={media} className="w-full" />}
        {media && document.mime.startsWith("audio/") && <audio controls src={media} className="w-full" />}
        {media && document.mime === "application/pdf" && <object type="application/pdf" data={media} className="h-52 w-full">PDF</object>}
        {document.text && <button type="button" className="crane-primary" onClick={() => onQuote({ id: newId(), sourceLabel: document.rel, text: document.text!.slice(0, 20000) })}>引用到对话</button>}
      </section>}
      <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
    </div>
    </InspectorSection>}
  </>;
}
