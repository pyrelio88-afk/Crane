import { newId } from "../../lib/ids.ts";
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowUp, BookUser, Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Code2, Ellipsis, ExternalLink, FolderOpen, Globe, History, MessageSquareText, PanelRight, Pin, PinOff, Plus, RefreshCw, Share, ShieldAlert, Square, X, AppWindow, MessagesSquare, RotateCcw, Server, ArrowDownToLine, FolderSearch, CheckCheck, Import, LogIn, Mic, Route, Camera, Bell } from "../../components/Icons.tsx";
import { apiFetch, streamPostSSE } from "../../lib/api.ts";
import type { NativeDownloadState, NativePageBounds, NativePageState, NativePermissionPrompt } from "../../lib/bot-native-view.ts";
import "../../styles/r177-bot-net.css";
import { NETWORK_LABELS, botNetworkOf } from "./bot-network.ts";
import { appendVoiceSegment } from "../../lib/use-voice-caret.ts";
import { readWorkspacePreference, useWorkspaceDraft, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { Popover } from "../../components/ui/Popover.tsx";
import { useMediaQuery } from "../../lib/use-media-query.ts";
import { BOT_PERMISSIONS_CHANGED_EVENT, BOT_RUNNING_EVENT, EDIT_BOT_EVENT, OPEN_BOT_WEB_EVENT, type BotRunningDetail } from "../../lib/nav-slots.ts";
import { useAppStore } from "../../store/app-store.ts";
import { BotAppearanceModal } from "../../features/bot-appearance/BotAppearanceModal.tsx";
import { ComposerApprovalDeck } from "../../components/ComposerApprovalDeck.tsx";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { CopyReplyButton, VoiceCaretButton } from "../../components/VoiceCaretButton.tsx";
import { getPlatformCapability } from "./platform-capabilities.ts";
import { RoleCardMenuBody, useRoleCards } from "../../components/RoleCardPicker.tsx";
import { streamStore } from "../../stream/stream-store.ts";
import { StreamingMessage, useDeterministicScroll } from "../../stream/StreamingMessage.tsx";
import type { BotItem, BotSessionItem, CanvasQuoteItem } from "../../lib/types/bot.ts";
import type { HermesState } from "./BotWorkbench.tsx";

type ChatEvent = {
  id: string | number;
  type: "user" | "assistant" | "error";
  text: string;
  liveTurnId?: string;
  stableTurnId?: string;
  streaming?: boolean;
  /** RB2 BU-09: the turn was stopped; text is the part streamed before the stop. */
  status?: "cancelled" | "limit";
};

type BotView = "webview" | "chat";

type PendingDelivery = {
  requestId: string;
  prompt: string;
  rawText: string;
  quotes: CanvasQuoteItem[];
  model?: string;
  roleCardId?: string | null;
  status: "sending" | "accepted" | "uncertain" | "failed_not_accepted";
  error?: string;
  requiresConfiguration?: boolean;
  createdAt: number;
};

/** Shared "this bot is generating" signal for the sidebar, inspector and capsule avatars (presentation only). */

/** Placeholders cannot ellipsize (they wrap inside a one-row composer): cap very long Bot names.
 *  The caller's placeholder already ends in "…", so the cut adds none of its own. */
/** Below ~360px the named placeholder cannot fit one line of the capsule composer; fall back to a plain one. */
const NARROW_COMPOSER_QUERY = "(max-width: 360px)";

function shortLabel(name: string, max = 16): string {
  const chars = Array.from(name.trim());
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : name;
}

export function announceBotRunning(botId: string, running: boolean, sessionId?: string) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<BotRunningDetail>(BOT_RUNNING_EVENT, {
      detail: { botId, ...(sessionId ? { sessionId } : {}), running },
    }));
  }
}

function platformLabelFor(bot: BotItem): string {
  const known = getPlatformCapability(bot.presetId)?.label;
  if (known) return known;
  if (bot.presetId === "hermes") return "Hermes";
  if (bot.kind === "persona") return "Crane 角色";
  // A web Bot is named by its platform host ("chatgpt.com"), never a generic "网页".
  if (bot.transport === "webview") return platformPageUrl(bot.url)?.host || bot.name || "网页";
  return "Crane";
}

const PERMISSION_NAMES: Record<string, string> = { microphone: "麦克风", camera: "摄像头", notifications: "通知" };

function botMessagesUrl(path: string, sessionId?: string, archive = false): string {
  if (archive) return `${path}/messages?local=1`;
  return sessionId ? `${path}/messages?sessionId=${encodeURIComponent(sessionId)}` : `${path}/messages`;
}

