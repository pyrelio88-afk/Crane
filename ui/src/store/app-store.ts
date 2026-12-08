import { create } from "zustand";
import { applyThemeToDocument, loadSavedTheme, resolveEffectiveTheme, type ResolvedTheme } from "../lib/appearance.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../lib/workspace-preferences.ts";
import type { ConversationTarget } from "../lib/navigation.ts";
import { BENCH_DRAWER_QUERY, applyLayoutVars, isDrawerViewport, loadLayout, saveLayout } from "../lib/layout.ts";
import { matchesQuery } from "../lib/use-media-query.ts";
import { countingSink, setOverlaySink } from "../lib/overlay-sink.ts";

export type UIMode = "code" | "bot";

/** Where the user was in the other mode, so one click (or Ctrl/⌘+[) takes them back. */
export interface ReturnPoint {
  mode: UIMode;
  target: ConversationTarget;
  label: string;
}
/** A piece of Code context carried into Bot as a composer quote. */
export interface HandoffQuote {
  id: string;
  sourceLabel: string;
  text: string;
}
export type ThemePreference = "system" | "light" | "dark";
export type LanguageCode = "zh-CN" | "en";

export interface ToastItem {
  id: string;
  tone: "info" | "success" | "warning" | "error";
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
}

export interface PendingApprovalItem {
  requestId: string;
  roleId: string;
  sessionId: string;
  botId?: string;
  call: { id: string; name: string; args: Record<string, unknown> };
  risk: "read" | "write" | "exec" | "net";
  reason: string;
  modelReason?: string;
  kind?: "tool" | "plan";
  plan?: string;
}

export interface ProviderInstanceSummary {
  id: string;
  agent: string;
  displayName: string;
  enabled: boolean;
  profileDir?: string;
  sharedFromPrimary?: boolean;
  binaryPath?: string;
  defaultModel?: string;
  discoveredModels: string[];
  authStatus: string;
  plan?: string;
  poolTags: string[];
  concurrencyLimit: number;
  activeLeases: number;
  cooldownUntil?: number; quotaWindows?: Array<{ name: string; used?: number; remaining?: number; resetsAt?: string }>;
  purpose?: "code" | "bot"; // 统一号池: Code or Bot only, locked at creation (unset on records from before the migration = Code)
}

export interface SegmentedQuotaBar {
  id: string;
  vendor: string;
  vendorLabel: string;
  windowKind: string;
  windowLabel: string;
  segments: Array<{
    accountId: string;
    source: string;
    label: string;
    vendor: string;
    agent: string;
    plan?: string;
    usedPercent: number | null;
    remainingPercent: number | null;
    resetsAt?: string;
    unlimited?: boolean;
    balance?: string;
    activeLeases: number;
    concurrencyLimit: number;
    cooldownUntil?: number;
    healthy: boolean;
    poolTags: string[];
  }>;
  totalRemainingPercent: number | null;
  totalUsedPercent: number | null;
  healthyCount: number;
  totalCount: number;
}

export interface UnifiedQuotaData {
  at: number;
  bars: SegmentedQuotaBar[];
  summary: { totalAccounts: number; healthyAccounts: number; activeLeases: number };
}

interface AppState {
  mode: UIMode;
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;
  language: LanguageCode;
  workbenchOpen: boolean;
  workbenches: Record<UIMode, boolean>;
  navigationOpen: boolean;
  /** Desktop left column open per mode (persisted). The narrow drawer uses navigationOpen instead. */
  sideOpen: boolean;
  sides: Record<UIMode, boolean>;
  /** Active conversation per mode, reported by each workspace. */
  current: Record<UIMode, { target: ConversationTarget; label: string } | null>;
  returnTo: ReturnPoint | null;
  pendingHandoff: HandoffQuote | null;
  /** Items deleted but still inside their undo window (hidden from lists). */
  pendingDeletes: string[];
  workspaceRevision: number;
  paired: boolean;
  quotaOpen: boolean;
  /** Bot pool (platform accounts) panel; separate from the Code pool (quotaOpen). */
  botPoolOpen: boolean;
  botPoolSummary: { totalAccounts: number; signedIn: number; withProxy: number } | null;
  pluginsOpen: boolean;
  paletteOpen: boolean;
  settingsOpen: boolean;
  settingsEntry: "appearance" | "devices" | "shortcuts";
  evalOpen: boolean;
  soundEnabled: boolean;
  openOverlayCount: number;
  occlusionSnapshot: { botId: string; url: string } | null;

