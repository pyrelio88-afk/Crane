import { E2E_CONFIG } from "./config.ts";

export type ShellSectionId = "bot" | "code" | "room" | "loose";
export type CodePanelTab = "diff" | "forge" | "terminal";

export const SELECTORS = {
  shell: {
    root: '[data-shell="unified"]',
    topbar: "header.crane-topbar",
    wordmark: ".crane-wordmark",
    topbarTitle: '[data-testid="topbar-title"]',
    navTrigger: "#crane-nav-trigger",
    workbenchTrigger: "#crane-workbench-trigger",
    commandPaletteTrigger: 'button[aria-label="搜索与命令"]',
    navAside: 'aside.crane-navigation[aria-label="对话与项目"]',
    rail: ".crane-shell-rail",
    searchInput: '.crane-shell-search input[type="search"]',
    searchClear: 'button[aria-label="清除搜索"]',
    section: (id: ShellSectionId) => `.crane-shell-section[data-section="${id}"]`,
    sectionHead: (id: ShellSectionId) => `.crane-shell-section[data-section="${id}"] .crane-shell-section-head`,
    sectionSlot: (id: ShellSectionId) => `.crane-shell-slot[data-slot="${id}"]`,
    plusBtn: 'button.crane-shell-plus[aria-controls="crane-shell-plus-menu"]',
    plusMenu: '#crane-shell-plus-menu[role="menu"]',
    railPlusBtn: ".crane-shell-rail button.crane-shell-plus",
    railPlusMenu: '.crane-shell-menu-rail[role="menu"]',
    settingsBtn: 'button.crane-shell-foot-main[aria-controls="crane-shell-settings-menu"]',
    settingsMenu: '#crane-shell-settings-menu[role="menu"]',
    botPoolMenuItem: '#crane-shell-settings-menu [data-pool="bot"]',
  },
  stages: {
    code: '[data-mode-stage="code"]',
    bot: '[data-mode-stage="bot"]',
  },
  bot: {
    sidebar: 'aside[aria-label="Bot 与房间"]',
    sectionDialog: '[data-testid="bot-section-dialog"]',
    sourceGroup: '[role="group"][aria-label="Bot 来源"]',
    nameInput: 'input[aria-label="Bot 名称"]',
    groupInput: 'input[aria-label="新 Bot 分组"]',
    platformGroup: '[role="radiogroup"][aria-label="Bot 平台"]',
    roleComputeConfig: '[data-testid="crane-role-compute-config"]',
    credentialSourceSelect: 'select[aria-label="认证来源"]',
    row: ".crane-bl-roster-row",
    rowName: ".crane-bl-name",
    platformBadge: '[data-testid="bot-platform-badge"]',
    rowDot: ".crane-bl-dot",
    rowMenuBtn: (name: string) => `button[aria-label="${name} 的操作"]`,
    rowMenu: (name: string) => `[role="menu"][aria-label="${name} 快捷菜单"]`,
    renameInput: (name: string) => `input[aria-label="重命名 ${name}"]`,
    stageHeader: 'header[aria-label="Bot 顶栏"]',
    stageTitle: ".crane-bc-title",
    editAvatarBtn: 'button[aria-label="编辑 Bot 头像"]',
    derivedOrigin: '[data-testid="bot-derived-origin"]',
    viewToggleGroup: '[role="radiogroup"][aria-label="原生视图与对话视图"]',
    nativeSurface: ".crane-native-surface",
    occlusionGuard: '[data-testid="webview-occlusion-guard"]',
    welcome: ".crane-bot-chat-welcome",
    starterChip: ".crane-starter-chip",
    messageInput: 'textarea[aria-label="Bot 消息"]',
    sendBtn: 'button[aria-label="发送 Bot 消息"]',
    stopBtn: 'button[aria-label="停止 Bot"]',
    addMaterialBtn: 'button[aria-label="添加资料"]',
    roleCardBtn: 'button[aria-label="角色卡"]',
    turn: ".crane-bot-turn",
    configureModelCta: '[data-testid="bot-configure-cta"]',
    archivedToggle: '[data-testid="bot-archived-toggle"]',
  },
  room: {
    header: 'header[aria-label="群聊顶栏"]',
    topicInput: 'input[aria-label="辩论议题"]',
    budgetInput: 'input[aria-label="预算轮次"]',
    finalSeal: '[data-testid="room-final-seal"]',
    emptyAccountNotice: '[data-testid="room-empty-account-notice"]',
  },
  code: {
    threadRow: (key?: string) => (key ? `.crane-thread-row[data-thread-key="${key}"]` : ".crane-thread-row"),
    threadRenameInput: 'input[data-testid="thread-rename-input"]',
    composerInput: 'textarea[aria-label="开发指令"]',
    composerAddBtn: 'button[data-testid="composer-add"]',
    terminalBtn: 'button[aria-label="终端"]',
    workbenchAside: 'aside[data-pane="code-right"]',
    tabDiff: "#crane-code-tab-diff",
    tabForge: "#crane-code-tab-forge",
    tabTerminal: "#crane-code-tab-terminal",
    panel: (tab: CodePanelTab) => `[data-code-panel="${tab}"]`,
    diffBlock: ".crane-code-diff",
    terminalFrame: ".crane-terminal-frame",
    terminalChip: (id?: string) => (id ? `[data-terminal-chip="${id}"]` : "[data-terminal-chip]"),
    terminalCwd: '[data-testid="terminal-strip-cwd"]',
    terminalInput: 'input[aria-label="终端命令"]',
    terminalDock: ".crane-terminal-dock",
    newTerminalBtn: '[data-testid="new-terminal-btn"]',
  },
  avatar: {
    root: ".crane-avatar",
    svg: ".crane-avatar-svg",
    silhouette: "[data-avatar-silhouette]",
    eye: "[data-avatar-eye]",
    accessory: "[data-avatar-accessory]",
    shapeGroup: '[aria-label="Bot 形状"]',
    colorGroup: '[aria-label="Bot 配色方案"]',
    expressionGroup: '[role="group"][aria-label="表情"]',
    accessoryGroup: '[role="group"][aria-label="配饰"]',
  },
  modals: {
    openDialog: "dialog[open]",
    closeDialog: 'dialog[open] button[aria-label="关闭弹窗"]',
    settingsTablist: '[role="tablist"][aria-label="设置分组"]',
    themeRadioGroup: '[role="radiogroup"][aria-label="界面主题选择"]',
    themeRadio: '[role="radiogroup"][aria-label="界面主题选择"] [role="radio"]',
    quotaKpiStrip: '[data-testid="quota-kpi-strip"]',
    botPool: '[data-testid="bot-pool"]',
    botComputeGuide: '[data-testid="bot-compute-guide"]',
  },
  menus: {
    hoverRow: ".crane-hover-row",
    rowAction: ".crane-row-action",
    safeSubmenuTrigger: '[role="menuitem"][aria-haspopup="menu"]',
    safeSubmenu: '[data-safe-submenu="true"], [role="menu"][data-submenu]',
  },
} as const;

export interface AppStorageKeys {
  readonly token: string;
  readonly theme: string;
  readonly font: string;
  readonly fontSize: string;
  readonly shellCollapsed: string;
}

export function storageKeys(prefix: string = E2E_CONFIG.storagePrefix): AppStorageKeys {
  return {
    token: `${prefix}token`,
    theme: `${prefix}ui_theme`,
    font: `${prefix}ui_font`,
    fontSize: `${prefix}ui_font_size`,
    shellCollapsed: `${prefix}shell_collapsed`,
  };
}

export function legacyStorageKeys(prefix: string = E2E_CONFIG.legacyStoragePrefix): AppStorageKeys {
  return storageKeys(prefix);
}