function platformPageUrl(value?: string) {
  try {
    const url = new URL(value ?? "");
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {}
  return null;
}

export function BotStage({ bot, hermes, sessionIdOverride, derivedSession, pendingQuotes, onRemoveQuote, onConsumeQuotes, onRestoreQuotes, onClearQuotes, locateEventId, onLocated, onBotUpdated, onOpenLibrary, onOpenConfiguration }: {
  bot: BotItem;
  hermes?: HermesState | null;
  sessionIdOverride?: string;
  derivedSession?: BotSessionItem | null;
  pendingQuotes: CanvasQuoteItem[];
  onRemoveQuote: (id: string) => void;
  onConsumeQuotes?: (ids: string[]) => void;
  onRestoreQuotes?: (quotes: CanvasQuoteItem[]) => void;
  onClearQuotes: () => void;
  locateEventId?: string | number | null;
  onLocated?: () => void;
  onBotUpdated?: () => void;
  onOpenLibrary?: () => void;
  onOpenConfiguration?: () => void;
}) {
  const openOverlayCount = useAppStore((s) => s.openOverlayCount);
  const occlusionSnapshot = useAppStore((s) => s.occlusionSnapshot?.botId === bot.id ? s.occlusionSnapshot.url : null);
  const host = useRef<HTMLDivElement>(null);
  const bridge = window.CraneDesktop?.botView;
  const hasNativeView = typeof bridge?.mount === "function";
  const pageUrl = bot.transport === "webview" ? platformPageUrl(bot.url) : null;
  const webCapable = Boolean(pageUrl);
  const webTransport = bot.transport === "webview";
  const externalLink = bot.hasProxy || bot.webProxyProtected ? null : pageUrl?.href;
  const preference = `crane_bot_view:${bot.id}`;
  const [view, setView] = useState<BotView | null>(() => {
    const saved = readWorkspacePreference<unknown>(preference, null);
    return saved === "webview" || saved === "chat" ? saved : null;
  });
  const defaultView: BotView = webCapable && hasNativeView ? "webview" : "chat";
  const archivePreference = `crane_bot_hermes_archive:${bot.id}`;
  const [showArchive, setShowArchive] = useState(() => readWorkspacePreference(archivePreference, true));
  const hasArchive = bot.presetId === "hermes" && bot.migratedFrom === "botark";
  const archive = !sessionIdOverride && hasArchive && (showArchive || !hermes?.configuration);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [headerPoke, setHeaderPoke] = useState(0);
  const [webState, setWebState] = useState<NativePageState | null>(null);
  const [running, setRunning] = useState(false);
  const [popout, setPopout] = useState<"sessions" | "actions" | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const sessionTrigger = useRef<HTMLButtonElement>(null);
  const actionTrigger = useRef<HTMLButtonElement>(null);
  const [mountRevision, setMountRevision] = useState(0);
  const latestPageRevision = useRef(-1);
  const nativeView = webTransport && !sessionIdOverride && locateEventId == null && (view ?? defaultView) === "webview";
  const showWeb = nativeView && webCapable && hasNativeView;
  const [download, setDownload] = useState<NativeDownloadState | null>(null);
  const pageStatus = webState?.status ?? "loading";
  const canGoBack = pageStatus !== "loading" && Boolean(webState?.canGoBack);
  const canGoForward = pageStatus !== "loading" && Boolean(webState?.canGoForward);
  const sessionId = sessionIdOverride ?? hermes?.configuration?.sessionId;
  const path = `/api/bots/${encodeURIComponent(bot.id)}`;
  const platformLabel = platformLabelFor(bot);
  const network = botNetworkOf(bot);
  const hermesSessions = (hermes?.sessions ?? []).flatMap((s) => {
    const id = s.id ?? s.session_id;
    return typeof id === "string" ? [{ id, title: String(s.title || id) }] : [];
  });
  const closePopout = useCallback(() => setPopout(null), []);
  // An open popout is closed by its trigger even while busy (aria-disabled only blocks opening; R2a N-9).
  const togglePopout = (which: "sessions" | "actions", blocked: boolean) => setPopout((open) => open === which ? null : blocked ? open : which);

  useEffect(() => {
    if (notice?.tone !== "success") return;
    const timer = setTimeout(() => setNotice(null), 1800);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (locateEventId != null) setView("chat");
  }, [locateEventId]);

  const selectView = useCallback((next: BotView) => {
    closePopout();
    if (next === "webview" && locateEventId != null) onLocated?.();
    setView(next);
    writeWorkspacePreference(preference, next);
  }, [closePopout, locateEventId, onLocated, preference]);

  const retryNative = () => {
    setWebState(null);
    setMountRevision((value) => value + 1);
    // The retry button unmounts with the error card; keep focus inside the page region.
    requestAnimationFrame(() => host.current?.focus({ preventScroll: true }));
  };

  useEffect(() => {
    setDownload(null);
    if (!showWeb || !bridge?.watchDownloads) return;
    return bridge.watchDownloads((next) => {
      if (next?.botId !== bot.id) return;
      setDownload(next);
      if (next.state === "interrupted") setNotice({ tone: "error", message: `下载未完成 · ${next.filename}` });
    });
  }, [showWeb, bridge, bot.id]);

  // Page permission prompts (microphone / camera / notifications) for this Bot, answered in the permission bar.
  const [permissionPrompts, setPermissionPrompts] = useState<NativePermissionPrompt[]>([]);
  useEffect(() => {
    setPermissionPrompts([]);
    if (!showWeb || !bridge?.watchPermissions) return;
    let live = true;
    const unwatch = bridge.watchPermissions((prompt) => {
      if (!live || prompt?.botId !== bot.id) return;
      setPermissionPrompts((current) => prompt.resolved ? current.filter((entry) => entry.id !== prompt.id)
        : current.some((entry) => entry.id === prompt.id) ? current : [...current, prompt]);
    });
    void Promise.resolve(bridge.pendingPermissions?.(bot.id)).then((list) => {
      if (live && Array.isArray(list)) setPermissionPrompts((current) => [...current, ...list.filter((p) => p.botId === bot.id && !current.some((c) => c.id === p.id))]);
    }).catch(() => {});
    return () => { live = false; unwatch(); };
  }, [showWeb, bridge, bot.id, mountRevision]);

  const answerPermission = async (prompt: NativePermissionPrompt, decision: "once" | "always" | "deny") => {
    setPermissionPrompts((current) => current.filter((entry) => entry.id !== prompt.id));
    try {
      const result = await bridge?.respondPermission?.(prompt.id, decision);
      if (decision === "always" && result?.decision === "once") setNotice({ tone: "error", message: "未能保存「始终允许」，本次已允许。" });
      if (decision === "always") window.dispatchEvent(new CustomEvent(BOT_PERMISSIONS_CHANGED_EVENT, { detail: { botId: bot.id } }));
    } catch {
      setNotice({ tone: "error", message: "无法回应网页的权限请求" });
    }
  };

  const switchToSystemProxy = async () => {
    try {
      await apiFetch(path, { method: "PATCH", body: JSON.stringify({ networkMode: "system" }) });
      await onBotUpdated?.();
      retryNative();
    } catch (problem) {
      setNotice({ tone: "error", message: problem instanceof Error && problem.message ? `无法切换网络 · ${problem.message}` : "无法切换网络" });
    }
  };

  useEffect(() => {
    if (download?.state !== "completed" && download?.state !== "cancelled") return;
    const timer = setTimeout(() => setDownload((current) => current?.id === download.id ? null : current), 8000);
    return () => clearTimeout(timer);
  }, [download]);

  useEffect(() => {
    setRunning(false);
  }, [bot.id, sessionIdOverride]);

  useEffect(() => {
    const onEdit = (event: Event) => { if ((event as CustomEvent).detail?.botId === bot.id) setAppearanceOpen(true); };
    const onRun = (event: Event) => {
      const d = (event as CustomEvent).detail;
      if (d?.botId === bot.id && (d?.sessionId ?? undefined) === sessionIdOverride) setRunning(Boolean(d.running));
    };
    const onOpenWeb = (event: Event) => {
      if (webCapable && (event as CustomEvent).detail?.botId === bot.id) selectView("webview");
    };
    window.addEventListener(EDIT_BOT_EVENT, onEdit);
    window.addEventListener(BOT_RUNNING_EVENT, onRun);
    window.addEventListener(OPEN_BOT_WEB_EVENT, onOpenWeb);
    return () => {
      window.removeEventListener(EDIT_BOT_EVENT, onEdit);
      window.removeEventListener(BOT_RUNNING_EVENT, onRun);
      window.removeEventListener(OPEN_BOT_WEB_EVENT, onOpenWeb);
    };
  }, [bot.id, selectView, webCapable, sessionIdOverride]);

  useEffect(() => {
    if (!showWeb || !bridge) return;
    const element = host.current;
    if (!element) return;
    let current = true;
    let frame = 0;
    const measure = () => {
      const bounds = element.getBoundingClientRect();
      const x = Math.round(bounds.left), y = Math.round(bounds.top);
      const width = Math.round(bounds.right) - x, height = Math.round(bounds.bottom) - y;
      return width > 0 && height > 0 ? { x, y, width, height } : null;
    };
    const receive = (state: NativePageState) => {
      if (!current || state?.botId !== bot.id) return;
      if (typeof state.revision === "number") {
        if (state.revision < latestPageRevision.current) return;
        latestPageRevision.current = state.revision;
      }
      setWebState(state);
    };
    setWebState(null);
    const unwatch = bridge.watchState?.(receive);
    let lastBounds: NativePageBounds | null = measure();
    void Promise.resolve(bridge.mount({ botId: bot.id, bounds: lastBounds }))
      .then((result) => {
        if (result?.state) receive(result.state);
        else if (result?.ok === false && !result.stale) receive({ botId: bot.id, status: "error", reason: result.reason });
        else if (result?.ok && !bridge.watchState) receive({ botId: bot.id, status: "ready" });
      }).catch((problem) => {
        receive({ botId: bot.id, status: "error", reason: problem instanceof Error && problem.message ? problem.message : undefined });
      });
    const resize = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!current) return;
        const bounds = measure();
        if (!bounds || (lastBounds && bounds.x === lastBounds.x && bounds.y === lastBounds.y && bounds.width === lastBounds.width && bounds.height === lastBounds.height)) return;
        lastBounds = bounds;
        void Promise.resolve(bridge.setBounds?.(bounds, bot.id)).catch(() => {});
      });
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(resize);
    observer?.observe(element);
    if (element.parentElement) observer?.observe(element.parentElement);
    window.addEventListener("resize", resize);
    window.addEventListener("scroll", resize, true);
    element.parentElement?.addEventListener("transitionend", resize);
    return () => {
      current = false;
      unwatch?.();
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", resize);
      window.removeEventListener("scroll", resize, true);
      element.parentElement?.removeEventListener("transitionend", resize);
      void Promise.resolve(bridge.hide?.()).catch(() => {});
    };
  }, [showWeb, bridge, bot.id, bot.url, bot.webSessionKey, mountRevision]);

  const reloadNative = async () => {
    if (pageStatus === "error") {
      retryNative();
      return;
    }
    try {
      const result = await bridge?.reload?.(bot.id);
      if (!result?.ok) retryNative();
    } catch {
      setNotice({ tone: "error", message: "无法刷新网页，请重试。" });
    }
  };

  const moveNativeHistory = async (direction: "back" | "forward") => {
    try {
      const result = await bridge?.history?.(bot.id, direction);
      if (result?.ok) return;
    } catch {}
    setNotice({ tone: "error", message: direction === "back" ? "无法返回上一页" : "无法前进到下一页" });
  };

  async function runHeaderAction(action: () => Promise<void>, error: string, focus: "sessions" | "actions" = "actions") {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    closePopout();
    (focus === "sessions" ? sessionTrigger : actionTrigger).current?.focus();
    setNotice(null);
    try {
      await action();
    } catch (problem) {
      setNotice({ tone: "error", message: problem instanceof Error && problem.message ? `${error} · ${problem.message}` : error });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function exportConversation() {
    if (!navigator.clipboard?.writeText) throw new Error("浏览器未提供剪贴板权限");
    const data = await apiFetch<{ messages?: ChatEvent[] }>(botMessagesUrl(path, sessionId, archive));
    if (!Array.isArray(data?.messages)) throw new Error("服务器没有返回对话列表");
    const markdown = (data?.messages ?? []).filter((m) => m.type === "user" || m.type === "assistant")
      .map((m) => `**${m.type === "user" ? "我" : bot.name}**\n\n${m.text}`).join("\n\n---\n\n");
    await navigator.clipboard.writeText(`# ${bot.name}\n\n${markdown}`);
    setNotice({ tone: "success", message: "已复制为 Markdown" });
  }

  const sessionLabel = hermesSessions.find((s) => s.id === sessionId)?.title ?? (sessionId || "主会话");
  return <main data-native-webview={showWeb} data-bot-view={nativeView ? "native" : "conversation"} className="crane-main crane-bot-center flex min-w-0 flex-1 flex-col overflow-hidden">
    <header role="toolbar" aria-label="Bot 顶栏" className="crane-bc-top">
      <div className="crane-bc-identity">
      <button
        type="button"
        className="crane-round-btn"
        title="点击自定义 Bot 形象"
        aria-label="编辑 Bot 头像"
        data-bot-presence="true"
        onClick={() => {
          setHeaderPoke((n) => n + 1);
          setAppearanceOpen(true);
        }}
      >
        <CraneBotAvatar seed={bot.id} name={bot.name} avatar={bot.avatar} shape={bot.avatarShape} color={bot.avatarColor}
          avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
          size={28} follow="near" thinking={running} poke={headerPoke} greetOnMount />
      </button>
        <h1 className="crane-bc-title truncate" title={bot.name}>{bot.name}</h1>
      </div>
      <div className="crane-bc-right">
        {!archive && hermesSessions.length > 0 && <div className="relative min-w-0" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) closePopout();
        }}>
          <button ref={sessionTrigger} type="button" className="crane-bc-session" aria-label={`切换会话 · ${sessionLabel}`} aria-expanded={popout === "sessions"}
            aria-disabled={busy || running} onClick={() => togglePopout("sessions", busy || running)}>
            <MessagesSquare aria-hidden /><span className="truncate">{sessionLabel}</span><ChevronDown aria-hidden className="opacity-60" />
          </button>
          <Popover open={popout === "sessions"} onClose={closePopout} triggerRef={sessionTrigger} role="group" aria-label="会话" className="crane-bc-menu">
            {hermesSessions.map((s) => <button key={s.id} type="button" aria-pressed={s.id === sessionId} className="crane-bc-menu-item"
              onClick={() => void runHeaderAction(async () => {
                if (s.id === sessionId) return;
                await apiFetch(`${path}/hermes/action`, { method: "POST", body: JSON.stringify({ action: "session", id: s.id }) });
                await onBotUpdated?.();
              }, "切换会话失败", "sessions")}>
              <Check aria-hidden className="crane-bc-menu-check" /><span className="truncate">{s.title}</span>
            </button>)}
          </Popover>
        </div>}
        <div className="relative" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) closePopout();
        }}>
          <button ref={actionTrigger} type="button" className="crane-round-btn crane-bc-secondary-action" title="更多操作" aria-label="更多 Bot 操作"
            aria-expanded={popout === "actions"} aria-disabled={busy} onClick={() => togglePopout("actions", busy)}><Ellipsis /></button>
          <Popover open={popout === "actions"} onClose={closePopout} triggerRef={actionTrigger} role="group" aria-label="Bot 操作" className="crane-bc-menu">
            {!nativeView && <button type="button" className="crane-bc-menu-item" onClick={() => void runHeaderAction(async () => {
              useAppStore.getState().refreshWorkspace();
            }, "刷新对话失败")}><RefreshCw />刷新对话</button>}
            <button type="button" className="crane-bc-menu-item" onClick={() => void runHeaderAction(exportConversation, "复制对话失败")}><Share />复制对话为 Markdown</button>
            <button type="button" className="crane-bc-menu-item" onClick={() => void runHeaderAction(async () => {
              await apiFetch(path, { method: "PATCH", body: JSON.stringify({ pinned: !bot.pinned }) });
              await onBotUpdated?.();
            }, bot.pinned ? "取消置顶失败" : "置顶失败")}>{bot.pinned ? <PinOff /> : <Pin />}{bot.pinned ? "取消置顶" : "置顶"}</button>
            {!nativeView && externalLink && <a href={externalLink} target="_blank" rel="noreferrer" className="crane-bc-menu-item" onClick={closePopout}><ExternalLink />在系统浏览器打开</a>}
          </Popover>
        </div>
      </div>
    </header>
    {notice && <InlineBanner {...notice} dense onDismiss={() => setNotice(null)} className="mx-3 mb-2" />}
    {derivedSession?.derivedFromThreadId && (() => {
      const slash = derivedSession.derivedFromThreadId.indexOf("/");
      const roleId = slash > 0 ? derivedSession.derivedFromThreadId.slice(0, slash) : "";
      const threadSid = slash > 0 ? derivedSession.derivedFromThreadId.slice(slash + 1) : "";
      return (
        <div className="crane-bc-sub" data-testid="bot-derived-origin">
          <span className="crane-bc-isolated">
            <Code2 aria-hidden />
            <span className="truncate">{derivedSession.title}</span>
          </span>
          {roleId && threadSid && (
            <button
              type="button"
              className="crane-bc-origin-link"
              onClick={() => useAppStore.getState().openConversation({ kind: "code", roleId, sessionId: threadSid })}
            >
              来自 Code「{derivedSession.derivedFromThreadTitle || derivedSession.derivedFromThreadId}」
            </button>
          )}
        </div>
      );
    })()}
    {webTransport && !sessionIdOverride && <div className="crane-bc-sub" role="group" aria-label="视图">
        <div className="crane-seg crane-seg-sm" role="radiogroup" aria-label="原生视图与对话视图" onKeyDown={(event) => {
          const next = event.key === "Home" ? "webview" : event.key === "End" ? "chat"
            : ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) ? (nativeView ? "chat" : "webview") : null;
          if (!next) return;
          event.preventDefault();
          selectView(next);
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next === "webview" ? 0 : 1]?.focus();
        }}>
          <button type="button" role="radio" aria-checked={nativeView} tabIndex={nativeView ? 0 : -1} className="crane-seg-item" onClick={() => selectView("webview")}><AppWindow aria-hidden />原生页面</button>
          <button type="button" role="radio" aria-checked={!nativeView} tabIndex={nativeView ? -1 : 0} className="crane-seg-item" onClick={() => selectView("chat")}><MessageSquareText aria-hidden />对话视图</button>
        </div>
        {nativeView ? <>
          {pageUrl && <span className="crane-native-address" title={pageUrl.host}>
            <Globe aria-hidden /><span className="truncate">{pageUrl.host}</span>
          </span>}
          {pageUrl && <span className="crane-native-net" role="img" data-network={network} title={NETWORK_LABELS[network].long}
            aria-label={`网络：${NETWORK_LABELS[network].long}`}><span className="crane-native-net-long" aria-hidden>{NETWORK_LABELS[network].short}</span><span className="crane-native-net-tiny" aria-hidden>{NETWORK_LABELS[network].tiny}</span></span>}
          {showWeb && download && <NativeDownloadChip download={download} onShow={bridge?.showDownload && download.state === "completed"
            ? () => void Promise.resolve(bridge.showDownload?.(bot.id, download.id)).then((r) => {
              if (!r?.ok) setNotice({ tone: "error", message: "文件已移动或删除" });
            }).catch(() => setNotice({ tone: "error", message: "无法打开下载文件夹" }))
            : undefined} onDismiss={() => setDownload(null)} />}
          {showWeb && <div className="crane-native-actions" role="group" aria-label="网页操作">
            {bridge?.history && <>
              <button type="button" className="crane-round-btn" title="返回上一页" aria-label="返回上一页" disabled={!canGoBack} onClick={() => void moveNativeHistory("back")}><ChevronLeft /></button>
              <button type="button" className="crane-round-btn" title="前进到下一页" aria-label="前进到下一页" disabled={!canGoForward} onClick={() => void moveNativeHistory("forward")}><ChevronRight /></button>
            </>}
            <button type="button" className="crane-round-btn" title="刷新网页" aria-label="刷新网页" disabled={pageStatus === "loading"} onClick={() => void reloadNative()}><RefreshCw /></button>
            {externalLink && <a href={externalLink} target="_blank" rel="noreferrer" className="crane-round-btn" title="在系统浏览器打开" aria-label="在系统浏览器打开"><ExternalLink /></a>}
          </div>}
        </> : <span className="crane-bc-isolated"><History aria-hidden /><span className="truncate">本机对话记录 · {platformLabel}</span></span>}
    </div>}
    {hasArchive && !sessionIdOverride && <div className="crane-bc-sub" role="group" aria-label="Hermes 对话来源">
      <div className="crane-seg crane-seg-sm" role="radiogroup" aria-label="对话来源">
        <button type="button" role="radio" aria-checked={archive} disabled={running} className="crane-seg-item" onClick={() => {
          setShowArchive(true);
          writeWorkspacePreference(archivePreference, true);
        }}><History aria-hidden />本机记录</button>
        <button type="button" role="radio" aria-checked={!archive} disabled={running || !hermes?.configuration} className="crane-seg-item" onClick={() => {
          setShowArchive(false);
          writeWorkspacePreference(archivePreference, false);
        }}><Server aria-hidden />Hermes 会话</button>
      </div>
      {!hermes?.configuration && <button type="button" className="crane-bc-session" onClick={() => useAppStore.getState().toggleWorkbench(true)}>打开连接设置</button>}
    </div>}
    {showWeb && permissionPrompts[0] && <NativePermissionBar prompt={permissionPrompts[0]} platformLabel={platformLabel} botName={bot.name}
      more={permissionPrompts.length - 1} onAnswer={(decision) => void answerPermission(permissionPrompts[0], decision)} />}
    {showWeb && <div className="crane-native-progress" data-active={pageStatus === "loading"} aria-hidden />}
    {nativeView ? (showWeb ? <div ref={host} className="crane-native-surface" aria-busy={pageStatus === "loading"}
      tabIndex={-1} role="region" aria-label={`${platformLabel} 原生网页`}>
      {pageStatus !== "ready" && <NativePageFeedback bot={bot} platformLabel={platformLabel} state={pageStatus}
        reason={webState?.reason} action={webState?.action} provider={webState?.provider} network={network}
        onRetry={retryNative} onConversation={() => selectView("chat")}
        onSettings={() => useAppStore.getState().toggleWorkbench(true)}
        onUseSystemProxy={() => void switchToSystemProxy()}
        onOpenExternally={bridge?.openSignInExternally && network !== "proxy" ? async () => {
          const result = await bridge.openSignInExternally!(bot.id);
          if (!result?.ok) setNotice({ tone: "error", message: result?.reason || "无法打开系统浏览器" });
          return Boolean(result?.ok);
        } : undefined}
        onImportSession={bridge?.importSession ? async (value) => {
          const result = await bridge.importSession!(bot.id, value);
          if (result?.ok) {
            setNotice({ tone: "success", message: `已导入 ${result.imported ?? 0} 项会话` });
            retryNative();
          }
          return result ?? { ok: false };
        } : undefined} />}
      {openOverlayCount > 0 && <div className="absolute inset-0 overflow-hidden" aria-hidden="true" data-testid="webview-occlusion-guard">
        {occlusionSnapshot ? <img src={occlusionSnapshot} alt="" data-testid="webview-occlusion-snapshot" className="h-full w-full object-cover" />
          : <div className="h-full w-full bg-[var(--surface-2)]" />}
      </div>}
    </div> : <NativePageFeedback bot={bot} platformLabel={platformLabel} state={webCapable ? "browser" : "empty"} externalLink={externalLink}
      onConversation={() => selectView("chat")} onSettings={() => useAppStore.getState().toggleWorkbench(true)} />)
    : bot.presetId === "hermes" && !sessionIdOverride && !archive && !hermes?.configuration ? (
      <div className="grid flex-1 place-items-center p-5 text-center">
        <div className="space-y-3"><Server aria-hidden className="mx-auto text-[var(--fg-2)]" /><h2 className="text-base font-semibold tracking-[-0.015em]">连接 Hermes</h2>
          <button type="button" className="crane-primary" onClick={() => useAppStore.getState().toggleWorkbench(true)}>打开连接设置</button>
        </div>
      </div>
    ) : <BotChat key={archive ? `archive:${bot.id}` : `chat:${bot.id}:${sessionId ?? "default"}`} bot={bot} sessionId={sessionId} hermes={hermes} archive={archive} pendingQuotes={pendingQuotes}
      onRemoveQuote={onRemoveQuote} onConsumeQuotes={onConsumeQuotes} onRestoreQuotes={onRestoreQuotes} onClearQuotes={onClearQuotes}
      locateEventId={locateEventId} onLocated={onLocated} onBotUpdated={onBotUpdated} onOpenLibrary={onOpenLibrary} onOpenConfiguration={onOpenConfiguration} />}
    <BotAppearanceModal open={appearanceOpen} onClose={() => setAppearanceOpen(false)} seed={bot.id} botName={bot.name}
      currentAvatar={bot.avatar} currentShape={bot.avatarShape} currentColor={bot.avatarColor}
      currentExpression={bot.avatarExpression} currentAccessory={bot.avatarAccessory} currentAccessories={bot.avatarAccessories}
      onSave={async (appearance) => {
        await apiFetch(path, { method: "PATCH", body: JSON.stringify(appearance) });
        onBotUpdated?.();
      }} />
  </main>;
}