  // Shared live state
  sseStatus: "connecting" | "open" | "closed";
  approvals: PendingApprovalItem[];
  instances: ProviderInstanceSummary[];
  quotas: UnifiedQuotaData | null;
  toasts: ToastItem[];
  pendingNavigation: { target: ConversationTarget; nonce: number } | null;
  approvalReturnEl: HTMLElement | null;

  // Mode actions
  setMode: (m: UIMode) => void;
  setTheme: (t: ThemePreference, opts?: { persist?: boolean }) => void;
  syncSystemTheme: () => void;
  setLanguage: (l: LanguageCode) => void;
  toggleWorkbench: (on?: boolean) => void;
  toggleNavigation: (on?: boolean) => void;
  /** One entry point for the left pane: drawer on narrow viewports, collapsible column on desktop. */
  toggleSidebar: (on?: boolean) => void;
  setCurrentConversation: (mode: UIMode, entry: { target: ConversationTarget; label: string } | null) => void;
  /** Carry Code context into Bot; remembers the Code thread as the return point. */
  handoffToBot: (quote: HandoffQuote) => void;
  takeHandoff: () => HandoffQuote | null;
  goBack: () => boolean;
  setPendingDelete: (id: string, on: boolean) => void;
  refreshWorkspace: () => void;
  /** Coalesced refresh for server-pushed events: a burst of SSE events causes one refetch, not one per event. */
  requestWorkspaceRefresh: () => void;
  setPaired: (v: boolean) => void;
  setSseStatus: (s: "connecting" | "open" | "closed") => void;
  setModal: (which: "quotaOpen" | "botPoolOpen" | "pluginsOpen" | "paletteOpen" | "settingsOpen" | "evalOpen", open: boolean, settingsEntry?: AppState["settingsEntry"]) => void;
  setSoundEnabled: (v: boolean) => void;
  setBotPoolSummary: (v: AppState["botPoolSummary"]) => void;
  /** One account button, two pools: Code mode opens the Code pool, Bot mode the Bot pool. */
  openAccountPool: () => void;
  setOcclusionSnapshot: (snapshot: AppState["occlusionSnapshot"]) => void;
  setApprovals: (list: PendingApprovalItem[]) => void;
  setInstances: (list: ProviderInstanceSummary[]) => void;
  setQuotas: (q: UnifiedQuotaData) => void;
  openConversation: (target: ConversationTarget) => void;
  clearNavigation: (nonce: number) => void;
  setApprovalReturnEl: (el: HTMLElement | null) => void;
  pushToast: (toast: Omit<ToastItem, "id" | "tone"> & { tone?: ToastItem["tone"]; durationMs?: number }) => string;
  dismissToast: (id: string) => void;
}

function loadInitialMode(): UIMode {
  try {
    const saved = localStorage.getItem("crane_ui_mode");
    if (saved === "agent") localStorage.setItem("crane_ui_mode", "code");
    return saved === "bot" ? "bot" : "code";
  } catch {
    return "code";
  }
}

const initialThemePref = loadSavedTheme();

function sameTarget(a: ConversationTarget, b: ConversationTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "code" && b.kind === "code") return a.roleId === b.roleId && a.sessionId === b.sessionId;
  if (a.kind === "bot" && b.kind === "bot") return a.botId === b.botId && a.sessionId === b.sessionId;
  return a.kind === "room" && b.kind === "room" && a.roomId === b.roomId;
}

/** The return point recorded when the user leaves the current mode (keeps the old one if nothing is open). */
function leaving(s: { mode: UIMode; current: Record<UIMode, { target: ConversationTarget; label: string } | null>; returnTo: ReturnPoint | null }): ReturnPoint | null {
  const here = s.current[s.mode];
  if (!here) return s.returnTo;
  const { eventId: _drop, ...target } = here.target as ConversationTarget & { eventId?: unknown };
  return { mode: s.mode, target: target as ConversationTarget, label: here.label };
}

export const REFRESH_COALESCE_MS = 150;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

