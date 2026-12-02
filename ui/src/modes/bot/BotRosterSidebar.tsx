import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, ArrowRight, Check, ChevronDown, ChevronRight, CircleUserRound, CornerDownLeft, FolderInput, FolderMinus, FolderPlus, Import, Layers, MessageCircle, MoreHorizontal, Palette, Pencil, Pin, PinOff, Plus, Search, Smartphone, Trash2, Users, X, DatabaseBackup, UserRoundCog } from "../../components/Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { useAppStore } from "../../store/app-store.ts";
import { ADD_BOT_EVENT, BOT_BACKUP_EVENT, NEW_ROOM_EVENT, type BotCreationSource } from "../../lib/nav-slots.ts";
import { Menu, MenuItem, Submenu } from "../../components/ui/Menu.tsx";
import type { SheetProps } from "../../components/ui/Sheet.ts";
import { VendorBrandIcon } from "../../components/BrandIcons.tsx";
import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { StatusDot } from "../../components/ui/StatusDot.tsx";
import { resolveBrandSpec } from "../../lib/brand-resolver.ts";
import { BotAppearanceModal } from "../../features/bot-appearance/BotAppearanceModal.tsx";
import { eyeColorIsDark } from "../../features/bot-appearance/avatar-image.ts";
import { BOT_COLORS, encodeBotAvatarSpec, newBotAppearance, type AvatarStyle } from "../../lib/bot-appearance.ts";
import { newId } from "../../lib/ids.ts";
import { scheduleDelete } from "../../lib/deferred-delete.ts";
import { shortAgo } from "../../lib/time.ts";
import { FieldError, InlineBanner } from "../../components/InlineFeedback.tsx";
import { sameAvatarHue } from "../../lib/avatar-hue.ts";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { paneIds } from "../../lib/layout.ts";
import type {
  BotCliProfileMode,
  BotComputeCapabilities,
  BotComputeHostMode,
  BotCredentialSource,
  BotItem,
  BotRuntimeMode,
  BotSubscriptionAgent,
  PlatformPresetItem,
  RoomItem,
} from "../../lib/types/bot.ts";

const CANONICAL_PRESET_ORDER = [
  "grok",
  "dot",
  "antigravity-web",
  "muse",
  "hark",
  "cue",
  "hermes",
] as const;

const SUBSCRIPTION_CLI_OPTIONS: Array<{ id: BotSubscriptionAgent; label: string }> = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini-cli", label: "Gemini CLI" },
  { id: "antigravity", label: "Antigravity" },
  { id: "copilot", label: "GitHub Copilot" },
  { id: "opencode", label: "OpenCode" },
];

export type BotSelection =
  | { kind: "bot"; id: string; sessionId?: string }
  | { kind: "room"; id: string }
  | null;