function NativePageFeedback({ bot, platformLabel, state, reason, action, provider, network, externalLink, onRetry, onConversation, onSettings, onUseSystemProxy, onOpenExternally, onImportSession }: {
  bot: BotItem;
  platformLabel: string;
  state: "loading" | "error" | "browser" | "empty";
  reason?: string;
  action?: NativePageState["action"];
  provider?: string;
  network?: string;
  externalLink?: string | null;
  onRetry?: () => void;
  onConversation: () => void;
  onSettings?: () => void;
  onUseSystemProxy?: () => void;
  onOpenExternally?: () => Promise<boolean>;
  onImportSession?: (value: string) => Promise<{ ok: boolean; imported?: number; reason?: string }>;
}) {
  const googleOAuth = state === "error" && action === "google-oauth";
  const recovery = googleOAuth || (state === "error" && action === "signin-recovery");
  const [importOpen, setImportOpen] = useState(false);
  const [sessionText, setSessionText] = useState("");
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);
  const importId = useId();
  const title = state === "loading" ? `正在打开 ${platformLabel}` : googleOAuth ? "Google 登录" : recovery ? `${provider || "登录服务"} 拒绝在内嵌窗口登录`
    : state === "error" ? "网页未能打开" : state === "empty" ? "还没有可打开的网页" : "原生网页需在桌面版打开";
  const submitImport = async () => {
    if (!onImportSession || importing) return;
    if (!sessionText.trim()) { setImportError("请粘贴 Cookie 头或导出的 Cookie JSON"); return; }
    setImporting(true);
    setImportError("");
    try {
      const result = await onImportSession(sessionText);
      if (result.ok) setSessionText("");
      else setImportError(result.reason || "导入失败");
    } catch { setImportError("导入失败"); } finally { setImporting(false); }
  };
  return <section className="crane-native-feedback" data-state={state} data-action={action}
    data-testid={state === "browser" || state === "empty" ? "native-view-placeholder" : "native-page-feedback"}>
    <div className="crane-native-feedback-inner">
      <div className="crane-native-feedback-mark" aria-hidden>
        {state === "error" ? <CircleAlert /> : <CraneBotAvatar seed={bot.id} name={bot.name} shape={bot.avatarShape}
          color={bot.avatarColor} avatar={bot.avatar} avatarExpression={bot.avatarExpression}
          avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
          size={48} follow={false} still thinking={state === "loading"} />}
      </div>
      <div role={state === "error" ? "alert" : state === "loading" ? "status" : undefined}>
        <h2>{title}</h2>
        {state === "error" && !recovery && <p>{reason || "网页账号启动失败。请检查平台连接和网络设置。"}</p>}
        {recovery && <p>{googleOAuth ? reason : "可以在平台自己的登录页改用邮箱、密码或验证码登录；也可以在系统浏览器登录一次，再把会话带回这个 Bot。"}</p>}
      </div>
      <div className="crane-native-feedback-actions">
        {recovery && <button type="button" className="crane-pill-primary" onClick={onRetry}><LogIn aria-hidden />回到平台登录页</button>}
        {recovery && !googleOAuth && onOpenExternally && <button type="button" className="crane-pill-ghost" onClick={() => void onOpenExternally().then((ok) => { if (ok) setImportOpen(true); })}>
          <ExternalLink aria-hidden />在系统浏览器登录</button>}
        {state === "error" && !recovery && action === "use-system-proxy" && onUseSystemProxy && <button type="button" className="crane-pill-primary" onClick={onUseSystemProxy}>
          <Route aria-hidden />改为跟随系统代理</button>}
        {state === "error" && !recovery && <button type="button" className={action === "use-system-proxy" ? "crane-pill-ghost" : "crane-pill-primary"} onClick={onRetry}><RotateCcw aria-hidden />重试</button>}
        {(state === "error" || state === "empty") && !recovery && onSettings && <button type="button" className={state === "empty" ? "crane-pill-primary" : "crane-pill-ghost"} onClick={onSettings}><PanelRight aria-hidden />{state === "empty" ? "填写网页地址" : "检查网页与网络设置"}</button>}
        {state === "browser" && externalLink && <a className="crane-pill-primary" href={externalLink} target="_blank" rel="noreferrer" aria-label={`在系统浏览器打开 ${bot.name}`}><ExternalLink aria-hidden />在系统浏览器打开</a>}
        {state !== "loading" && <button type="button" className="crane-pill-ghost" onClick={onConversation}><MessageSquareText aria-hidden />切到对话视图</button>}
      </div>
      {recovery && !googleOAuth && network === "proxy" && <p className="crane-native-recovery-note">此 Bot 使用专用代理，系统浏览器不会经过它，因此不提供系统浏览器登录。</p>}
      {recovery && onImportSession && (importOpen ? <form className="crane-native-import" onSubmit={(event) => { event.preventDefault(); void submitImport(); }}>
        <label htmlFor={importId}>把会话带回这个 Bot</label>
        <p id={`${importId}-hint`}>在系统浏览器登录后，用 Cookie 导出扩展复制这个网站的 Cookie（Cookie 头或 JSON）粘贴到这里。只写入此 Bot 的独立会话，只接受该平台自己的 Cookie，不读取浏览器资料。</p>
        <textarea id={importId} className="crane-field" rows={3} spellCheck={false} autoComplete="off" value={sessionText}
          aria-describedby={`${importId}-hint`} aria-invalid={importError ? "true" : "false"}
          placeholder="session=…; cf_clearance=…  或  [{&quot;name&quot;: …}]" onChange={(event) => { setSessionText(event.target.value); if (importError) setImportError(""); }} />
        {importError && <p className="crane-native-import-error" role="alert">{importError}</p>}
        <button type="submit" className="crane-pill-primary" disabled={importing}><Import aria-hidden />导入并重新打开</button>
      </form> : <button type="button" className="crane-native-import-toggle" onClick={() => setImportOpen(true)}>已在系统浏览器登录？粘贴导入会话</button>)}
    </div>
  </section>;
}

