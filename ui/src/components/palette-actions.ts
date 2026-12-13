/**
 * UX batch 1: the command palette's actions, with the aliases it searches and the keys it shows (from the
 * shortcut catalog). Kept out of FlowDownKit so the palette list can grow without growing that file.
 */
import type React from "react";
import { useAppStore, type UIMode } from "../store/app-store.ts";
import { paletteKeys } from "../lib/shortcut-catalog.ts";
import { openProjectTrash } from "../features/sidebar/project-recovery.ts";
import { openCreateFlow } from "./UnifiedShell.tsx";
import { openLocalImport } from "../features/onboarding/first-run.ts";
import { ArchiveRestore, CircleUserRound, Columns3, CraneBot, CraneQuill, Gauge, Import, Keyboard, PanelLeftClose, PanelRight, Puzzle, Settings } from "./Icons.tsx";

interface PaletteAction {
  id: string;
  title: string;
  /** Extra words the query may match (English names, synonyms); never shown. */
  keywords?: string;
  keys?: string;
  icon: React.ComponentType<{ size?: number; "aria-hidden"?: boolean }>;
  run: () => void;
}

/** Every whitespace-separated word of the query must appear in the title or the aliases (case-insensitive). */
export function paletteMatches(action: Pick<PaletteAction, "title" | "keywords">, query: string): boolean {
  const hay = `${action.title} ${action.keywords ?? ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => hay.includes(word));
}

export function paletteActions(mode: UIMode): PaletteAction[] {
  const store = () => useAppStore.getState();
  return [
    { id: "act-new-thread", title: "新建会话", keywords: "new thread session chat 线程", keys: paletteKeys("Ctrl+N"), icon: CraneQuill, run: () => openCreateFlow("thread") },
    { id: "act-add-bot", title: "添加 Bot", keywords: "new add bot agent 机器人", icon: CraneBot, run: () => openCreateFlow("bot") },
    mode === "code"
      ? { id: "act-quota", title: "打开 Code 算力舱与额度", keywords: "quota usage account key pool compute 账号 号池", keys: paletteKeys("Ctrl+U"), icon: Gauge, run: () => store().setModal("quotaOpen", true) }
      : { id: "act-bot-pool", title: "打开 Bot 算力舱", keywords: "quota usage account pool compute 账号 号池", keys: paletteKeys("Ctrl+U"), icon: CircleUserRound, run: () => store().setModal("botPoolOpen", true) },
    { id: "act-import-configs", title: "导入 Claude Code / Codex / CC Switch 配置", keywords: "import claude code codex cc switch ccswitch config key 导入 迁移 配置", icon: Import, run: openLocalImport },
    { id: "act-plugins", title: "打开按需插件与适配器商店", keywords: "plugin store adapter install cli 安装", icon: Puzzle, run: () => store().setModal("pluginsOpen", true) },
    { id: "act-eval", title: "打开多模型并行评测器", keywords: "eval compare models benchmark 对比 并行工作台 worktree 分工 parallel", icon: Columns3, run: () => store().setModal("evalOpen", true) },
    { id: "act-trash", title: "项目回收区", keywords: "恢复项目 已删除项目 找回 回收站 还原 project trash restore recover deleted", icon: ArchiveRestore, run: openProjectTrash },
    { id: "act-sidebar", title: "显示或隐藏侧栏", keywords: "sidebar toggle left panel", keys: paletteKeys("Ctrl+B"), icon: PanelLeftClose, run: () => store().toggleSidebar() },
    { id: "act-wb", title: "切换右侧工作台抽屉", keywords: "workbench drawer right panel toggle", keys: paletteKeys("Ctrl+I"), icon: PanelRight, run: () => store().toggleWorkbench() },
    { id: "act-settings", title: "打开系统设置", keywords: "settings preferences options config 配置", keys: paletteKeys("Ctrl+,"), icon: Settings, run: () => store().setModal("settingsOpen", true) },
    { id: "act-shortcuts", title: "键盘快捷键一览", keywords: "keyboard shortcuts hotkeys keys 快捷键", keys: paletteKeys("Ctrl+/"), icon: Keyboard, run: () => store().setModal("settingsOpen", true, "shortcuts") },
  ];
}