const PLATFORM_LABELS: Array<[RegExp, string]> = [
  [/chatgpt|openai/i, "ChatGPT"], [/grok|xai/i, "Grok"], [/hark/i, "Hark"], [/muse/i, "Muse"], [/trae/i, "Trae"],
  [/qoder/i, "Qoder"], [/claude|anthropic/i, "Claude"], [/gemini/i, "Gemini"], [/kimi|moonshot/i, "Kimi"], [/doubao/i, "Doubao"],
];
/** av3: the accessible name of an account Bot's platform mark (shown inline before the name). */
function platformLabel(presetId: string): string {
  for (const [re, label] of PLATFORM_LABELS) if (re.test(presetId)) return label;
  const base = presetId.split(/[-_:]/)[0] || presetId;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/** icons: the platform's own official mark, full colour, before the bot name. Monochrome marks follow the ink;
 *  an unknown platform shows the generic agent glyph (never a letter monogram). */
function PlatformMark({ presetId }: { presetId: string }) {
  const label = platformLabel(presetId);
  const spec = resolveBrandSpec(presetId);
  return <span className="crane-bl-platform-mark" data-testid="bot-platform-badge" data-kind={spec.fallback ? "agent" : spec.mono ? "glyph" : "color"}
    role="img" aria-label={label} title={label}>
    <VendorBrandIcon idOrName={presetId} size={14} framed={false} />
  </span>;
}

function messagePreview(text?: string): string {
  return (text ?? "").slice(0, 4096)
    .replace(/^[ \t]*(?:[>#]+[ \t]*|[-+*][ \t]+|\d+[.)][ \t]+)/gm, "")
    .replace(/!?(?:\[([^\]]*)\])(?:\([^\n)]*\)|\[[^\]]*\])/g, "$1")
    .replace(/(?:\*{1,3}|_{2,3}|~~|`{1,3})(\S(?:[^\n]*?\S)?)(?:\*{1,3}|_{2,3}|~~|`{1,3})/g, "$1")
    .replace(/(^|\s)_([^_\n]+)_(?=$|\s|[.,!?，。！？])/g, "$1$2")
    .replace(/\s+/g, " ").trim();
}
type ImportPreview = {
  source?: string;
  bots: Array<{ name: string; platform: string; messages: number }>;
  rooms: Array<{ name: string; messages: number }>;
  accounts: number;
  directories: string[];
};

type MenuState = {
  botId: string;
  triggerEl: HTMLButtonElement;
};

type AppearanceTarget =
  | { kind: "bot"; botId: string }
  | { kind: "draft" }
  | null;


const CUSTOM_GROUPS_KEY = "crane_bot_custom_groups_v1";

const noUnread = () => false;

export function BotRosterSidebar({ bots, presets, rooms, selection, onSelect, onRefresh, asideRef, sheet, runningBots = [], runningSubSessions = [], embedded = false, externalSearch = "", actionsSlot = null, isUnread = noUnread }: {
  /** RB2: rendered inside the unified shell column — no own frame, search, 「+」 or footer. */
  embedded?: boolean;
  /** Unread activity per Bot (lib/bot-seen, owned by the workspace so the unified sidebar shows the same dot). */
  isUnread?: (bot: BotItem) => boolean;
  /** RB2: the shell's one search box. */
  externalSearch?: string;
  /** RB2: where the 群聊 rows go (the shell's 群聊 section). */
  actionsSlot?: HTMLElement | null;
  bots: BotItem[];
  presets: PlatformPresetItem[];
  rooms: RoomItem[];
  selection: BotSelection;
  /** Bots generating right now (thinking avatars, shimmer preview). */
  runningBots?: string[];
  runningSubSessions?: string[];
  onSelect: (selected: BotSelection) => void;
  onRefresh: () => void;
  asideRef?: React.RefObject<HTMLElement | null>;
  /** Modal-drawer attributes from useSheet (narrow viewport, outside the unified shell). */
  sheet?: SheetProps;
}) {
  const botNameErrorId = useId();
  const roomErrorId = useId();
  const roomHintId = useId();
  const backupErrorId = useId();
  const groupErrorId = useId();
  const renameErrorId = useId();
  const groupOptionsId = useId();
  const isDark = useAppStore((state) => state.resolvedTheme) === "dark";

  const [localSearch, setSearch] = useState("");
  const search = embedded ? externalSearch : localSearch;
  const [section, setSection] = useState<"bot-source" | "bot" | "room" | "import" | "backup" | null>(null);
  const [creationSource, setCreationSource] = useState<BotCreationSource | null>(null);
  const [name, setName] = useState("");
  const [preset, setPreset] = useState("");
  const [group, setGroup] = useState("");
  const [runtimeMode, setRuntimeMode] = useState<BotRuntimeMode>("chat");
  const [credentialSource, setCredentialSource] = useState<BotCredentialSource>("none");
  const [subscriptionAgent, setSubscriptionAgent] = useState<BotSubscriptionAgent>("claude-code");
  const [cliProfileMode, setCliProfileMode] = useState<BotCliProfileMode>("inherit");
  const [botApiProvider, setBotApiProvider] = useState("openai");
  const [botApiModel, setBotApiModel] = useState("");
  const [botApiBaseUrl, setBotApiBaseUrl] = useState("");
  const [botApiKey, setBotApiKey] = useState("");
  const [computeHostMode, setComputeHostMode] = useState<BotComputeHostMode>("local");
  const [sshHost, setSshHost] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshUser, setSshUser] = useState("");
  const [gatewayUrl, setGatewayUrl] = useState("");
  const [instaboxSessionHint, setInstaboxSessionHint] = useState("");
  const [computeCaps, setComputeCaps] = useState<BotComputeCapabilities | null>(null);
  const [draftAppearance, setDraftAppearance] = useState(() => newBotAppearance(newId()));
  const { shape: draftShape, color: draftColor } = draftAppearance;
  const [draftAvatar, setDraftAvatar] = useState<string | null>(null);
  const [draftStyle, setDraftStyle] = useState<AvatarStyle>({});
  const [members, setMembers] = useState<string[]>([]);
  const [runtimeRoles, setRuntimeRoles] = useState<Array<{ id: string; name: string }>>([]);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [customGroups, setCustomGroups] = useState<string[]>(() => readWorkspacePreference<string[]>(CUSTOM_GROUPS_KEY, []));
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveBusyId, setArchiveBusyId] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState("");
  const botPool = useAppStore((s) => s.botPoolSummary);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupError, setNewGroupError] = useState("");
  const [pendingMoveBotId, setPendingMoveBotId] = useState<string | null>(null);

  const [menuState, setMenuState] = useState<MenuState | null>(null);
  const [renamingBotId, setRenamingBotId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState("");
  const [appearanceTarget, setAppearanceTarget] = useState<AppearanceTarget>(null);

  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [importPath, setImportPath] = useState("");
  const [includeDirectories, setIncludeDirectories] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Per-field validation messages (no ugly native HTML5 tooltips)
  const [botNameError, setBotNameError] = useState("");
  const [roomMembersError, setRoomMembersError] = useState("");
  const [backupPassError, setBackupPassError] = useState("");

  const [pokeMap, setPokeMap] = useState<Record<string, number>>({});
  const [pressedBotId, setPressedBotId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);

  const searchField = useRef<HTMLInputElement>(null);
  const botNameInputRef = useRef<HTMLInputElement>(null);
  const backupPassInputRef = useRef<HTMLInputElement>(null);
  const newGroupInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);

  const orderedPresets = useMemo(
    () =>
      [...presets].sort((a, b) => {
        const ia = CANONICAL_PRESET_ORDER.indexOf(a.presetId as (typeof CANONICAL_PRESET_ORDER)[number]);
        const ib = CANONICAL_PRESET_ORDER.indexOf(b.presetId as (typeof CANONICAL_PRESET_ORDER)[number]);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      }),
    [presets],
  );

  useEffect(() => {
    if (section !== "bot") return;
    let active = true;
    void apiFetch<BotComputeCapabilities>("/api/bot-compute/capabilities")
      .then((caps) => { if (active && caps && Array.isArray(caps.clis)) setComputeCaps(caps); })
      .catch(() => {});
    return () => { active = false; };
  }, [section]);

  useEffect(() => {
    const onOpenAddBot = (event: Event) => {
      const detail = (event as CustomEvent<{ agentMode?: boolean; source?: BotCreationSource }>).detail;
      if (detail?.source) { chooseCreationSource(detail.source); return; }
      open(embedded && !detail?.agentMode ? "bot-source" : "bot");
      if (detail?.agentMode) {
        setCreationSource("agent");
        setRuntimeMode("agent");
        const installedCli = computeCaps?.clis.find((c) => c.installed);
        if (installedCli) {
          setCredentialSource("subscription-cli");
          setSubscriptionAgent(installedCli.id);
          setCliProfileMode("inherit");
        } else {
          setCredentialSource("bot-api");
        }
      }
    };
    window.addEventListener(ADD_BOT_EVENT, onOpenAddBot);
    return () => window.removeEventListener(ADD_BOT_EVENT, onOpenAddBot);
  }, [computeCaps, embedded]);

  useEffect(() => {
    if (members.length >= 2 && roomMembersError) setRoomMembersError("");
  }, [members.length, roomMembersError]);

  const Root = (embedded ? "div" : "aside") as "aside";
  const pendingDeletes = useAppStore((s) => s.pendingDeletes);
  const rosterBots = bots.filter((bot) => bot.kind !== "persona" && !pendingDeletes.includes(bot.id));
  const visibleBots = rosterBots.filter((bot) => !bot.archivedAt);
  const archivedBots = rosterBots.filter((bot) => bot.archivedAt).sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  const needle = search.trim().toLowerCase();
  const matches = (terms: Array<string | undefined>) => terms.some((term) => term?.toLowerCase().includes(needle));
  const found = visibleBots.filter((bot) =>
    matches([bot.name, bot.accountHandle, bot.group, bot.lastActivity])
    || Boolean(bot.derivedSessions?.some((s) => matches([s.title, s.derivedFromThreadTitle, s.lastActivity]))),
  );

  // All named groups across bots + user-created custom groups (preserving order)
  const allNamedGroups = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (label?: string) => {
      const clean = label?.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      ordered.push(clean);
    };
    for (const bot of visibleBots) add(bot.group);
    for (const g of customGroups) add(g);
    return ordered;
  }, [visibleBots, customGroups]);

  const groups = new Map<string, BotItem[]>();
  const pinned = found.filter((bot) => bot.pinned);
  for (const bot of [...(embedded ? [] : pinned), ...found.filter((bot) => !bot.pinned)]) {
    const label = bot.group?.trim() || (embedded ? "" : "Bot");
    groups.set(label, [...(groups.get(label) ?? []), bot]);
  }
  // Keep user-created empty groups visible when not searching
  if (!needle) {
    for (const cg of customGroups) {
      if (!groups.has(cg)) groups.set(cg, []);
    }
  }

  const persistCustomGroups = useCallback((next: string[]) => {
    setCustomGroups(next);
    writeWorkspacePreference(CUSTOM_GROUPS_KEY, next);
  }, []);

  const closeMenu = useCallback(() => setMenuState(null), []);

  function open(next: typeof section) {
    setName("");
    setPreset("");
    setCreationSource(null);
    setGroup("");
    setMembers([]);
    setError("");
    setNotice("");
    setBotNameError("");
    setRoomMembersError("");
    setBackupPassError("");
    setPreview(null);
    setIncludeDirectories(false);
    setPassphrase("");
    if (next === "bot") setDraftAppearance(newBotAppearance(newId()));
    setDraftAvatar(null);
    setDraftStyle({});
    setRuntimeMode("chat");
    setCredentialSource("none");
    setBotApiKey("");
    setCliProfileMode("inherit");
    closeMenu();
    setSection(next);
  }

  function chooseCreationSource(source: BotCreationSource) {
    open("bot");
    setCreationSource(source);
    if (source === "agent" || source === "subscription") setRuntimeMode("agent");
    if (source === "api") setCredentialSource("bot-api");
    if (source === "subscription") {
      setCredentialSource("subscription-cli");
      setSubscriptionAgent(computeCaps?.clis.find((cli) => cli.installed)?.id ?? "claude-code");
    }
  }

  useEffect(() => {
    if (section !== "room") return;
    let current = true;
    void apiFetch<Array<{ id: string; name: string }>>("/api/roles")
      .then((roles) => { if (current) setRuntimeRoles(roles ?? []); })
      .catch(() => {});
    return () => { current = false; };
  }, [section]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      // RB2: Ctrl+N belongs to 新建会话 in the one shell; 添加 Bot is in the shell's 「+」 menu.
      if (embedded) return;
      if (event.key.toLowerCase() === "n" && !event.shiftKey) { event.preventDefault(); open("bot"); }
      if (event.key.toLowerCase() === "f" && event.shiftKey) { event.preventDefault(); searchField.current?.focus(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [embedded]);

  useEffect(() => {
    const onNewRoom = () => open("room");
    const onBackup = () => open("backup");
    window.addEventListener(NEW_ROOM_EVENT, onNewRoom);
    window.addEventListener(BOT_BACKUP_EVENT, onBackup);
    return () => {
      window.removeEventListener(NEW_ROOM_EVENT, onNewRoom);
      window.removeEventListener(BOT_BACKUP_EVENT, onBackup);
    };
  });

  // The menu closes itself when its Bot disappears (the Menu primitive also releases its occlusion count).
  const activeMenuBot = menuState ? visibleBots.find((b) => b.id === menuState.botId) ?? null : null;

  useEffect(() => {
    if (menuState && !activeMenuBot) setMenuState(null);
  }, [menuState, activeMenuBot]);


  useEffect(() => {
    if (creatingGroup) {
      requestAnimationFrame(() => newGroupInputRef.current?.focus());
    }
  }, [creatingGroup]);

  useEffect(() => {
    if (renamingBotId) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renamingBotId]);

  async function action(run: () => Promise<void>) {
    setError("");
    setNotice("");
    setBusy(true);
    try { await run(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : "操作失败"); }
    finally { setBusy(false); }
  }

  const patchBot = (id: string, patch: object) =>
    apiFetch(`/api/bots/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then(() => onRefresh());

  async function updateArchive(bot: BotItem, archived: boolean) {
    if (archiveBusyId) return;
    setArchiveBusyId(bot.id);
    const setProblem = archived ? setError : setArchiveError;
    setProblem("");
    try {
      await patchBot(bot.id, { archived });
    } catch (problem) {
      setProblem(problem instanceof Error ? problem.message : "无法更新归档状态");
    } finally {
      setArchiveBusyId(null);
    }
  }

  const openBotMenu = (bot: BotItem, buttonEl: HTMLButtonElement) => {
    if (menuState?.botId === bot.id) {
      closeMenu();
      return;
    }
    menuTrigger.current = buttonEl;
    setMenuState({ botId: bot.id, triggerEl: buttonEl });
  };

  const handleRenameSubmit = (bot: BotItem, event: React.FormEvent) => {
    event.preventDefault();
    const nextName = renameDraft.trim();
    if (!nextName) {
      setRenameError("请输入新的 Bot 名称");
      renameInputRef.current?.focus();
      return;
    }
    setRenameError("");
    if (nextName === bot.name) {
      setRenamingBotId(null);
      return;
    }
    void action(async () => {
      await patchBot(bot.id, { name: nextName });
      setRenamingBotId(null);
    });
  };

  const handleCreateGroupSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const clean = newGroupName.trim().slice(0, 64);
    if (!clean) {
      setNewGroupError("请输入分组名称");
      newGroupInputRef.current?.focus();
      return;
    }
    if (clean === "置顶" || clean === "房间" || clean.toLowerCase() === "bot") {
      setNewGroupError("该名称为系统保留分组，请换一个名称");
      newGroupInputRef.current?.focus();
      return;
    }
    setNewGroupError("");
    if (!customGroups.includes(clean)) {
      persistCustomGroups([...customGroups, clean]);
    }
    const targetBotId = pendingMoveBotId;
    setNewGroupName("");
    setCreatingGroup(false);
    setPendingMoveBotId(null);
    if (targetBotId) {
      void action(async () => {
        await patchBot(targetBotId, { group: clean });
        setNotice(`已移动到分组「${clean}」`);
      });
    } else {
      setNotice(`已新建分组「${clean}」`);
    }
  };

  // R17.6 · BotArk BotList SectionHeader: quiet label, count + chevron on the right, collapsible.
  const displayGroup = (
    label: string,
    children: React.ReactNode,
    count: number,
    options?: { removableEmptyCustom?: boolean },
  ) => {
    const isOpen = Boolean(search) || !collapsed.includes(label);
    return (
      <section key={label} className="crane-bl-section" aria-label={label}>
        <div className="crane-bl-section-head crane-hover-row">
          <button
            type="button"
            aria-expanded={isOpen}
            className="crane-bl-section-toggle"
            onClick={() => setCollapsed((list) => (list.includes(label) ? list.filter((entry) => entry !== label) : [...list, label]))}
          >
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {!embedded && <span className="crane-bl-count tabular-nums">{count}</span>}
            <ChevronRight aria-hidden className="crane-bl-chevron" data-open={isOpen} />
          </button>
          {options?.removableEmptyCustom && (
            <button
              type="button"
              className="crane-row-action crane-round-btn crane-round-btn-sm"
              title={`删除空分组 ${label}`}
              aria-label={`删除空分组 ${label}`}
              onClick={() => persistCustomGroups(customGroups.filter((g) => g !== label))}
            >
              <X />
            </button>
          )}
        </div>
        {isOpen && <div className="crane-bl-section-body crane-veil-in">{children}</div>}
      </section>
    );
  };

  const botNameCounts = new Map<string, number>();
  const botPresetCounts = new Map<string, number>();
  for (const b of visibleBots) {
    botNameCounts.set(b.name, (botNameCounts.get(b.name) ?? 0) + 1);
    if (b.presetId) botPresetCounts.set(b.presetId, (botPresetCounts.get(b.presetId) ?? 0) + 1);
  }

  function botRow(bot: BotItem) {
    const active = selection?.kind === "bot" && selection.id === bot.id && !selection.sessionId;
    const isMenuOpen = menuState?.botId === bot.id;
    const isRenaming = renamingBotId === bot.id;
    const hasDupName = (botNameCounts.get(bot.name) ?? 0) > 1;
    const hasMultiAccount = Boolean(bot.presetId && (botPresetCounts.get(bot.presetId) ?? 0) > 1);
    const needsDisambiguation = hasDupName || hasMultiAccount;

    if (isRenaming) {
      return (
        <form
          key={bot.id}
          noValidate
          onSubmit={(event) => handleRenameSubmit(bot, event)}
          className="space-y-1 px-2 py-1"
        >
          <div className="flex items-center gap-1.5">
            <input
              ref={renameInputRef}
              className="crane-field h-8 flex-1 text-xs"
              aria-label={`重命名 ${bot.name}`}
              aria-invalid={renameError ? "true" : "false"}
              aria-describedby={renameError ? renameErrorId : undefined}
              placeholder="输入新的 Bot 名称"
              maxLength={80}
              value={renameDraft}
              onChange={(event) => {
                setRenameDraft(event.target.value);
                if (renameError) setRenameError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setRenamingBotId(null);
                  setRenameError("");
                }
              }}
            />
            <button type="submit" className="crane-primary crane-btn-sm shrink-0" disabled={busy} aria-label="保存新名称">
              <Check />
            </button>
            <button
              type="button"
              className="crane-icon-button h-7 w-7 min-w-7 p-0"
              aria-label="取消重命名"
              onClick={() => { setRenamingBotId(null); setRenameError(""); }}
            >
              <X />
            </button>
          </div>
          <FieldError id={renameErrorId} message={renameError} />
        </form>
      );
    }

    const thinking = runningBots.includes(bot.id);
    const unread = isUnread(bot);
    // RB2b U2 (BotArk method, original build): a compact roster row — small avatar, name, one last-message
    // line (nothing when there is none); no status subtitle; a small dot only while running or needing you.
    const preview = messagePreview(bot.lastActivity);
    const accountLabel = bot.accountHandle && needsDisambiguation ? `${bot.name} · ${bot.accountHandle}` : bot.name;
    const parentMatched = !needle || matches([bot.name, bot.accountHandle, bot.group, bot.lastActivity]);
    const derived = (bot.derivedSessions ?? []).filter((s) =>
      parentMatched || matches([s.title, s.derivedFromThreadTitle, s.lastActivity]),
    );
    return (
      <React.Fragment key={bot.id}>
        <div className="crane-bl-row crane-bl-roster-row crane-hover-row" data-active={active} data-menu-open={isMenuOpen || undefined} data-unread={unread} data-pinned={bot.pinned || undefined}>
          <button
            type="button"
            aria-current={active ? "page" : undefined}
            className="crane-bl-row-main"
            title={accountLabel}
            aria-label={embedded ? accountLabel : undefined}
            onPointerDown={() => setPressedBotId(bot.id)}
            onPointerUp={() => setPressedBotId((cur) => (cur === bot.id ? null : cur))}
            onClick={() => {
              setPokeMap((prev) => ({ ...prev, [bot.id]: (prev[bot.id] ?? 0) + 1 }));
              onSelect({ kind: "bot", id: bot.id });
            }}
          >
            <CraneBotAvatar seed={bot.id} name={bot.name} shape={bot.avatarShape} color={bot.avatarColor} avatar={bot.avatar} size={30}
              avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
              thinking={thinking} poke={pokeMap[bot.id] ?? 0} follow="near" status={null}
              ring={active ? "var(--bl-active)" : "var(--bl-bg)"} />
            <span className="min-w-0 flex-1">
              <span className="crane-bl-row-line">
                <span className="crane-bl-name-wrap">
                  {/* av3: imported account Bots carry their platform mark inline before the name, never over the avatar. */}
                  {bot.kind === "platform" && bot.presetId && <PlatformMark presetId={bot.presetId} />}
                  <span className={`crane-bl-name ${active ? "is-active" : ""}`}>{bot.name}</span>
                </span>
                {bot.pinned && <Pin className="crane-bl-pin" aria-label="已置顶" />}
                {!embedded && bot.lastActivityAt && <time className="crane-bl-time tabular-nums">{shortAgo(bot.lastActivityAt)}</time>}
              </span>
              {(preview || (!embedded && bot.accountHandle && needsDisambiguation)) && <span className="crane-bl-preview">
                {!embedded && bot.accountHandle && needsDisambiguation && <span className="crane-bl-handle">{bot.accountHandle}</span>}
                {preview}
              </span>}
            </span>
            {(thinking || unread) && <StatusDot className="crane-bl-dot" attention={thinking ? "running" : "needsYou"} label={thinking ? "正在回复" : "有新消息"} />}
          </button>
          <button
            type="button"
            className="crane-row-action crane-bl-more"
            aria-expanded={isMenuOpen}
            aria-haspopup="menu"
            aria-label={`${bot.name} 的操作`}
            onClick={(event) => openBotMenu(bot, event.currentTarget)}
          >
            <MoreHorizontal />
          </button>
        </div>
        {derived.length > 0 && (
          <div className="crane-bl-subsessions" role="group" aria-label={`${bot.name} 的派生会话`}>
            {derived.map((sub) => {
              const subActive = selection?.kind === "bot" && selection.id === bot.id && selection.sessionId === sub.id;
              const subRunning = runningSubSessions.includes(`${bot.id}::${sub.id}`);
              return (
                <div key={sub.id} className="crane-bl-subrow crane-hover-row" data-active={subActive}>
                  <button
                    type="button"
                    className="crane-bl-subrow-btn"
                    aria-current={subActive ? "page" : undefined}
                    title={sub.derivedFromThreadTitle ? `${sub.title} · 来自 ${sub.derivedFromThreadTitle}` : sub.title}
                    onClick={() => onSelect({ kind: "bot", id: bot.id, sessionId: sub.id })}
                  >
                    <CornerDownLeft className="crane-bl-subrow-icon" aria-hidden />
                    <span className="crane-bl-subrow-title truncate">{sub.title}</span>
                    {subRunning && <StatusDot className="crane-bl-dot" attention="running" label="正在回复" />}
                  </button>
                  <button
                    type="button"
                    className="crane-row-action crane-bl-subrow-del"
                    aria-label={`删除派生会话 ${sub.title}`}
                    title="删除派生会话"
                    onClick={(event) => {
                      event.stopPropagation();
                      void action(async () => {
                        await apiFetch(`/api/bots/${encodeURIComponent(bot.id)}/sessions/${encodeURIComponent(sub.id)}`, { method: "DELETE" });
                        if (subActive) onSelect({ kind: "bot", id: bot.id });
                        onRefresh();
                      });
                    }}
                  >
                    <Trash2 />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </React.Fragment>
    );
  }

  const visibleRooms = rooms.filter((room) => matches([room.title]));
  const participants = new Map(
    [...runtimeRoles, ...visibleBots.filter((bot) => bot.transport === "native" || bot.roleId)].map((item) => [item.id, item.name]),
  );
  const appearanceBot =
    appearanceTarget?.kind === "bot" ? visibleBots.find((b) => b.id === appearanceTarget.botId) ?? null : null;

  const validateBackupPassphrase = () => {
    if (passphrase.length < 8) {
      setBackupPassError(`请输入至少 8 位备份密码（当前 ${passphrase.length}/8）`);
      backupPassInputRef.current?.focus();
      return false;
    }
    setBackupPassError("");
    return true;
  };

  return (
    <Root
      ref={embedded ? undefined : asideRef as React.Ref<HTMLElement>}
      {...(embedded ? {} : sheet)}
      id={embedded ? undefined : paneIds("bot").left}
      data-pane="bot-left"
      data-embedded={embedded || undefined}
      className={embedded ? "crane-bot-nav crane-embedded-list flex flex-col" : "crane-navigation crane-bot-nav flex shrink-0 flex-col overflow-hidden"}
      aria-label="Bot 与房间"
    >
      <div className="crane-bot-nav-head crane-bl-head">
        {!embedded && <div className="crane-bl-head-row">
          <h2 className="crane-bot-nav-title sr-only">Bot 与房间</h2>
          <span className="flex-1" />
          <button type="button" className="crane-round-btn" aria-pressed={searchOpen || Boolean(search)} title="搜索 (Ctrl+Shift+F)" aria-label="搜索"
            onClick={() => { setSearchOpen((v) => !v || Boolean(search)); requestAnimationFrame(() => searchField.current?.focus()); }}><Search /></button>
          <button type="button" className="crane-round-btn" title="添加 Bot (Ctrl+N)" aria-label="添加 Bot" onClick={() => open(section === "bot" ? null : "bot")}>
            <Plus />
          </button>
        </div>}
        {!embedded && (searchOpen || search) && <label className="crane-bot-search crane-veil-in">
          <Search className="text-[var(--fg-3)]" />
          <input
            ref={searchField}
            type="search"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--fg)] outline-none placeholder:text-[var(--fg-3)]"
            placeholder="搜索 Bot 或群聊"
            aria-label="搜索 Bot 或房间"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") { setSearch(""); setSearchOpen(false); } }}
          />
        </label>}
        {!section && <>
          <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
          <InlineBanner tone="success" message={notice} onDismiss={() => setNotice("")} dense />
        </>}
      </div>

      <div
        className="crane-bl-scroll min-h-0 flex-1 overflow-y-auto"
        onScroll={() => { if (menuState) closeMenu(); }}
      >
        <Dialog open={Boolean(section)} onClose={() => open(null)} trackOverlay maxWidth={section === "bot" ? "max-w-2xl" : "max-w-xl"}
          title={section === "bot" || section === "bot-source" ? "添加 Bot" : section === "room" ? "新建房间" : section === "backup" ? "加密备份" : "导入 BotArk"}>
          <div className="crane-roster-dialog space-y-3" data-testid="bot-section-dialog">
            <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
            <InlineBanner tone="success" message={notice} onDismiss={() => setNotice("")} dense />
            {section === "bot-source" && <div className="crane-bot-source-list" role="group" aria-label="Bot 来源">
              <button type="button" className="crane-ghost" onClick={() => chooseCreationSource("subscription")}>使用订阅</button>
              <button type="button" className="crane-ghost" onClick={() => chooseCreationSource("api")}>使用 API</button>
              <button type="button" className="crane-ghost" onClick={() => chooseCreationSource("agent")}>使用 Agent</button>
              <button type="button" className="crane-ghost" onClick={() => chooseCreationSource("account")}>导入账号 Bot</button>
            </div>}
            {section === "bot" && (
              <form
                noValidate
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (creationSource === "account" && !preset) {
                    setBotNameError("请选择账号平台");
                    return;
                  }
                  if (!preset && !name.trim()) {
                    setBotNameError("请输入 Bot 名称，或先选择一个预设平台");
                    botNameInputRef.current?.focus();
                    return;
                  }
                  setBotNameError("");
                  void action(async () => {
                    const chosenAvatar = draftAvatar ?? encodeBotAvatarSpec(draftShape, draftColor);
                    const trimmedGroup = group.trim();
                    const isCraneRole = !preset;
                    const computeHost = isCraneRole
                      ? {
                          mode: computeHostMode,
                          ...(computeHostMode === "vps" && sshHost.trim() ? { sshHost: sshHost.trim() } : {}),
                          ...(computeHostMode === "vps" && sshPort.trim() && Number.isInteger(Number(sshPort)) ? { sshPort: Number(sshPort) } : {}),
                          ...(computeHostMode === "vps" && sshUser.trim() ? { sshUser: sshUser.trim() } : {}),
                          ...(computeHostMode !== "local" && gatewayUrl.trim() ? { gatewayUrl: gatewayUrl.trim() } : {}),
                          ...(computeHostMode === "instabox" && instaboxSessionHint.trim() ? { instaboxSessionHint: instaboxSessionHint.trim() } : {}),
                        }
                      : undefined;
                    const runtimeBinding = isCraneRole
                      ? {
                          mode: runtimeMode,
                          credentialSource,
                          ...(credentialSource === "subscription-cli" ? { subscriptionAgent, cliProfileMode } : {}),
                          ...(credentialSource === "bot-api" ? {
                            botApiProvider: botApiProvider.trim() || "openai",
                            ...(botApiModel.trim() ? { botApiModel: botApiModel.trim() } : {}),
                            ...(botApiBaseUrl.trim() ? { botApiBaseUrl: botApiBaseUrl.trim() } : {}),
                          } : {}),
                        }
                      : undefined;
                    const bot = await apiFetch<BotItem>("/api/bots", {
                      method: "POST",
                      body: JSON.stringify({
                        kind: preset ? "platform" : "api",
                        presetId: preset || undefined,
                        name: name.trim() || undefined,
                        transport: preset ? undefined : "native",
                        group: trimmedGroup || undefined,
                        avatar: chosenAvatar,
                        avatarShape: draftAvatar ? undefined : draftShape,
                        avatarColor: draftAvatar ? undefined : draftColor,
                        ...draftStyle,
                        ...(computeHost ? { computeHost } : {}),
                        ...(runtimeBinding ? { runtimeBinding } : {}),
                        ...(isCraneRole && credentialSource === "bot-api" && botApiKey.trim() ? { botApiKey: botApiKey.trim() } : {}),
                      }),
                    });
                    setBotApiKey("");
                    open(null);
                    onRefresh();
                    onSelect({ kind: "bot", id: bot.id });
                  });
                }}
              >
                {(!embedded || creationSource === "account") && <section className="grid gap-2.5">
                <div className="crane-form-label-row">
                  <span className="crane-form-field-label" aria-hidden>平台</span>
                  <button type="button" className="crane-botpool-entry crane-botpool-entry-inline" onClick={() => { open(null); useAppStore.getState().setModal("botPoolOpen", true); }}>
                    <CircleUserRound aria-hidden /><span>管理与导入平台账号</span><ArrowRight />
                  </button>
                </div>
                <div className="crane-botpool-platforms" role="radiogroup" aria-label="Bot 平台">
                  {(embedded ? orderedPresets : [{ presetId: "", name: "Crane 角色" }, ...orderedPresets]).map((item) => (
                    <button key={item.presetId || "crane"} type="button" role="radio" aria-checked={preset === item.presetId}
                      className="crane-botpool-platform" title={item.name} onClick={() => { setPreset(item.presetId); if (item.presetId && botNameError) setBotNameError(""); }}>
                      <VendorBrandIcon idOrName={item.presetId || "crane-color"} size={18} framed={false} />
                      <span className="truncate">{item.name}</span>
                    </button>
                  ))}
                </div>
                </section>}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <input
                      ref={botNameInputRef}
                      className="crane-field"
                      placeholder={preset ? "Bot 名称（可选）" : "Bot 名称"}
                      aria-label="Bot 名称"
                      aria-invalid={botNameError ? "true" : "false"}
                      aria-describedby={botNameError ? botNameErrorId : undefined}
                      maxLength={80}
                      value={name}
                      onChange={(event) => {
                        setName(event.target.value);
                        if (botNameError) setBotNameError("");
                      }}
                      onBlur={() => {
                        if (!preset && !name.trim() && botNameError) setBotNameError("请输入 Bot 名称，或先选择一个预设平台");
                      }}
                    />
                    <FieldError id={botNameErrorId} message={botNameError} />
                  </div>

                  <div>
                    <input
                      className="crane-field"
                      placeholder="分组名称（可选）"
                      aria-label="新 Bot 分组"
                      list={groupOptionsId}
                      maxLength={64}
                      value={group}
                      onChange={(event) => setGroup(event.target.value)}
                    />
                    <datalist id={groupOptionsId}>
                      {allNamedGroups.map((g) => <option key={g} value={g} />)}
                    </datalist>
                  </div>
                </div>

                <div className="crane-appearance-row crane-appearance-row-compact grid gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    {draftAvatar ? (
                      <img src={draftAvatar} alt="Bot 预览" className="crane-appearance-preview h-10 w-10 rounded-full object-cover" />
                    ) : (
                      <span className="crane-appearance-preview"><CraneBotAvatar seed="draft" shape={draftShape} color={draftColor} size={32} {...draftStyle} still /></span>
                    )}
                    <div className="crane-swatches" role="group" aria-label="快捷配色">
                      {[BOT_COLORS[0], ...BOT_COLORS.slice(2, 8)].map((c) => {
                        const activeColor = !draftAvatar && draftColor === c.id;
                        const bgHex = isDark ? c.dark : c.light;
                        return (
                          <button
                            key={c.id}
                            type="button"
                            title={c.label}
                            aria-label={`快捷配色 ${c.label}`}
                            aria-pressed={activeColor}
                            data-light={eyeColorIsDark(bgHex) ? "true" : undefined}
                            style={{ backgroundColor: bgHex }}
                            onClick={() => {
                              setDraftAvatar(null);
                              setDraftAppearance((current) => ({ ...current, color: c.id }));
                            }}
                            className="crane-swatch crane-swatch-sm"
                          >
                            {activeColor && <Check aria-hidden />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAppearanceTarget({ kind: "draft" })}
                    className="crane-secondary crane-btn-sm shrink-0"
                  >
                    <Palette />
                    <span>Bot 形象</span>
                  </button>
                </div>

                {!preset && creationSource !== "account" && (
                  <div className="crane-role-config" data-testid="crane-role-compute-config">
                    <div className="crane-role-config-col">
                    <div className="crane-form-field">
                      <span className="crane-form-field-label">运行模式</span>
                      <div className="crane-option-row crane-option-row-2" role="radiogroup" aria-label="Crane 角色运行模式">
                        <button type="button" role="radio" aria-checked={runtimeMode === "chat"}
                          onClick={() => setRuntimeMode("chat")}
                          className="crane-option">
                          <MessageCircle aria-hidden />
                          <span>普通对话</span>
                        </button>
                        <button type="button" role="radio" aria-checked={runtimeMode === "agent"}
                          onClick={() => {
                            setRuntimeMode("agent");
                            if (credentialSource === "none") {
                              const installedCli = computeCaps?.clis.find((c) => c.installed);
                              if (installedCli) {
                                setCredentialSource("subscription-cli");
                                setSubscriptionAgent(installedCli.id);
                                setCliProfileMode("inherit");
                              }
                            }
                          }}
                          className="crane-option">
                          <VendorBrandIcon idOrName="openbot" size={14} framed={false} />
                          <span>OpenBot Agent 模式</span>
                        </button>
                      </div>
                    </div>

                    <div className={`grid gap-2 ${credentialSource === "subscription-cli" ? "sm:grid-cols-2" : ""}`}>
                      <label className="crane-form-field">
                        <span className="crane-form-field-label">认证来源</span>
                        <select className="crane-select" aria-label="认证来源" value={credentialSource}
                          onChange={(event) => setCredentialSource(event.target.value as BotCredentialSource)}>
                          <option value="none">无需额外凭据</option>
                          <option value="subscription-cli">订阅 CLI 账号</option>
                          <option value="bot-api">Bot 专用 API</option>
                        </select>
                      </label>

                      {credentialSource === "subscription-cli" && (
                        <label className="crane-form-field">
                          <span className="crane-form-field-label">订阅 CLI</span>
                          <select className="crane-select" aria-label="订阅 CLI" value={subscriptionAgent}
                            onChange={(event) => setSubscriptionAgent(event.target.value as BotSubscriptionAgent)}>
                            {SUBSCRIPTION_CLI_OPTIONS.map((opt) => {
                              const cap = computeCaps?.clis.find((c) => c.id === opt.id);
                              return (
                                <option key={opt.id} value={opt.id}>
                                  {opt.label}{cap ? (cap.installed ? "（已检测到）" : "（未安装）") : ""}
                                </option>
                              );
                            })}
                          </select>
                        </label>
                      )}
                    </div>

                    {credentialSource === "subscription-cli" && (
                      <div className="crane-form-field">
                        <span className="crane-form-field-label">CLI 配置模式</span>
                        <div className="crane-option-row crane-option-row-2" role="radiogroup" aria-label="CLI 配置模式">
                          {([
                            ["inherit", "复用本机已登录 CLI"],
                            ["isolated", "Bot 独立隔离登录"],
                          ] as const).map(([modeVal, modeLabel]) => (
                            <button
                              key={modeVal}
                              type="button"
                              role="radio"
                              aria-checked={cliProfileMode === modeVal}
                              onClick={() => setCliProfileMode(modeVal)}
                              className="crane-option"
                            >
                              {modeLabel}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {credentialSource === "bot-api" && (
                      <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2">
                          <input className="crane-field" aria-label="Bot API 供应商" placeholder="供应商（如 openai）"
                            value={botApiProvider} onChange={(event) => setBotApiProvider(event.target.value)} />
                          <input className="crane-field" aria-label="Bot API 模型" placeholder="模型名（可选）"
                            value={botApiModel} onChange={(event) => setBotApiModel(event.target.value)} />
                        <input className="crane-field" aria-label="Bot API 地址" placeholder="Base URL（可选）" title="Base URL（可选，默认用供应商地址）"
                          value={botApiBaseUrl} onChange={(event) => setBotApiBaseUrl(event.target.value)} />
                        <input className="crane-field" type="password" autoComplete="off" aria-label="Bot 专用 API Key" placeholder="API Key（独立加密存储）" title="Bot 专用 API Key（独立加密存储）"
                          value={botApiKey} onChange={(event) => setBotApiKey(event.target.value)} />
                      </div>
                    )}

                    </div>
                    <div className="crane-form-field crane-role-config-host">
                      <span className="crane-form-field-label">承载主机</span>
                      <div className="crane-option-row crane-option-row-3 crane-host-options" role="radiogroup" aria-label="承载主机">
                        {([
                          ["local", "本机电脑", "crane-color"],
                          ["instabox", "InstaBox 免费云电脑", "instabox"],
                          ["vps", "自由 VPS", "vps"],
                        ] as const).map(([modeId, label, iconId]) => (
                          <button key={modeId} type="button" role="radio" aria-checked={computeHostMode === modeId} title={label}
                            onClick={() => setComputeHostMode(modeId)}
                            className="crane-option">
                            <VendorBrandIcon idOrName={iconId} size={14} framed={false} />
                            <span className="truncate">{label}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    {computeHostMode === "instabox" && (
                      <div className="crane-role-config-wide space-y-2.5 text-[11px]">
                        <code className="crane-host-cmd" title="在终端运行以启动 InstaBox">npx instabox@latest sh</code>
                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          <input className="crane-field" aria-label="InstaBox 网关地址" placeholder="InstaBox 网关 URL（可选）"
                            value={gatewayUrl} onChange={(event) => setGatewayUrl(event.target.value)} />
                          <input className="crane-field" aria-label="InstaBox 会话标识" placeholder="InstaBox 会话标识（可选）"
                            value={instaboxSessionHint} onChange={(event) => setInstaboxSessionHint(event.target.value)} />
                        </div>
                      </div>
                    )}

                    {computeHostMode === "vps" && (
                      <div className="crane-role-config-wide crane-vps-grid">
                        <input className="crane-field" aria-label="VPS 主机地址" placeholder="SSH 主机 / IP"
                          value={sshHost} onChange={(event) => setSshHost(event.target.value)} />
                        <input className="crane-field" aria-label="VPS SSH 端口" placeholder="22"
                          value={sshPort} onChange={(event) => setSshPort(event.target.value)} />
                        <input className="crane-field" aria-label="VPS 用户名" placeholder="SSH 用户（root）" title="SSH 用户名（如 root）"
                          value={sshUser} onChange={(event) => setSshUser(event.target.value)} />
                        <input className="crane-field" aria-label="VPS 网关地址" placeholder="HTTP 网关（可选）" title="HTTP 网关 URL（可选）"
                          value={gatewayUrl} onChange={(event) => setGatewayUrl(event.target.value)} />
                      </div>
                    )}
                  </div>
                )}

                <div className="crane-form-foot">
                  <button className="crane-secondary" type="button" onClick={() => open(null)}>取消</button>
                  <button className="crane-primary" type="submit" disabled={busy} aria-busy={busy || undefined}><Plus aria-hidden />创建 Bot</button>
                </div>
              </form>
            )}

            {section === "room" && (
              <form
                noValidate
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (members.length < 2) {
                    setRoomMembersError("请至少勾选 2 位协作成员后再创建房间");
                    return;
                  }
                  setRoomMembersError("");
                  void action(async () => {
                    const room = await apiFetch<RoomItem>("/api/rooms", {
                      method: "POST",
                      body: JSON.stringify({ title: name.trim() || undefined, members }),
                    });
                    open(null);
                    onRefresh();
                    onSelect({ kind: "room", id: room.id });
                  });
                }}
              >
                <label className="crane-form-field">
                  <span className="crane-form-field-label">房间名称</span>
                  <input
                    className="crane-field"
                    placeholder="可选"
                    aria-label="房间名称"
                    maxLength={80}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <div className="crane-form-field">
                  <span className="crane-form-field-label crane-form-field-label-row">
                    <span>协作成员</span>
                    <span id={roomHintId} className="crane-form-count" aria-live="polite">{members.length < 2 ? `再选 ${2 - members.length} 位成员` : `已选 ${members.length} 位`}</span>
                  </span>
                  <div
                    role="group"
                    aria-label="协作成员"
                    aria-invalid={roomMembersError ? "true" : "false"}
                    aria-describedby={roomMembersError ? `${roomHintId} ${roomErrorId}` : roomHintId}
                    className="crane-member-grid"
                  >
                    {[...participants].map(([id, label]) => {
                      const checked = members.includes(id);
                      const b = visibleBots.find((x) => x.id === id);
                      return (
                        <label key={id} className="crane-member-pick" data-checked={checked ? "true" : "false"}>
                          <input
                            type="checkbox"
                            className="crane-visually-hidden-input"
                            checked={checked}
                            onChange={(event) => {
                              const checked = event.target.checked;
                              setMembers((prev) => (checked
                                ? (prev.includes(id) ? prev : [...prev, id])
                                : prev.filter((item) => item !== id)));
                            }}
                          />
                          <CraneBotAvatar seed={id} name={label} shape={b?.avatarShape} color={b?.avatarColor} avatar={b?.avatar}
                            avatarExpression={b?.avatarExpression} avatarAccessory={b?.avatarAccessory} avatarAccessories={b?.avatarAccessories} size={28} still />
                          <span className="crane-member-pick-name">{label}</span>
                          <span className="crane-member-pick-check" aria-hidden><Check /></span>
                        </label>
                      );
                    })}
                  </div>
                </div>
                <FieldError id={roomErrorId} message={roomMembersError} />
                <div className="crane-form-foot">
                  <button type="button" className="crane-secondary" onClick={() => open(null)}>取消</button>
                  <button type="submit" className="crane-primary" disabled={busy || members.length < 2} aria-busy={busy || undefined} aria-describedby={roomHintId}>
                    <Plus aria-hidden />新建房间
                  </button>
                </div>
              </form>
            )}

            {section === "backup" && (
              <div className="space-y-4 text-xs">
                <div>
                  <input
                    ref={backupPassInputRef}
                    className="crane-field"
                    type="password"
                    value={passphrase}
                    maxLength={256}
                    autoComplete="new-password"
                    aria-label="备份密码"
                    aria-invalid={backupPassError ? "true" : "false"}
                    aria-describedby={backupPassError ? backupErrorId : undefined}
                    placeholder="备份密码，至少 8 位"
                    onChange={(event) => {
                      setPassphrase(event.target.value);
                      if (backupPassError && event.target.value.length >= 8) setBackupPassError("");
                    }}
                  />
                  <FieldError id={backupErrorId} message={backupPassError} />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    className="crane-primary"
                    disabled={busy}
                    onClick={() => {
                      if (!validateBackupPassphrase()) return;
                      void action(async () => {
                        const bundle = await apiFetch("/api/bots/workspace-bundle/export", {
                          method: "POST",
                          body: JSON.stringify({ passphrase }),
                        });
                        const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: "application/json" }));
                        const anchor = document.createElement("a");
                        anchor.href = url;
                        anchor.download = "crane-bot-workspace.crane";
                        anchor.click();
                        setTimeout(() => URL.revokeObjectURL(url), 1000);
                        setPassphrase("");
                        setNotice("已导出加密备份。");
                      });
                    }}
                  >
                    导出
                  </button>
                  <label
                    className={`crane-secondary crane-roster-restore ${busy ? "opacity-50" : "cursor-pointer"}`}
                    onClick={(event) => {
                      if (!validateBackupPassphrase()) event.preventDefault();
                    }}
                  >
                    恢复备份
                    <input
                      type="file"
                      className="sr-only"
                      aria-label="恢复加密备份"
                      accept=".crane,application/json"
                      disabled={busy}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = "";
                        if (!file || !validateBackupPassphrase()) return;
                        void action(async () => {
                          if (file.size > 4_800_000) throw new Error("备份文件过大");
                          const bundle = JSON.parse(await file.text());
                          const result = await apiFetch<{ importedBots: BotItem[]; importedRooms: unknown[] }>(
                            "/api/bots/workspace-bundle/import",
                            { method: "POST", body: JSON.stringify({ bundle, passphrase }) },
                          );
                          open(null);
                          onRefresh();
                          setNotice(`已新增 ${result.importedBots.length} 个 Bot、合并 ${result.importedRooms.length} 个房间。`);
                        });
                      }}
                    />
                  </label>
                </div>
              </div>
            )}

            {section === "import" && (
              <div className="space-y-4 text-xs">
                <input
                  className="crane-field"
                  placeholder="BotArk 数据目录（可选）"
                  aria-label="BotArk 数据目录"
                  value={importPath}
                  onChange={(event) => { setPreview(null); setIncludeDirectories(false); setImportPath(event.target.value); }}
                />
                <button
                  type="button"
                  className="crane-primary"
                  disabled={busy}
                  onClick={() => void action(async () => {
                    setPreview(
                      await apiFetch<ImportPreview>("/api/bots/import-botark", {
                        method: "POST",
                        body: JSON.stringify({ preview: true, bothubDir: importPath.trim() || undefined }),
                      }),
                    );
                  })}
                >
                  扫描预览
                </button>
                {preview && (
                  <div className="space-y-3">
                    <p role="status" className="text-[var(--fg-2)]">
                      {preview.bots.length} 个 Bot · {preview.rooms.length} 个房间 · {preview.accounts} 个账号记录
                    </p>
                    <ul className="max-h-32 overflow-auto">
                      {[...preview.bots, ...preview.rooms].map((item, index) => (
                        <li key={index} className="truncate" title={item.name}>{item.name} · {item.messages} 条</li>
                      ))}
                    </ul>
                    {preview.directories.length > 0 && (
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={includeDirectories}
                          onChange={(event) => setIncludeDirectories(event.target.checked)}
                        />
                        导入 {preview.directories.length} 个授权目录
                      </label>
                    )}
                    <button
                      type="button"
                      className="crane-primary"
                      disabled={busy || (!preview.bots.length && !preview.rooms.length && !preview.accounts && !includeDirectories)}
                      onClick={() => void action(async () => {
                        const result = await apiFetch<{ importedBots: BotItem[]; updatedBots?: BotItem[]; importedRooms: unknown[]; importedMessages: number; botPoolAdded?: number }>(
                          "/api/bots/import-botark",
                          { method: "POST", body: JSON.stringify({ bothubDir: importPath.trim() || undefined, includeDirectories }) },
                        );
                        open(null);
                        onRefresh();
                        setNotice(
                          `新增 ${result.importedBots.length} 个 Bot、${result.botPoolAdded ?? 0} 个账号、${result.importedMessages} 条消息，更新 ${result.updatedBots?.length ?? 0} 个 Bot，合并 ${result.importedRooms.length} 个房间。`,
                        );
                      })}
                    >
                      确认导入
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </Dialog>

        {embedded && (pinned.length > 0 || groups.has("")) && <div className="crane-bl-section-body" aria-label="Bot 列表">
          {[...pinned, ...(groups.get("") ?? [])].map(botRow)}
        </div>}
        {[...groups].filter(([label]) => label).map(([label, groupBots]) =>
          displayGroup(
            label,
            groupBots.length > 0 ? (
              groupBots.map(botRow)
            ) : embedded ? null : (
              <p className="px-2 py-1 text-[11px] text-[var(--fg-3)]">暂无 Bot，点击任意 Bot 右侧「···」即可移入</p>
            ),
            groupBots.length,
            { removableEmptyCustom: groupBots.length === 0 && customGroups.includes(label) },
          ),
        )}

        {!embedded && !found.length && !visibleRooms.length && (search ? (
          <p className="flex items-center gap-2 px-2 text-xs text-[var(--fg-3)]">
            <MessageCircle />
            没有匹配的对话
          </p>
        ) : (
          <div className="crane-botpool-empty" data-testid="bot-empty">
            <MessageCircle aria-hidden />
            <p className="text-xs text-[var(--fg-2)]">暂无 Bot 对话</p>
            <button type="button" className="crane-primary crane-btn-sm" onClick={() => open("bot")}><Plus aria-hidden />添加第一个 Bot</button>
          </div>
        ))}
        {embedded && !found.length && (needle ? (
          <p className="crane-bl-empty" data-testid="bot-search-empty">无匹配 Bot</p>
        ) : customGroups.length === 0 ? (
          <div className="px-2 py-1" data-testid="bot-embedded-empty">
            <button type="button" className="crane-ghost crane-btn-sm w-full justify-start gap-2 text-[var(--fg-3)] hover:text-[var(--fg)]"
              onClick={() => open("bot-source")}>
              <Plus aria-hidden /><span>添加 Bot</span>
            </button>
          </div>
        ) : null)}
      </div>

      {(() => {
        const actions = <>
        <button type="button" className={embedded ? "crane-icon-button" : "crane-bl-textbtn"} title="新建分组" aria-label="新建分组" onClick={() => { setPendingMoveBotId(null); setNewGroupError(""); setCreatingGroup(true); }}>
          <FolderPlus aria-hidden />{!embedded && <span>新建分组</span>}
        </button>
        {!embedded && <span className="flex-1" />}
        <button type="button" className={embedded ? "crane-icon-button" : "crane-round-btn crane-round-btn-sm"} title="导入 BotArk" aria-label="导入 BotArk" onClick={() => open(section === "import" ? null : "import")}>
          <Import />
        </button>
        {archivedBots.length > 0 && <button type="button" className="crane-icon-button" title="已归档 Bot" aria-label="已归档 Bot" onClick={() => { setArchiveError(""); setArchiveOpen(true); }}><Archive /></button>}
        {(!embedded || allNamedGroups.length > 0) && <button type="button" className={embedded ? "crane-icon-button" : "crane-round-btn crane-round-btn-sm"} title="展开 / 收起分组" aria-label="配置分组"
          onClick={() => setCollapsed((list) => list.length ? [] : [...groups.keys()].filter(Boolean))}>
          <Layers />
        </button>}
        </>;
        return actionsSlot ? createPortal(actions, actionsSlot) : !embedded ? <div className="crane-bl-groupbar">{actions}</div> : null;
      })()}

      {/* BotArk RoomSidebarList: 群聊 header with "+", rows = stacked faces · name · last line / status.
          R2a: in the shell, rooms are listed by features/sidebar (「群聊」); this standalone list keeps its own. */}
      {!embedded && (visibleRooms.length > 0 || !search) && <section className="crane-bl-rooms" aria-label="群聊">
        <div className="crane-bl-rooms-head">
          <Users aria-hidden />
          <h3>群聊</h3>
          <span className="crane-bl-count tabular-nums">{visibleRooms.length || ""}</span>
          <span className="flex-1" />
          <button type="button" className="crane-round-btn crane-round-btn-sm" title="新建房间" aria-label="新建房间" onClick={() => open("room")}><Plus /></button>
        </div>
        <div className="crane-bl-rooms-list">
          {visibleRooms.map((room) => {
            const active = selection?.kind === "room" && selection.id === room.id;
            const last = room.last;
            const speaker = last ? (last.from === "user" ? "你" : rosterBots.find((b) => b.id === last.from || b.roleId === last.from)?.name ?? runtimeRoles.find((r) => r.id === last.from)?.name ?? last.from) : "";
            return (
              <button type="button" key={room.id} aria-current={active ? "page" : undefined} data-active={active} className="crane-room-row crane-bl-room" onClick={() => onSelect({ kind: "room", id: room.id })}>
                <RoomAvatarCluster members={room.members} bots={rosterBots} size={24} />
                <span className="min-w-0 flex-1">
                  <span className="crane-bl-row-line"><span className="crane-bl-name">{room.title}</span>{last && <time className="crane-bl-time tabular-nums">{shortAgo(last.ts)}</time>}</span>
                  <span className="crane-bl-preview">
                    {room.running ? <span className="crane-room-live crane-shimmer-text">讨论中…</span>
                      : room.seal ? <span className="crane-room-sealed">已定稿</span>
                        : last ? `${speaker}：${messagePreview(last.text)}` : ""}
                  </span>
                </span>
              </button>
            );
          })}
          {!visibleRooms.length && <p className="crane-bl-empty">暂无群聊</p>}
        </div>
      </section>}

      <Dialog open={archiveOpen} trackOverlay maxWidth="max-w-sm" title="已归档 Bot" onClose={() => setArchiveOpen(false)}>
        <InlineBanner tone="error" message={archiveError} onDismiss={() => setArchiveError("")} dense />
        {archivedBots.length ? <ul className="space-y-2" aria-label="已归档 Bot 列表">
          {archivedBots.map((bot) => <li key={bot.id} className="flex min-w-0 items-center gap-2">
            <CraneBotAvatar seed={bot.id} name={bot.name} shape={bot.avatarShape} color={bot.avatarColor} avatar={bot.avatar}
              avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories} size={28} still />
            <span className="min-w-0 flex-1 truncate text-xs" title={bot.name}>{bot.name}</span>
            <button type="button" className="crane-secondary crane-btn-sm shrink-0" aria-label={`恢复 ${bot.name}`}
              disabled={Boolean(archiveBusyId)} aria-busy={archiveBusyId === bot.id || undefined} onClick={() => void updateArchive(bot, false)}>
              <ArchiveRestore />恢复
            </button>
          </li>)}
        </ul> : <p role="status" className="text-xs text-[var(--fg-3)]">没有已归档的 Bot</p>}
      </Dialog>

      <Dialog open={creatingGroup} trackOverlay maxWidth="max-w-sm" title={pendingMoveBotId ? "新建分组并移入" : "新建分组"}
        onClose={() => { setCreatingGroup(false); setNewGroupName(""); setNewGroupError(""); setPendingMoveBotId(null); }}>
        <form noValidate onSubmit={handleCreateGroupSubmit} className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <input
                ref={newGroupInputRef}
                className="crane-field h-8 flex-1 text-xs"
                aria-label="新建分组名称"
                aria-invalid={newGroupError ? "true" : "false"}
                aria-describedby={newGroupError ? groupErrorId : undefined}
                placeholder={pendingMoveBotId ? "输入新分组名称并移入…" : "输入分组名称，如：科研助手"}
                maxLength={64}
                value={newGroupName}
                onChange={(event) => {
                  setNewGroupName(event.target.value);
                  if (newGroupError) setNewGroupError("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setCreatingGroup(false);
                    setNewGroupName("");
                    setNewGroupError("");
                    setPendingMoveBotId(null);
                  }
                }}
              />
              <button type="submit" className="crane-primary crane-btn-sm shrink-0">创建</button>
              <button
                type="button"
                className="crane-icon-button h-7 w-7 min-w-7 p-0"
                aria-label="取消新建分组"
                onClick={() => {
                  setCreatingGroup(false);
                  setNewGroupName("");
                  setNewGroupError("");
                  setPendingMoveBotId(null);
                }}
              >
                <X />
              </button>
            </div>
            <FieldError id={groupErrorId} message={newGroupError} />
          </form>
      </Dialog>

      {/* BotArk footer: one "设置与账号" row; here it opens the Bot pool (platform accounts), not the Code pool. */}
      {/* BotArk Sidebar footer: brand face + "设置与账号", phone sync, guide. */}
      {!embedded && <footer className="crane-nav-foot crane-bl-foot">
        <button type="button" className="crane-nav-foot-main crane-bl-foot-main" data-pool="bot" title="Bot 账号与平台登录" onClick={() => useAppStore.getState().setModal("botPoolOpen", true)}>
          <CraneBotAvatar seed="crane-brand" shape="blob" color="black" size={24} follow="near" ring="var(--bl-bg)" />
          <span className="min-w-0 flex-1 truncate text-left">设置与账号</span>
          {botPool?.totalAccounts ? <span className="crane-row-meta tabular-nums" aria-label={`Bot 账号 ${botPool.signedIn}/${botPool.totalAccounts} 已登录`}>{botPool.signedIn}/{botPool.totalAccounts}</span> : <span className="sr-only">Bot 账号</span>}
          <UserRoundCog aria-hidden className="text-[var(--fg-3)]" />
        </button>
        <button type="button" className="crane-round-btn" title="手机同步（配对设备）" aria-label="手机同步" onClick={() => useAppStore.getState().setModal("settingsOpen", true, "devices")}>
          <Smartphone />
        </button>
        <button type="button" className="crane-round-btn" title="加密备份" aria-label="加密备份" onClick={() => open(section === "backup" ? null : "backup")}>
          <DatabaseBackup />
        </button>
      </footer>}

      {/* BotArk-style Floating Context Menu Portal (Image 2) */}
      {activeMenuBot &&
        menuState &&
        typeof document !== "undefined" &&
        createPortal(
          <Menu
            open
            onClose={closeMenu}
            triggerRef={menuTrigger}
            label={`${activeMenuBot.name} 快捷菜单`}
            // Left edge 24px before the 「…」 button's right edge, as before R2b-1 (not the button's own left edge).
            placement={{ align: "start", alignOffset: menuState.triggerEl.offsetWidth - 24 }}
            className="crane-bot-menu outline-none"
          >
            <MenuItem
              className="crane-bot-menu-item"
              onClick={() => {
                const target = activeMenuBot;
                closeMenu();
                void action(() => patchBot(target.id, { pinned: !target.pinned }));
              }}
            >
              {activeMenuBot.pinned ? <PinOff className="shrink-0 text-[var(--fg-2)]" /> : <Pin className="shrink-0 text-[var(--fg-2)]" />}
              <span>{activeMenuBot.pinned ? "取消置顶" : "置顶"}</span>
            </MenuItem>

            <MenuItem
              className="crane-bot-menu-item"
              onClick={() => {
                const target = activeMenuBot;
                closeMenu();
                setRenameDraft(target.name);
                setRenameError("");
                setRenamingBotId(target.id);
              }}
            >
              <Pencil className="shrink-0 text-[var(--fg-2)]" />
              <span>重命名</span>
            </MenuItem>

            <MenuItem
              className="crane-bot-menu-item"
              onClick={() => {
                const target = activeMenuBot;
                closeMenu();
                setAppearanceTarget({ kind: "bot", botId: target.id });
              }}
            >
              <Palette className="shrink-0 text-[var(--fg-2)]" />
              <span>Bot 形象</span>
            </MenuItem>

            <Submenu label="移动到分组" className="crane-bot-menu-item" icon={<FolderInput aria-hidden />}>
            {allNamedGroups.map((groupLabel) => {
              const current = activeMenuBot.group === groupLabel;
              return (
                <MenuItem
                  key={groupLabel}
                  className="crane-bot-menu-item"
                  onClick={() => {
                    const target = activeMenuBot;
                    closeMenu();
                    if (current) return;
                    void action(() => patchBot(target.id, { group: groupLabel }));
                  }}
                >
                  <FolderInput className="shrink-0 text-[var(--fg-2)]" />
                  <span className="min-w-0 flex-1 truncate">{groupLabel}</span>
                  {current && <Check className="shrink-0 text-[var(--fg-2)]" />}
                </MenuItem>
              );
            })}

            {activeMenuBot.group && (
              <MenuItem
                className="crane-bot-menu-item"
                onClick={() => {
                  const target = activeMenuBot;
                  closeMenu();
                  void action(() => patchBot(target.id, { group: "" }));
                }}
              >
                <FolderMinus className="shrink-0 text-[var(--fg-2)]" />
                <span>移出分组</span>
              </MenuItem>
            )}

            <MenuItem
              className="crane-bot-menu-item"
              onClick={() => {
                const target = activeMenuBot;
                closeMenu();
                setPendingMoveBotId(target.id);
                setNewGroupName("");
                setNewGroupError("");
                setCreatingGroup(true);
              }}
            >
              <FolderPlus className="shrink-0 text-[var(--fg-2)]" />
              <span>新建分组并移入…</span>
            </MenuItem>

            </Submenu>

            <MenuItem className="crane-bot-menu-item"
              disabled={Boolean(archiveBusyId) || runningBots.includes(activeMenuBot.id)
                || runningSubSessions.some((key) => key.startsWith(`${activeMenuBot.id}::`))}
              onClick={() => { closeMenu(); void updateArchive(activeMenuBot, true); }}>
              <Archive className="shrink-0 text-[var(--fg-2)]" />
              <span>归档 Bot</span>
            </MenuItem>

            <MenuItem
              className="crane-bot-menu-item crane-bot-menu-danger"
              onClick={() => {
                const target = activeMenuBot;
                closeMenu();
                if (!target) return;
                // Undoable: hide now, delete after the undo window (no blocking confirm dialog).
                if (selection?.kind === "bot" && selection.id === target.id) onSelect(null);
                scheduleDelete({
                  id: target.id,
                  label: target.name,
                  commit: () => apiFetch(`/api/bots/${encodeURIComponent(target.id)}`, { method: "DELETE" }),
                  onCommitted: onRefresh,
                }, useAppStore.getState());
              }}
            >
              <Trash2 className="shrink-0" />
              <span>删除 Bot</span>
            </MenuItem>
          </Menu>,
          document.body,
        )}

      {/* Bot Appearance Modal (Image 3) — works for both existing Bots & new draft Bot */}
      <BotAppearanceModal
        open={Boolean(appearanceTarget && (appearanceTarget.kind === "draft" || appearanceBot))}
        onClose={() => setAppearanceTarget(null)}
        seed={appearanceTarget?.kind === "bot" && appearanceBot ? appearanceBot.id : `draft-${name || preset || "new"}`}
        botName={appearanceTarget?.kind === "bot" && appearanceBot ? appearanceBot.name : name.trim() || "新建 Bot"}
        currentAvatar={appearanceTarget?.kind === "bot" && appearanceBot ? appearanceBot.avatar : draftAvatar}
        currentShape={appearanceTarget?.kind === "bot" && appearanceBot ? appearanceBot.avatarShape : draftShape}
        currentColor={appearanceTarget?.kind === "bot" && appearanceBot ? appearanceBot.avatarColor : draftColor}
        currentExpression={appearanceTarget?.kind === "bot" ? appearanceBot?.avatarExpression : draftStyle.avatarExpression}
        currentAccessory={appearanceTarget?.kind === "bot" ? appearanceBot?.avatarAccessory : draftStyle.avatarAccessory}
        currentAccessories={appearanceTarget?.kind === "bot" ? appearanceBot?.avatarAccessories : draftStyle.avatarAccessories}
        onSave={async (patch) => {
          if (appearanceTarget?.kind === "bot") {
            await patchBot(appearanceTarget.botId, patch);
          } else {
            if (patch.avatar !== undefined) setDraftAvatar(patch.avatar?.startsWith("data:image/") ? patch.avatar : null);
            if (patch.avatarShape || patch.avatarColor) setDraftAppearance((current) => ({
              shape: patch.avatarShape ?? current.shape,
              color: patch.avatarColor ?? current.color,
            }));
            setDraftStyle((current) => ({
              avatarExpression: patch.avatarExpression === undefined ? current.avatarExpression : patch.avatarExpression ?? undefined,
              avatarAccessory: patch.avatarAccessories === undefined ? current.avatarAccessory : undefined,
              avatarAccessories: patch.avatarAccessories ?? current.avatarAccessories,
            }));
          }
        }}
      />

    </Root>
  );
}

/** Overlapping member faces for a room (BotArk RoomAvatarCluster idea, MIT). Role members fall back to their seeded face. */
export function RoomAvatarCluster({ members, bots, size = 26, max = 3 }: { members: string[]; bots: BotItem[]; size?: number; max?: number }) {
  const shown = members.slice(0, max);
  const extra = members.length - shown.length;
  return (
    <span className="crane-room-cluster" style={{ ["--cluster-size" as string]: `${size}px` }} aria-hidden>
      {shown.map((id, i) => {
        const bot = bots.find((item) => item.id === id || item.roleId === id);
        // R17.7 round 10: same-hue neighbours separate like on the empty-room plate (offset + hairline ring).
        const prevId = i > 0 ? shown[i - 1] : null;
        const prev = prevId ? bots.find((item) => item.id === prevId || item.roleId === prevId) : undefined;
        const sameHue = prevId !== null && sameAvatarHue(
          { seed: prev?.id ?? prevId, color: prev?.avatarColor, shape: prev?.avatarShape, avatar: prev?.avatar },
          { seed: bot?.id ?? id, color: bot?.avatarColor, shape: bot?.avatarShape, avatar: bot?.avatar });
        return (
          <span key={id} className="crane-room-cluster-face" data-same-hue={sameHue ? "true" : undefined}>
            <CraneBotAvatar seed={bot?.id ?? id} name={bot?.name ?? id} avatar={bot?.avatar} shape={bot?.avatarShape} color={bot?.avatarColor}
              avatarExpression={bot?.avatarExpression} avatarAccessory={bot?.avatarAccessory} avatarAccessories={bot?.avatarAccessories}
              size={size} follow={false} still />
          </span>
        );
      })}
      {extra > 0 && <span className="crane-room-cluster-more">+{extra}</span>}
    </span>
  );
}

/**
 * Bot mode's collapsed left pane (desktop): a 72px avatar rail, as in BotArk's AppShell collapsed sidebar.
 * Code mode hides its left pane entirely instead; only the toggle/resize/persist mechanics are shared.
 */
export function BotRosterRail({ bots, rooms, selection, onSelect, runningBots = [] }: {
  runningBots?: string[];
  bots: BotItem[];
  rooms: RoomItem[];
  selection: BotSelection;
  onSelect: (selected: BotSelection) => void;
}) {
  const pendingDeletes = useAppStore((s) => s.pendingDeletes);
  const rosterBots = bots.filter((bot) => bot.kind !== "persona" && !pendingDeletes.includes(bot.id));
  const visible = rosterBots.filter((bot) => !bot.archivedAt);
  const ordered = [...visible.filter((bot) => bot.pinned), ...visible.filter((bot) => !bot.pinned)];
  return (
    <nav className="crane-bot-rail" aria-label="Bot 列表（已收起）" data-pane="bot-rail">
      <div className="crane-bot-rail-list">
        {ordered.map((bot) => {
          const active = selection?.kind === "bot" && selection.id === bot.id;
          return (
            <button key={bot.id} type="button" className="crane-bot-rail-item" data-active={active} aria-current={active ? "page" : undefined}
              title={bot.name} aria-label={bot.name} onClick={() => onSelect({ kind: "bot", id: bot.id })}>
              <CraneBotAvatar seed={bot.id} name={bot.name} avatar={bot.avatar} shape={bot.avatarShape} color={bot.avatarColor}
                avatarExpression={bot.avatarExpression} avatarAccessory={bot.avatarAccessory} avatarAccessories={bot.avatarAccessories}
                size={36} follow="near" thinking={runningBots.includes(bot.id)} ring={active ? "var(--bl-active)" : "var(--bl-bg)"} />
              {bot.pinned && <span className="crane-bot-rail-pin" aria-hidden />}
            </button>
          );
        })}
        {rooms.length > 0 && <span className="crane-bot-rail-sep" aria-hidden />}
        {rooms.map((room) => {
          const active = selection?.kind === "room" && selection.id === room.id;
          return (
            <button key={room.id} type="button" className="crane-bot-rail-item" data-active={active} aria-current={active ? "page" : undefined}
              title={room.title} aria-label={`房间 ${room.title}`} onClick={() => onSelect({ kind: "room", id: room.id })}>
               <RoomAvatarCluster members={room.members} bots={rosterBots} size={22} max={2} />
            </button>
          );
        })}
      </div>
    </nav>
  );
}