/** Inline permission bar under the view bar (outside the native page rectangle). Never auto-grants. */
function NativePermissionBar({ prompt, platformLabel, botName, more, onAnswer }: {
  prompt: NativePermissionPrompt;
  platformLabel: string;
  botName?: string;
  more: number;
  onAnswer: (decision: "once" | "always" | "deny") => void;
}) {
  const kinds = prompt.permissions ?? [];
  const names = kinds.map((kind) => PERMISSION_NAMES[kind] ?? kind).join("和");
  let host = "";
  try { host = prompt.origin ? new URL(prompt.origin).host : ""; } catch {}
  const Icon = kinds.includes("camera") ? Camera : kinds.includes("microphone") ? Mic : Bell;
  return <div className="crane-native-permission" role="group" aria-label="网页权限请求" aria-live="polite" data-testid="native-permission-bar">
    <Icon aria-hidden className="crane-native-permission-icon" />
    <span className="crane-native-permission-text">
      {/* R17.7 round 9: name who is asking by Bot + platform (not just the host); the host stays as small print. */}
      <strong>{botName && botName !== platformLabel ? `${botName}（${platformLabel}）` : platformLabel}</strong> 想使用{names}
      {host && <span className="crane-native-permission-origin" title={prompt.origin}>{host}</span>}
      {more > 0 && <span className="crane-native-permission-origin">另有 {more} 个请求</span>}
    </span>
    <span className="crane-native-permission-actions">
      <button type="button" className="crane-pill-ghost" onClick={() => onAnswer("deny")}>拒绝</button>
      <button type="button" className="crane-pill-ghost" onClick={() => onAnswer("once")}>允许一次</button>
      <button type="button" className="crane-pill-primary" onClick={() => onAnswer("always")}><CheckCheck aria-hidden />始终允许（此 Bot）</button>
    </span>
  </div>;
}