const initialMode = loadInitialMode();
const initialLayout = loadLayout();
applyLayoutVars(initialMode);

export const useAppStore = create<AppState>((set, get) => ({
  mode: initialMode,
  theme: initialThemePref,
  resolvedTheme: resolveEffectiveTheme(initialThemePref),
  language: "zh-CN",
  workbenchOpen: initialLayout[initialMode].benchOpen,
  workbenches: { code: initialLayout.code.benchOpen, bot: initialLayout.bot.benchOpen },
  navigationOpen: false,
  sideOpen: initialLayout.code.sideOpen,
  sides: { code: initialLayout.code.sideOpen, bot: initialLayout.code.sideOpen },
  current: { code: null, bot: null },
  returnTo: null,
  pendingHandoff: null,
  pendingDeletes: [],
  workspaceRevision: 0,
  paired: false,
  quotaOpen: false,
  botPoolOpen: false,
  botPoolSummary: null,
  pluginsOpen: false,
  paletteOpen: false,
  settingsOpen: false,
  settingsEntry: "appearance",
  evalOpen: false,
  soundEnabled: false,
  openOverlayCount: 0,
  occlusionSnapshot: null,
  sseStatus: "closed",
  approvals: [],
  instances: [],
  quotas: null,
  toasts: [],
  pendingNavigation: null,
  approvalReturnEl: null,

  setMode: (mode) => {
    try { localStorage.setItem("crane_ui_mode", mode); } catch {}
    if (mode !== get().mode) applyLayoutVars(mode);
    set((s) => {
      if (mode === s.mode) return s;
      return {
        mode,
        workbenchOpen: s.workbenches[mode],
        sideOpen: s.sides[mode],
        navigationOpen: false,
        returnTo: leaving(s),
      };
    });
  },
  setTheme: (theme, opts) => {
    const resolvedTheme = applyThemeToDocument(theme, opts);
    set({ theme, resolvedTheme });
  },
  syncSystemTheme: () => {
    if (get().theme !== "system") return;
    const resolvedTheme = applyThemeToDocument("system", { persist: false });
    set({ resolvedTheme });
  },
  setLanguage: (language) => set({ language }),
  toggleWorkbench: (on) => set((s) => {
    const workbenchOpen = on ?? !s.workbenchOpen;
    const isNarrow = matchesQuery(BENCH_DRAWER_QUERY);
    saveLayout(s.mode, { benchOpen: workbenchOpen });
    return {
      workbenchOpen,
      workbenches: { ...s.workbenches, [s.mode]: workbenchOpen },
      ...(workbenchOpen && isNarrow ? { navigationOpen: false } : {}),
    };
  }),
  toggleNavigation: (on) => set((s) => {
    const navigationOpen = on ?? !s.navigationOpen;
    const isNarrow = matchesQuery(BENCH_DRAWER_QUERY);
    return {
      navigationOpen,
      ...(navigationOpen && isNarrow ? { workbenchOpen: false, workbenches: { ...s.workbenches, [s.mode]: false } } : {}),
    };
  }),
  toggleSidebar: (on) => {
    if (isDrawerViewport()) {
      get().toggleNavigation(on);
      return;
    }
    set((s) => {
      // RB2: one shell, one left column — its open state is shared by every selected object.
      const sideOpen = on ?? !s.sideOpen;
      saveLayout("code", { sideOpen });
      saveLayout("bot", { sideOpen });
      return { sideOpen, sides: { code: sideOpen, bot: sideOpen } };
    });
  },
  setCurrentConversation: (mode, entry) => set((s) => {
    const prev = s.current[mode];
    if (prev === entry || (prev && entry && prev.label === entry.label && sameTarget(prev.target, entry.target))) return s;
    // Keep the return chip's label fresh if the thread it points at gets renamed.
    const returnTo = s.returnTo && entry && s.returnTo.mode === mode && sameTarget(s.returnTo.target, entry.target)
      ? { ...s.returnTo, label: entry.label } : s.returnTo;
    return { current: { ...s.current, [mode]: entry }, returnTo };
  }),
  handoffToBot: (quote) => {
    set({ pendingHandoff: quote });
    get().setMode("bot");
    if (!get().current.bot && !readWorkspacePreference<unknown>("crane_bot_conversation", null)) {
      get().pushToast({ tone: "info", message: "选一个 Bot 或房间，刚才的内容会作为引用带进输入框", durationMs: 3500 });
    }
  },
  takeHandoff: () => {
    const quote = get().pendingHandoff;
    if (quote) set({ pendingHandoff: null });
    return quote;
  },
  goBack: () => {
    const point = get().returnTo;
    if (!point || point.mode === get().mode) return false;
    get().openConversation(point.target);
    return true;
  },
  setPendingDelete: (id, on) => set((s) => {
    const has = s.pendingDeletes.includes(id);
    if (has === on) return s;
    return { pendingDeletes: on ? [...s.pendingDeletes, id] : s.pendingDeletes.filter((x) => x !== id) };
  }),
  refreshWorkspace: () => set((s) => ({ workspaceRevision: s.workspaceRevision + 1 })),
  requestWorkspaceRefresh: () => {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      get().refreshWorkspace();
    }, REFRESH_COALESCE_MS);
  },
  setPaired: (paired) => set({ paired }),
  setSseStatus: (sseStatus) => set({ sseStatus }),
  setModal: (which, open, settingsEntry = "appearance") =>
    set((s) => {
      const entry = which === "settingsOpen" && open ? { settingsEntry } : {};
      const wasOpen = s[which];
      if (wasOpen === open) return entry.settingsEntry === undefined || entry.settingsEntry === s.settingsEntry ? s : entry;
      const delta = open ? 1 : -1;
      const openOverlayCount = Math.max(0, s.openOverlayCount + delta);
      return { ...entry, [which]: open, openOverlayCount } as Partial<AppState>;
    }),
  setSoundEnabled: (soundEnabled) => set({ soundEnabled }),
  setBotPoolSummary: (botPoolSummary) => set({ botPoolSummary }),
  openAccountPool: () => get().setModal(get().mode === "bot" ? "botPoolOpen" : "quotaOpen", true),
  setOcclusionSnapshot: (occlusionSnapshot) => set({ occlusionSnapshot }),
  setApprovals: (approvals) => set({ approvals }),
  setInstances: (instances) => set({ instances }),
  setQuotas: (quotas) => set({ quotas }),
  openConversation: (target) => {
    const nextMode: UIMode = target.kind === "code" ? "code" : "bot";
    try { localStorage.setItem("crane_ui_mode", nextMode); } catch {}
    if (target.kind === "code") {
      writeWorkspacePreference("crane_code_thread", `${target.roleId}/${target.sessionId}`);
    } else if (target.kind === "bot") {
      writeWorkspacePreference("crane_bot_conversation", {
        kind: "bot",
        id: target.botId,
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      });
    } else {
      writeWorkspacePreference("crane_bot_conversation", { kind: "room", id: target.roomId });
    }
    if (nextMode !== get().mode) applyLayoutVars(nextMode);
    set((s) => {
      const closePalette = s.paletteOpen;
      const closedCount = closePalette ? 1 : 0;
      return {
        mode: nextMode,
        workbenchOpen: s.workbenches[nextMode],
        sideOpen: s.sides[nextMode],
        returnTo: nextMode !== s.mode ? leaving(s) : s.returnTo,
        navigationOpen: false,
        paletteOpen: false,
        openOverlayCount: Math.max(0, s.openOverlayCount - closedCount),
        pendingNavigation: { target, nonce: (s.pendingNavigation?.nonce ?? 0) + 1 },
      };
    });
  },
  clearNavigation: (nonce) => set((s) => (s.pendingNavigation?.nonce === nonce ? { pendingNavigation: null } : s)),
  setApprovalReturnEl: (approvalReturnEl) => set({ approvalReturnEl }),
  pushToast: ({ tone = "info", message, actionLabel, onAction, durationMs = 4500 }) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => {
      const keptAction = s.toasts.find((t) => Boolean(t.actionLabel));
      const next = [...s.toasts.filter((t) => t !== keptAction).slice(-1)];
      if (keptAction) next.unshift(keptAction);
      next.push({ id, tone, message, actionLabel, onAction, durationMs });
      return { toasts: next.slice(-3) };
    });
    return id;
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

// Overlay primitives (components/ui/) report open layers here for the native-view occlusion guard (D-07).
setOverlaySink(countingSink(useAppStore));
