import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import type { BotPoolData } from "./lib/bot-pool.ts";
import type { DesktopBotView } from "./lib/bot-native-view.ts";
import { apiFetch, bootstrapLocalSession, connectEventBus, extractPairCodeFromLocation, getStoredToken, redeemPairCode } from "./lib/api.ts";
import { useAppStore, type PendingApprovalItem, type ProviderInstanceSummary, type UnifiedQuotaData } from "./store/app-store.ts";
import { PairingGate } from "./components/PairingGate.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { UnifiedShell } from "./components/UnifiedShell.tsx";
import { ToastStack } from "./components/InlineFeedback.tsx";
import { applySavedLanguage, applyThemeToDocument, applyTypographyToDocument, getExplicitSavedTheme, resolveFontWithOverride, restoreSavedVsCodeThemeVars, watchSystemTheme, type ResolvedTheme } from "./lib/appearance.ts";
import { normalizeSearchHit } from "./lib/navigation.ts";
import { selectedKindOf } from "./lib/nav-slots.ts";
import { paneShortcutFor } from "./lib/pane-shortcuts.ts";
import { isShortcutSheetKey } from "./lib/shortcut-catalog.ts";
import { publishRoomActivity } from "./modes/bot/room-activity.ts";
import { FirstRunGuide } from "./features/onboarding/FirstRunGuide.tsx";

const AgentModeWorkspace = lazy(() =>
  import("./modes/agent/AgentModeWorkspace.tsx").then((m) => ({ default: m.AgentModeWorkspace })),
);
const BotModeWorkspace = lazy(() =>
  import("./modes/bot/BotModeWorkspace.tsx").then((m) => ({ default: m.BotModeWorkspace })),
);
const BotPoolModal = lazy(() =>
  import("./components/BotPoolModal.tsx").then((m) => ({ default: m.BotPoolModal })),
);
const QuotaConsoleModal = lazy(() =>
  import("./components/QuotaConsoleModal.tsx").then((m) => ({ default: m.QuotaConsoleModal })),
);
const PluginStoreModal = lazy(() =>
  import("./components/PluginStoreModal.tsx").then((m) => ({ default: m.PluginStoreModal })),
);
const EvaluationRunnerModal = lazy(() =>
  import("./components/FlowDownKit.tsx").then((m) => ({ default: m.EvaluationRunnerModal })),
);
const CommandPaletteModal = lazy(() =>
  import("./components/FlowDownKit.tsx").then((m) => ({ default: m.CommandPaletteModal })),
);
const SettingsModal = lazy(() =>
  import("./components/FlowDownKit.tsx").then((m) => ({ default: m.SettingsModal })),
);

type SettingsData = { values?: { theme?: string; language?: string; font?: string; fontSize?: unknown } };
type ModalKey = Parameters<ReturnType<typeof useAppStore.getState>["setModal"]>[0];

function DeferredModal({ modal, children }: { modal: ModalKey; children: React.ReactNode }) {
  const open = useAppStore((state) => state[modal]);
  const [visited, setVisited] = useState(open);
  useEffect(() => {
    if (open) setVisited(true);
  }, [open]);
  // Keep the mounted dialog after its first open so it can finish its exit transition.
  if (!open && !visited) return null;
  return <Suspense fallback={null}>{children}</Suspense>;
}

declare global {
  interface Window {
    CraneDesktop?: {
      isDesktopApp?: boolean;
      platform?: string;
      /** "tauri" for the desktop shell (the retired Electron shell left it unset). */
      shell?: string;
      /** False when the shell keeps the system title bar (Tauri on Windows / Linux): no room is reserved for overlay buttons. */
      titleBarOverlay?: boolean;
      getPhoneAccess?: () => Promise<any>;
      setPhoneAccess?: (prefs: any) => Promise<any>;
      setTheme?: (payload: any) => Promise<any>;
      getWindowEnv?: () => Promise<any>;
      zoom?: (action: string) => Promise<any>;
      quitApp?: () => Promise<any>;
      setOverlayCount?: (count: number) => Promise<{ occluded?: boolean; botId?: string | null; snapshotDataUrl?: string | null }> | void;
      botView?: DesktopBotView;
      /** The desktop shell derives partition / URL / network from Core by account id; the other fields are ignored. */
      botAccountLogin?: (payload: { accountId: string; url?: string; partition?: string; proxyConfigured?: boolean; title?: string }) => Promise<{ ok: boolean; signedIn?: boolean; windowClosed?: boolean; blocked?: boolean; reason?: string; signInRejected?: boolean; provider?: string }>;
      botAccountImportSession?: (accountId: string, value: string) => Promise<{ ok: boolean; imported?: number; skipped?: number; reason?: string }>;
      pty?: any;
    };
  }
}