function NativeDownloadChip({ download, onShow, onDismiss }: {
  download: NativeDownloadState;
  onShow?: () => void;
  onDismiss: () => void;
}) {
  const total = download.totalBytes ?? 0;
  const pct = total > 0 ? Math.min(100, Math.round(((download.receivedBytes ?? 0) / total) * 100)) : null;
  const label = download.state === "progressing" ? `正在下载${pct === null ? "" : ` ${pct}%`}`
    : download.state === "completed" ? "已下载" : download.state === "cancelled" ? "已取消" : "下载中断";
  return <span className="crane-native-download" data-state={download.state} role="status" aria-live="polite"
    style={pct === null ? undefined : { "--dl": `${pct}%` } as React.CSSProperties}>
    <ArrowDownToLine aria-hidden />
    <span className="truncate" title={download.filename}>{label} · {download.filename}</span>
    <span className="crane-native-download-short" aria-hidden>{download.state === "progressing" ? (pct === null ? "…" : `${pct}%`)
      : download.state === "completed" ? "完成" : download.state === "cancelled" ? "取消" : "中断"}</span>
    {onShow && <button type="button" className="crane-native-download-btn crane-native-download-show" onClick={onShow} title="在文件夹中显示" aria-label={`在文件夹中显示 ${download.filename}`}><FolderSearch aria-hidden /></button>}
    {download.state !== "progressing" && <button type="button" className="crane-native-download-btn" onClick={onDismiss} title="关闭" aria-label="关闭下载提示"><X aria-hidden /></button>}
  </span>;
}

const BOT_AGENT_STARTERS = [
  "检查当前工作区环境与可用工具",
  "帮我整理项目目录结构与关键入口",
  "执行一次只读健康检查并汇报结果",
] as const;

const BOT_CHAT_STARTERS = [
  "用三句话介绍你最擅长的协作方式",
  "帮我把这段零散想法整理成清晰清单",
  "给我一个可直接执行的下一步方案",
] as const;

function BotChat({ bot, sessionId, hermes, archive, pendingQuotes, onRemoveQuote, onConsumeQuotes, onRestoreQuotes, onClearQuotes, locateEventId, onLocated, onBotUpdated, onOpenLibrary, onOpenConfiguration }: {
  bot: BotItem; sessionId?: string; hermes?: HermesState | null; archive: boolean; pendingQuotes: CanvasQuoteItem[]; onRemoveQuote: (id: string) => void;
  onConsumeQuotes?: (ids: string[]) => void; onRestoreQuotes?: (quotes: CanvasQuoteItem[]) => void; onClearQuotes: () => void; locateEventId?: string | number | null; onLocated?: () => void; onBotUpdated?: () => void; onOpenLibrary?: () => void;
  onOpenConfiguration?: () => void;
}) {
  const revision = useAppStore((s) => s.workspaceRevision);
  const sseStatus = useAppStore((s) => s.sseStatus);
  const modelOptions = useId();
  const draftKey = sessionId ? `crane_bot_draft:${bot.id}:${sessionId}` : `crane_bot_draft:${bot.id}`;
  const pendingKey = `crane_bot_pending:${bot.id}:${sessionId ?? "default"}`;
  const [text, setText] = useWorkspaceDraft(draftKey);
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [historyState, setHistoryState] = useState<"loading" | "ready" | "error">("loading");
  const [historyError, setHistoryError] = useState("");
  const [pendingDeliveries, setPendingDeliveries] = useState<PendingDelivery[]>(() =>
    readWorkspacePreference<PendingDelivery[]>(pendingKey, []),
  );
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [requiresConfiguration, setRequiresConfiguration] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [storedCard, setStoredCard] = useState<string | null | undefined>();
  const [chosenCard, setChosenCard] = useState<string | null | undefined>();
  const [activity, setActivity] = useState("");
  const [approvals, setApprovals] = useState<NonNullable<HermesState["approvals"]>>([]);
  const [heroPoke, setHeroPoke] = useState(0);
  const [reconcilingIds, setReconcilingIds] = useState<Record<string, boolean>>({});
  const [plusPanel, setPlusPanel] = useState<"menu" | "role-cards" | null>(null);
  const mountedRef = useRef(true);
  const ownRequest = useRef(false);
  const historyVersion = useRef(0);
  const reconcilingRef = useRef(new Set<string>());
  const scroll = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const narrowComposer = useMediaQuery(NARROW_COMPOSER_QUERY);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);
  const closePlusPanel = useCallback(() => setPlusPanel(null), []);
  const { cards: roleCards, setCards: setRoleCards } = useRoleCards(plusPanel !== null);
  const activeRoleCardId = chosenCard !== undefined ? chosenCard : storedCard;
  const activeRoleCard = roleCards.find((c) => c.id === activeRoleCardId);
  const path = `/api/bots/${encodeURIComponent(bot.id)}`;
  const liveCount = events.filter((e) => e.streaming).length;
  const { showToBottom, scrollToBottom } = useDeterministicScroll(
    scroll,
    `${bot.id}:${sessionId ?? "default"}:${events.length}:${liveCount}`,
    { scrollKey: archive ? `bot-archive:${bot.id}` : `bot:${bot.id}:${sessionId ?? "default"}`, targetEventId: locateEventId, onLocated },
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    announceBotRunning(bot.id, running, sessionId);
  }, [bot.id, running, sessionId]);
  useEffect(() => () => announceBotRunning(bot.id, false, sessionId), [bot.id, sessionId]);

  const persistPending = useCallback((updater: (prev: PendingDelivery[]) => PendingDelivery[]) => {
    const current = readWorkspacePreference<PendingDelivery[]>(pendingKey, []);
    const next = updater(current);
    writeWorkspacePreference(pendingKey, next.length ? next : null);
    if (mountedRef.current) setPendingDeliveries(next);
  }, [pendingKey]);

  const messagesUrl = botMessagesUrl(path, sessionId, archive);
  const history = useCallback(async (signal?: AbortSignal) => {
    if (!mountedRef.current || ownRequest.current) return;
    const version = ++historyVersion.current;
    const current = () => mountedRef.current && !signal?.aborted && version === historyVersion.current;
    try {
      const timeout = AbortSignal.timeout(15_000);
      const result = await apiFetch<{ messages?: ChatEvent[]; roleCardId?: string | null; running?: boolean }>(messagesUrl, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!current()) return;
      if (!Array.isArray(result?.messages)) throw new Error("服务器没有返回对话列表");
      setEvents(result.messages);
      setStoredCard(result?.roleCardId);
      setRunning(!archive && Boolean(result?.running));
      setHistoryError("");
      setHistoryState("ready");
    } catch (problem) {
      if (current()) {
        setHistoryError(problem instanceof Error ? problem.message : "请稍后重试");
        setHistoryState("error");
      }
    }
  }, [archive, messagesUrl]);

  const reconcileRecord = useCallback(async (record: PendingDelivery) => {
    if (ownRequest.current || reconcilingRef.current.has(record.requestId)) return;
    reconcilingRef.current.add(record.requestId);
    if (mountedRef.current) setReconcilingIds((m) => ({ ...m, [record.requestId]: true }));
    try {
      const res = await apiFetch<{ record?: { status: string; text?: string; error?: string }; running?: boolean }>(
        `${path}/deliveries/${encodeURIComponent(record.requestId)}/reconcile`,
        { method: "POST", body: "{}" },
      ).catch(() => null);
      if (res?.record?.status === "done") {
        persistPending((list) => list.filter((p) => p.requestId !== record.requestId));
        if (mountedRef.current) void history();
      } else if (res?.record?.status === "uncertain") {
        persistPending((list) => list.map((p) => (p.requestId === record.requestId ? { ...p, status: "uncertain" } : p)));
      } else if (res?.record?.status === "failed_not_accepted") {
        persistPending((list) =>
          list.map((p) => (p.requestId === record.requestId ? { ...p, status: "failed_not_accepted", error: res.record?.error } : p)),
        );
      } else if (!res?.running && (record.status === "sending" || record.status === "accepted")) {
        // Only the request-specific delivery endpoint can confirm receipt. Identical prompt text can recur.
        persistPending((list) => list.map((p) => (p.requestId === record.requestId ? { ...p, status: "uncertain" } : p)));
      }
    } finally {
      reconcilingRef.current.delete(record.requestId);
      if (mountedRef.current) setReconcilingIds((m) => ({ ...m, [record.requestId]: false }));
    }
  }, [path, persistPending, history]);

  useEffect(() => {
    const controller = new AbortController();
    void history(controller.signal);
    return () => controller.abort();
  }, [history, sessionId, revision]);

  useEffect(() => {
    if (archive) return;
    const saved = readWorkspacePreference<PendingDelivery[]>(pendingKey, []);
    for (const item of saved) {
      if (item.status === "sending" || item.status === "accepted" || item.status === "uncertain") {
        void reconcileRecord(item);
      }
    }
  }, [archive, pendingKey, sseStatus, revision, reconcileRecord]);

  useEffect(() => {
    if (archive) return;
    let current = true;
    void apiFetch<{ models: string[] }>(`${path}/models`).then((result) => { if (current) setModels(Array.isArray(result?.models) ? result.models : []); }).catch(() => {});
    return () => { current = false; };
  }, [archive, path, Boolean(hermes?.configuration)]);

  useEffect(() => {
    if (!running || ownRequest.current) return;
    const timer = setInterval(() => void history(), 2000);
    return () => clearInterval(timer);
  }, [running, history]);

  async function send(retryItem?: PendingDelivery) {
    if (archive || running || ownRequest.current) return;
    if (!retryItem && !text.trim() && !pendingQuotes.length) return;

    const snapshotText = retryItem ? retryItem.rawText : text;
    const snapshotQuotes = retryItem ? retryItem.quotes : [...pendingQuotes];
    const snapshotModel = retryItem ? retryItem.model : (model.trim() || undefined);
    const snapshotCard = retryItem ? retryItem.roleCardId : chosenCard;
    const requestId = retryItem ? retryItem.requestId : newId();
    const prompt = retryItem
      ? retryItem.prompt
      : [...snapshotQuotes.map((quote) => `[引用 ${quote.sourceLabel}]\n${quote.text}`), snapshotText.trim()].filter(Boolean).join("\n\n");
    const turnId = `bot:${bot.id}:${requestId}`;
    const deliveryRecord: PendingDelivery = {
      requestId,
      prompt,
      rawText: snapshotText,
      quotes: snapshotQuotes,
      model: snapshotModel,
      roleCardId: snapshotCard,
      status: "sending",
      createdAt: retryItem?.createdAt ?? Date.now(),
    };

    let completed = false;
    let accepted = false;
    let deliveryStatusFromError: "uncertain" | "failed_not_accepted" | null = null;
    let streamErrorText = "";
    let configurationError = false;
    let finalText = "";
    let stopped = false; let truncated = false;
    ownRequest.current = true;
    historyVersion.current += 1;
    persistPending((list) => [...list.filter((p) => p.requestId !== requestId), deliveryRecord]);
    if (mountedRef.current) {
      setRunning(true);
      setError("");
      setRequiresConfiguration(false);
      setActivity("");
      setApprovals([]);
    }
    streamStore.seed(turnId, "", "", false);
    if (mountedRef.current) {
      setEvents((previous) => {
        const cleaned = previous.filter((e) => e.id !== requestId && e.id !== `${requestId}:reply`);
        return [
          ...cleaned,
          { id: requestId, type: "user", text: prompt },
          { id: `${requestId}:reply`, type: "assistant", text: "", liveTurnId: turnId, streaming: true },
        ];
      });
    }

    if (!retryItem) {
      setText("");
      const sentIds = snapshotQuotes.map((q) => q.id);
      if (onConsumeQuotes) onConsumeQuotes(sentIds);
      else onClearQuotes();
      if (mountedRef.current && snapshotCard !== undefined) {
        setStoredCard(snapshotCard);
        setChosenCard(undefined);
      }
    }

    try {
      await streamPostSSE(`${path}/chat`, { text: prompt, requestId, model: snapshotModel, roleCardId: snapshotCard, ...(sessionId ? { sessionId } : {}) }, (frame) => {
        const event = frame.data;
        if (event?.type === "accepted") {
          accepted = true;
          persistPending((list) => list.map((p) => (p.requestId === requestId ? { ...p, status: "accepted" } : p)));
          if (mountedRef.current) setActivity("已投递");
        }
        if (event?.type === "delta" || event?.type === "thought") {
          accepted = true;
          streamStore.pushDelta(turnId, event.type === "delta" ? "text" : "reasoning", String(event.text ?? ""));
        }
        if (event?.type === "tool" && mountedRef.current) setActivity(`${event.name ?? "工具"} · ${event.status ?? ""}`);
        if (event?.type === "approval" && event.approval?.id && mountedRef.current) {
          setApprovals((items) => [...items.filter((item) => item.id !== event.approval.id), event.approval]);
        }
        if (event?.type === "error") {
          if (event.deliveryStatus === "failed_not_accepted") deliveryStatusFromError = "failed_not_accepted";
          else if (event.deliveryStatus === "uncertain") deliveryStatusFromError = "uncertain";
          streamErrorText = String(event.text ?? "发送失败");
          configurationError = event.code === "bot_configuration_required";
          if (mountedRef.current) {
            setError(streamErrorText);
            setRequiresConfiguration(configurationError);
          }
        }
        if (event?.type === "done") {
          completed = true;
          stopped = event.status === "cancelled"; truncated = event.status === "limit";
          finalText = String(event.text ?? "");
          streamStore.finishTurn(turnId, finalText);
        }
      });

      if (completed) {
        persistPending((list) => list.filter((p) => p.requestId !== requestId));
        if (mountedRef.current) {
          setEvents((previous) =>
            previous.map((e) =>
              e.id === `${requestId}:reply` ? { ...e, text: finalText, streaming: false, stableTurnId: turnId, ...(stopped ? { status: "cancelled" as const } : truncated ? { status: "limit" as const } : {}) } : e,
            ),
          );
        }
      } else {
        const nextStatus = deliveryStatusFromError === "failed_not_accepted" ? "failed_not_accepted" : "uncertain";
        persistPending((list) =>
          list.map((p) =>
            p.requestId === requestId
              ? { ...p, status: nextStatus, ...(nextStatus === "failed_not_accepted"
                ? { error: streamErrorText || "未送达", ...(configurationError ? { requiresConfiguration: true } : {}) } : {}) }
              : p,
          ),
        );
        if (mountedRef.current) {
          setEvents((previous) => previous.filter((e) => e.id !== requestId && e.id !== `${requestId}:reply`));
          setError((previous) =>
            previous || (nextStatus === "failed_not_accepted" ? "消息未发出，可重试或放回输入框" : "送达状态待确认，请核对后决定是否重新检查"),
          );
        }
      }
    } catch (problem: any) {
      const serverDelivery = problem?.payload?.delivery;
      const errStatus = Number(problem?.status ?? 0);
      const isRejectedPreSend = !accepted && (
        serverDelivery === "failed_not_accepted"
        || [400, 401, 403, 404, 422, 429, 503].includes(errStatus)
      );
      const msg = problem instanceof Error ? problem.message : "连接中断";
      if (isRejectedPreSend) {
        persistPending((list) =>
          list.map((p) => (p.requestId === requestId ? { ...p, status: "failed_not_accepted", error: msg } : p)),
        );
      } else {
        persistPending((list) =>
          list.map((p) => (p.requestId === requestId ? { ...p, status: "uncertain", error: msg } : p)),
        );
      }
      if (mountedRef.current) {
        setEvents((previous) => previous.filter((e) => e.id !== requestId && e.id !== `${requestId}:reply`));
        setError(msg);
      }
    } finally {
      streamStore.finishTurn(turnId);
      ownRequest.current = false;
      if (mountedRef.current) {
        setRunning(false);
        setActivity("");
        setApprovals([]);
        if (completed || historyState === "loading") void history();
      }
      onBotUpdated?.();
    }
  }

  const activeApprovals = [...new Map([...(hermes?.approvals ?? []), ...approvals].map((approval) => [approval.id, approval])).values()];
  const visiblePending = archive ? [] : pendingDeliveries.filter((p) => !events.some((e) => e.id === p.requestId));
  const errorInHistory = requiresConfiguration && visiblePending.some((item) => item.requiresConfiguration);
  const showWelcome = !archive && historyState === "ready" && !events.length && !visiblePending.length;
  return <>
    <div ref={scroll} tabIndex={-1} className="crane-thread-scroll crane-stream-log crane-bot-chat-log min-h-0 flex-1 outline-none" data-welcome={showWelcome || undefined}>
      <div className="crane-bot-chat-content mx-auto min-w-0 space-y-5">
        {historyState === "loading" && !events.length && !visiblePending.length && <p className="px-1 text-xs text-[var(--fg-2)]" role="status">正在读取对话记录…</p>}
        {historyState === "error" && <InlineBanner tone="error" dense>
          <span>对话记录加载失败。</span>{historyError && <span className="ml-1">{historyError}</span>}<button type="button" className="ml-2 underline" onClick={() => {
            setHistoryState("loading");
            useAppStore.getState().refreshWorkspace();
          }}>重新加载</button>
        </InlineBanner>}
        {archive && historyState === "ready" && !events.length && <p className="px-1 text-sm text-[var(--fg-2)]">暂无导入记录。可在 Bot 详情中从 BotArk 同步。</p>}
        {showWelcome && (
          <div className="crane-bot-chat-welcome">
            <button
              type="button"
              onClick={() => setHeroPoke((n) => n + 1)}
              title="点击戳一戳互动"
              aria-label={`与 ${bot.name} 形象互动`}
              className="crane-bot-hero-btn"
            >
              {/* RB2b U2: the avatar alone, no box behind it. */}
              <span className="crane-bot-hero-inner flex h-full w-full items-center justify-center">
                <CraneBotAvatar seed={bot.id} name={bot.name} avatar={bot.avatar} shape={bot.avatarShape} color={bot.avatarColor}
                  avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
                  size={112} follow="near" thinking={running} poke={heroPoke} greetOnMount />
              </span>
            </button>
            <h2 className="crane-empty-title">和 {bot.name} 开始对话</h2>
            <div className="crane-starter-chips">
              {(bot.runtimeBinding?.mode === "agent" ? BOT_AGENT_STARTERS : BOT_CHAT_STARTERS).map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="crane-starter-chip"
                  onClick={() => {
                    setText(prompt);
                    const el = inputRef.current;
                    if (el) {
                      el.focus();
                      try { el.setSelectionRange(prompt.length, prompt.length); } catch {}
                    }
                  }}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}
        {events.map((event, idx) => {
          const perfCls = idx < events.length - 8 ? "crane-msg-row-offscreen" : "";
          const eventIdAttr = String(event.id);
          if (event.type === "user") {
            return (
              <div key={event.id} data-event-id={eventIdAttr} className={`flex justify-end ${perfCls}`}>
                <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-[var(--radius-bubble)] border border-[var(--line)] bg-[var(--surface-2)] px-4 py-2.5 text-[1rem] leading-relaxed text-[var(--fg)]">{event.text}</p>
              </div>
            );
          }
          const turnKey = event.liveTurnId || event.stableTurnId || `bot:${bot.id}:${event.id}`;
          return (
            <div key={turnKey} data-event-id={eventIdAttr} className={`crane-bot-turn ${perfCls}`} data-streaming={event.streaming ? "true" : undefined}>
              <CraneBotAvatar seed={bot.id} name={bot.name} shape={bot.avatarShape} color={bot.avatarColor} avatar={bot.avatar} size={28}
                avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
                thinking={Boolean(event.streaming) && !event.text} streaming={Boolean(event.streaming) && Boolean(event.text)} follow="near" still={idx < events.length - 3} ring="var(--bc-bg)" className="crane-bot-turn-face" />
              <div className="crane-bot-turn-bubble min-w-0">
                <StreamingMessage turnId={turnKey} staticText={event.text} streaming={Boolean(event.streaming)} />
                {event.streaming && <p className="mt-1 text-xs text-[var(--fg-2)]" role="status">{activity || "正在回复"}</p>}
                {event.status === "cancelled" && !event.streaming && <p className="mt-1 text-xs text-[var(--fg-2)]">{event.text ? "已停止" : "已停止 · 未产生回复"}</p>}
                {event.status === "limit" && !event.streaming && <p className="mt-1 text-xs text-[var(--fg-2)]" role="status">回复达到模型输出上限，未写完；可以发「继续」接着写</p>}
                {event.type === "assistant" && !event.streaming && event.text && (
                  <div className="crane-msg-toolbar">
                    <CopyReplyButton text={event.text} />
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {visiblePending.map((item) => (
          <div key={`pending-${item.requestId}`} className="flex flex-col items-end gap-1">
            <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-[var(--radius-bubble)] border border-[var(--warn)]/45 bg-[var(--surface-2)] px-4 py-2.5 text-[1rem] leading-relaxed text-[var(--fg)]">
              {item.prompt}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-2)]">
              <span className={item.status === "failed_not_accepted" ? "text-[var(--err)]" : "text-[var(--warn)]"}>
                {item.status === "failed_not_accepted"
                  ? `发送失败${item.error ? ` · ${item.error}` : ""}`
                  : item.status === "sending"
                    ? "正在核对发送状态…"
                    : "送达状态待确认"}
              </span>
              {item.status !== "failed_not_accepted" && (
                <button
                  type="button"
                  disabled={Boolean(reconcilingIds[item.requestId])}
                  className="font-medium text-[var(--accent)] hover:underline disabled:opacity-50"
                  onClick={() => void reconcileRecord(item)}
                >
                  {reconcilingIds[item.requestId] ? "核对中…" : "重新核对"}
                </button>
              )}
              {item.status === "failed_not_accepted" && (
                <>
                  {item.requiresConfiguration && onOpenConfiguration && <button type="button"
                    className="font-medium text-[var(--accent)] hover:underline" onClick={onOpenConfiguration}>去配置</button>}
                  <button type="button" className="font-medium text-[var(--accent)] hover:underline" onClick={() => void send(item)}>
                    重试发送
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(text.trim())}
                    title={text.trim() ? "先处理输入框里的草稿" : undefined}
                    className="hover:text-[var(--fg)] disabled:opacity-45"
                    onClick={() => {
                      if (text.trim()) return;
                      setText(item.quotes.length && !onRestoreQuotes ? item.prompt : item.rawText);
                      onRestoreQuotes?.(item.quotes);
                      persistPending((list) => list.filter((p) => p.requestId !== item.requestId));
                    }}
                  >
                    放回输入框
                  </button>
                </>
              )}
              <button
                type="button"
                className="hover:text-[var(--err)]"
                onClick={() => persistPending((list) => list.filter((p) => p.requestId !== item.requestId))}
              >
                移除
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
    <div className="crane-jump-rail" data-open={showToBottom ? "true" : "false"} data-jump-rail="true">
      {showToBottom && <button type="button" className="crane-fab" aria-label="回到最新" onClick={scrollToBottom}>回到最新</button>}
    </div>
    {archive ? <p className="mx-4 mb-4 text-center text-xs text-[var(--fg-2)]">已导入的本机记录 · 在 Hermes 会话中发送消息</p>
      : <div className="crane-composer-dock crane-bot-chat-dock relative mx-auto w-full min-w-0">
      <ComposerApprovalDeck scopeFilter={{ botId: bot.id }} />
      {activeApprovals.map((approval) => <div key={approval.id} className="mb-2 space-y-2 rounded-[var(--radius-lg)] border border-[var(--warn)]/35 bg-[var(--panel)] p-3 text-xs shadow-sm">
        <p className="flex items-center gap-1.5 font-semibold text-[var(--fg)]"><ShieldAlert className="text-[var(--warn)]" />Hermes 请求审批</p>
        <pre className="max-h-20 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--line)] bg-[var(--panel-muted)] p-2 font-mono text-[11px]">{approval.command || approval.description}</pre>
        <div className="flex gap-2">{[true, false].map((allow) => <button type="button" key={String(allow)} className={allow ? "crane-primary crane-btn-sm" : "crane-secondary crane-btn-sm"} onClick={() => void apiFetch(`${path}/hermes/action`, {
          method: "POST", body: JSON.stringify({ action: "approve", id: approval.id, allow, ...(sessionId ? { sessionId } : {}) }),
        }).then(() => { setApprovals((items) => items.filter((item) => item.id !== approval.id)); onBotUpdated?.(); }).catch((problem: Error) => setError(problem.message))}>{allow ? "允许一次" : "拒绝"}</button>)}</div>
      </div>)}
      <div className="crane-composer-card crane-bot-capsule-composer">
        {(pendingQuotes.length > 0 || activeRoleCardId) && <div className="crane-bot-quotes">
          {activeRoleCardId && (
            <button type="button" className="crane-bot-quote-chip" title="移除附加角色卡" onClick={() => setChosenCard(null)}>
              <BookUser />
              <span className="truncate">角色卡：{activeRoleCard?.name ?? "已移除"}</span>
              <X />
            </button>
          )}
          {pendingQuotes.map((quote) => <button type="button" key={quote.id} className="crane-bot-quote-chip"
            onClick={() => onRemoveQuote(quote.id)}><span className="truncate">{quote.sourceLabel}</span><X /></button>)}
        </div>}
        <div className="crane-bot-composer-row">
          <div className="relative">
            <button ref={plusTriggerRef} type="button" className="crane-round-btn crane-round-btn-ghost relative" title="添加资料与角色卡" aria-label="添加资料" aria-expanded={Boolean(plusPanel)}
              onClick={() => setPlusPanel((prev) => (prev ? null : "menu"))}>
              <Plus />
              {activeRoleCardId && <span aria-hidden className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />}
            </button>
            <Popover open={Boolean(plusPanel)} onClose={closePlusPanel} triggerRef={plusTriggerRef} className="crane-composer-popover max-h-[min(420px,65vh)] w-[min(300px,calc(100vw-32px))] overflow-y-auto" aria-label="Bot 添加选项">
              {plusPanel === "menu" ? <div className="space-y-1">
                <button type="button" className="flex w-full items-center gap-2 rounded-md p-2 text-xs hover:bg-[var(--surface-2)]"
                  onClick={() => {
                    setPlusPanel(null);
                    if (onOpenLibrary) onOpenLibrary();
                    else useAppStore.getState().toggleWorkbench(true);
                  }}>
                  <FolderOpen />
                  <span className="flex-1 text-left">添加资料库引用</span>
                </button>
                <button type="button" aria-label="角色卡" className="flex w-full items-center gap-2 rounded-md p-2 text-xs hover:bg-[var(--surface-2)]"
                  onClick={() => setPlusPanel("role-cards")}>
                  <BookUser />
                  <span className="flex-1 text-left">角色卡</span>
                  <span className="max-w-24 truncate rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
                    {activeRoleCard?.name ?? (activeRoleCardId ? "已移除" : "未附加")}
                  </span>
                  <ChevronRight className="text-[var(--fg-3)]" />
                </button>
              </div> : (
                <RoleCardMenuBody
                  cards={roleCards}
                  setCards={setRoleCards}
                  value={activeRoleCardId}
                  onChange={setChosenCard}
                  onBack={() => setPlusPanel("menu")}
                  onDone={() => { setPlusPanel(null); inputRef.current?.focus(); }}
                  onClose={() => setPlusPanel(null)}
                />
              )}
            </Popover>
          </div>
          <textarea ref={inputRef} aria-label="Bot 消息" value={text} onChange={(event) => setText(event.target.value)} rows={1} placeholder={narrowComposer ? "发消息…" : `发消息给 ${shortLabel(bot.name)}…`}
            className="crane-bot-composer-input"
            onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
          {models.length > 0 && <label className="crane-composer-model text-xs text-[var(--fg-2)]">
            <input className="crane-field h-8" aria-label="Bot 模型" list={modelOptions} value={model} placeholder={hermes?.configuration?.model ?? "默认模型"}
              onChange={(event) => setModel(event.target.value)} />
            <datalist id={modelOptions}>{models.map((item) => <option key={item} value={item} />)}</datalist>
          </label>}
          <VoiceCaretButton
            compact
            onCommitTranscript={(segment) => {
              setText((prev) => appendVoiceSegment(prev, segment));
              inputRef.current?.focus();
            }}
          />
          {running ? <button type="button" className="crane-send-btn" data-variant="stop" title="停止 Bot" aria-label="停止 Bot"
            onClick={() => void apiFetch(`${path}/cancel`, { method: "POST", body: JSON.stringify(sessionId ? { sessionId } : {}) }).catch((problem: Error) => setError(problem.message))}><Square /></button>
            : <button type="button" aria-label="发送 Bot 消息" disabled={!text.trim() && !pendingQuotes.length}
              className="crane-send-btn" onClick={() => void send()}><ArrowUp /></button>}
        </div>
      </div>
      {!errorInHistory && <InlineBanner tone="error" message={error} onDismiss={() => { setError(""); setRequiresConfiguration(false); }} dense className="mt-1.5">
        {error && requiresConfiguration && onOpenConfiguration && <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" className="crane-secondary crane-btn-sm" onClick={onOpenConfiguration}>去配置</button>
        </div>}
      </InlineBanner>}
    </div>}
  </>;
}