export function App() {
  const paired = useAppStore((s) => s.paired);
  const setPaired = useAppStore((s) => s.setPaired);
  // RB2: there is no mode switch. `mode` is derived from the selected object (openConversation sets it)
  // and only says which stage draws the main area and right panel.
  const mode = useAppStore((s) => s.mode);
  const botTarget = useAppStore((s) => s.current.bot?.target);
  const setModal = useAppStore((s) => s.setModal);
  const toggleWorkbench = useAppStore((s) => s.toggleWorkbench);
  const setTheme = useAppStore((s) => s.setTheme);
  const setLanguage = useAppStore((s) => s.setLanguage);
  const setApprovals = useAppStore((s) => s.setApprovals);
  const setInstances = useAppStore((s) => s.setInstances);
  const setQuotas = useAppStore((s) => s.setQuotas);
  const openOverlayCount = useAppStore((s) => s.openOverlayCount);
  const theme = useAppStore((s) => s.theme);

  const [checkingAuth, setCheckingAuth] = useState(true);
  const verifiedSettings = useRef<SettingsData | null>(null);
  const sseStatus = useAppStore((s) => s.sseStatus);
  const setSseStatus = useAppStore((s) => s.setSseStatus);

  useEffect(() => {
    restoreSavedVsCodeThemeVars();
  }, []);

  const applySettings = useCallback((payload: SettingsData) => {
    const values = payload?.values;
    if (!values) return;
    if (values.theme === "light" || values.theme === "dark") setTheme(values.theme, { persist: false });
    else if (values.theme === "system" && !getExplicitSavedTheme()) setTheme("system", { persist: false });
    applySavedLanguage(values.language, setLanguage);
    applyTypographyToDocument({ font: resolveFontWithOverride(values.font), fontSize: values.fontSize });
  }, [setTheme, setLanguage]);

  // Verify existing token or auto-establish local loopback session cleanly on boot (zero manual startup code)
  useEffect(() => {
    let active = true;
    (async () => {
      const pairCode = extractPairCodeFromLocation();
      if (pairCode) {
        try {
          await redeemPairCode(pairCode, "Crane Desktop");
          if (active) {
            setPaired(true);
            setCheckingAuth(false);
          }
          return;
        } catch {}
      }

      if (getStoredToken()) {
        try {
          const settings = await apiFetch<SettingsData>("/api/settings");
          if (active) {
            verifiedSettings.current = settings;
            setPaired(true);
            setCheckingAuth(false);
          }
          return;
        } catch {}
      }

      const localTok = await bootstrapLocalSession();
      if (localTok) {
        if (active) {
          setPaired(true);
          setCheckingAuth(false);
        }
        return;
      }

      if (active) {
        setPaired(false);
        setCheckingAuth(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [setPaired]);

  // Sync Desktop overlay occlusion counter (capturePage snapshot guard) & theme
  const setOcclusionSnapshot = useAppStore((s) => s.setOcclusionSnapshot);
  useEffect(() => {
    let current = true;
    const res = window.CraneDesktop?.setOverlayCount?.(openOverlayCount);
    if (res && typeof res.then === "function") {
      void res.then((info) => {
        if (!current) return;
        setOcclusionSnapshot(info?.occluded && info?.botId && info?.snapshotDataUrl
          ? { botId: info.botId, url: info.snapshotDataUrl } : null);
      }).catch(() => {});
    } else if (openOverlayCount === 0) {
      setOcclusionSnapshot(null);
    }
    return () => { current = false; };
  }, [openOverlayCount, setOcclusionSnapshot]);

  useEffect(() => {
    // Desktop shell reports whether materials can blur cheaply; otherwise every glass layer falls back to solid.
    void window.CraneDesktop?.getWindowEnv?.().then((env) => {
      if (env && env.glass === false) document.documentElement.dataset.glass = "off";
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const syncDesktopTheme = (resolved: ResolvedTheme) => {
      // Read the resolved theme tokens instead of duplicating hex values (one source of truth: tokens.css).
      const css = getComputedStyle(document.documentElement);
      const token = (name: string) => css.getPropertyValue(`${name}-${resolved}`).trim();
      const bg = token("--surface") || undefined;
      const fg = token("--fg") || undefined;
      window.CraneDesktop?.setTheme?.({ theme: resolved, preference: theme, bg, fg });
    };
    syncDesktopTheme(applyThemeToDocument(theme, { persist: false }));
    if (theme !== "system") return;
    // R1-27: one OS subscription (lib/appearance.ts); the store holds the resolved theme every reader uses.
    return watchSystemTheme(() => {
      useAppStore.getState().syncSystemTheme();
      syncDesktopTheme(useAppStore.getState().resolvedTheme);
    });
  }, [theme]);

  // SSE event bus + initial hydration once paired
  useEffect(() => {
    if (!paired) return;
    const requests = new Map<string, AbortController>();
    const read = <T,>(path: string, apply: (data: T) => void) => {
      requests.get(path)?.abort();
      const request = new AbortController();
      requests.set(path, request);
      void apiFetch<T>(path, { signal: request.signal }).then((data) => {
        if (!request.signal.aborted) apply(data);
      }).catch(() => {}).finally(() => {
        if (requests.get(path) === request) requests.delete(path);
      });
    };
    const readApprovals = () => read<PendingApprovalItem[]>("/api/approvals", (list) => {
      if (Array.isArray(list)) setApprovals(list);
    });
    const readInstances = () => read<{ instances: ProviderInstanceSummary[] }>("/api/provider-instances", (data) => {
      if (Array.isArray(data?.instances)) setInstances(data.instances);
    });
    const readQuotas = () => read<UnifiedQuotaData>("/api/quotas/unified", (data) => {
      if (data?.summary) setQuotas(data);
    });
    const readBotPool = () => read<BotPoolData>("/api/bot-accounts", (data) => {
      if (data?.summary) useAppStore.getState().setBotPoolSummary(data.summary);
    });
    // One shell: the column shows threads and Bots together, so both pools stay current.
    const readAll = () => {
      readBotPool();
      readInstances();
      readQuotas();
    };

    if (verifiedSettings.current) {
      applySettings(verifiedSettings.current);
      verifiedSettings.current = null;
    } else read<SettingsData>("/api/settings", applySettings);
    readApprovals();
    readAll();
    let seenReady = false;
    const disconnect = connectEventBus(
      (ev) => {
        if (["ready", "turn_state", "turn_queue_updated", "turn_runtime_updated", "thread_updated", "projects_updated", "worktrees_updated", "handoff.compacted", "bots_updated"].includes(ev.type)) {
          useAppStore.getState().requestWorkspaceRefresh();
        }
        if (ev.type === "room_activity") publishRoomActivity(ev);
        if (ev.type === "ready") {
          if (seenReady) readAll();
          readApprovals();
          seenReady = true;
        } else if (ev.type === "approval_updated") readApprovals();
        else if (ev.type === "settings_updated") read<SettingsData>("/api/settings", applySettings);
        else if (ev.type === "bot_accounts_updated") {
          readBotPool();
          useAppStore.getState().requestWorkspaceRefresh();
        }
        else if (ev.type === "quotas_updated" || ev.type === "provider_instances_updated") {
          if (ev.type === "provider_instances_updated") readInstances();
          readQuotas();
        }
      },
      setSseStatus,
    );
    return () => {
      disconnect();
      for (const request of requests.values()) request.abort();
    };
  }, [paired, applySettings, setApprovals, setInstances, setQuotas, setSseStatus]);

  // Global keyboard shortcuts (including sustained Ctrl+Q hold-to-quit)
  // Ctrl/⌘+B toggles the left pane except inside contenteditable editors, where it stays "bold".
  useEffect(() => {
    let quitHoldStartedAt = 0;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      const pane = paneShortcutFor(e);
      if (pane) {
        const store = useAppStore.getState();
        const showBotDetails = pane === "terminalOrDetails" && store.mode === "bot";
        if (pane === "left" || pane === "right" || showBotDetails) {
          e.preventDefault();
          if (e.repeat) return;
          if (pane === "left") store.toggleSidebar();
          else toggleWorkbench(showBotDetails ? true : undefined);
        }
        return;
      }
      if (!mod || e.altKey) return;
      const key = e.key.toLowerCase();
      // RB2: Ctrl+1 / Ctrl+2 used to switch modes; there are no modes now (selection drives the view).
      if (key === "k" || e.code === "KeyK" || (e.shiftKey && (key === "p" || e.code === "KeyP"))) {
        e.preventDefault();
        setModal("paletteOpen", true);
      } else if (key === "u") {
        e.preventDefault();
        useAppStore.getState().openAccountPool();
      } else if (e.key === "[" && !e.shiftKey) {
        if (useAppStore.getState().goBack()) e.preventDefault();
      } else if (e.key === "," || isShortcutSheetKey(e)) {
        e.preventDefault();
        setModal("settingsOpen", true, e.key === "," ? "appearance" : "shortcuts");
      } else if (key === "q") {
        e.preventDefault();
        if (!e.repeat) {
          quitHoldStartedAt = Date.now();
          useAppStore.getState().pushToast({
            tone: "warning",
            message: "长按 Ctrl+Q 确认退出，或点击右上角关闭按钮",
            durationMs: 2000,
          });
        } else if (quitHoldStartedAt > 0 && Date.now() - quitHoldStartedAt >= 900) {
          quitHoldStartedAt = 0;
          void window.CraneDesktop?.quitApp?.();
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "q") quitHoldStartedAt = 0;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [setModal, toggleWorkbench]);

  if (checkingAuth) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-[var(--bg)] text-xs text-[var(--fg-2)]">
        正在初始化工作台…
      </div>
    );
  }

  if (!paired) {
    return <PairingGate onPaired={() => setPaired(true)} />;
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
      <TopBar sseStatus={sseStatus} />
      <ToastStack />
      <Suspense
        fallback={
          <div className="flex flex-1 items-center justify-center text-xs text-[var(--fg-3)]">
            正在加载工作区模块…
          </div>
        }
      >
        <UnifiedShell>
          {/* Both object kinds stay mounted: their lists live in the shell column. The selected object's
              stage draws the main area and right panel; the Code stage is kept (inert) so a thread's
              scroll, draft, stream and terminal survive selecting a Bot and coming back. */}
          <div data-mode-stage="code" data-selected-kind="thread" inert={mode !== "code"}
            className={`${mode === "code" ? "crane-stage-enter flex" : "hidden"} min-h-0 min-w-0 flex-1 overflow-hidden`}>
            <AgentModeWorkspace />
          </div>
          <div data-mode-stage="bot" data-selected-kind={selectedKindOf(botTarget) === "room" ? "room" : "bot"} inert={mode !== "bot"}
            className={`${mode === "bot" ? "crane-stage-enter flex" : "hidden"} min-h-0 min-w-0 flex-1 overflow-hidden`}>
            <BotModeWorkspace active={mode === "bot"} />
          </div>
        </UnifiedShell>
      </Suspense>

      <DeferredModal modal="quotaOpen"><QuotaConsoleModal /></DeferredModal>
      <DeferredModal modal="botPoolOpen"><BotPoolModal /></DeferredModal>
      <DeferredModal modal="pluginsOpen"><PluginStoreModal /></DeferredModal>
      <DeferredModal modal="evalOpen"><EvaluationRunnerModal /></DeferredModal>
      <DeferredModal modal="paletteOpen">
        <CommandPaletteModal onNavigateThread={(hit) => {
          const target = normalizeSearchHit(hit);
          if (target) useAppStore.getState().openConversation(target);
        }} />
      </DeferredModal>
      <DeferredModal modal="settingsOpen"><SettingsModal /></DeferredModal>
      <FirstRunGuide />
    </div>
  );
}
export default App;
