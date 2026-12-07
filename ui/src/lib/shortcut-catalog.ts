/**
 * UX batch 1: the one list of global keyboard shortcuts. The settings 快捷键 tab draws it, the command palette
 * shows each action's keys from it, and Ctrl+/ (⌘/) opens that tab. Keys are written Ctrl-style; macOS uses ⌘.
 */
export interface ShortcutEntry {
  keys: string;
  label: string;
}

export const SHORTCUTS: readonly ShortcutEntry[] = [
  { keys: "Ctrl+K", label: "搜索对话与命令" },
  { keys: "Ctrl+Shift+P", label: "打开命令面板" },
  { keys: "Ctrl+/", label: "键盘快捷键一览" },
  { keys: "Ctrl+N", label: "新建会话（选中 Bot 时添加 Bot）" },
  { keys: "Ctrl+Shift+F", label: "搜索侧栏里的对话" },
  { keys: "Ctrl+[", label: "回到上一个对话" },
  { keys: "Ctrl+B", label: "显示或隐藏侧栏" },
  { keys: "Ctrl+I", label: "折叠 / 展开右侧工作台抽屉" },
  { keys: "Ctrl+J", label: "Code 切换终端，Bot 与群聊打开详情" },
  { keys: "Ctrl+`", label: "切换 Code 终端" },
  { keys: "Ctrl+U", label: "打开算力舱与额度" },
  { keys: "Ctrl+,", label: "打开系统设置" },
  { keys: "Ctrl+Shift+T", label: "恢复刚关闭的工作线程" },
  { keys: "长按 Ctrl+Q", label: "桌面端防误退确认守卫" },
];

/** The palette's compact form of a catalog entry ("Ctrl+Shift+P" → "Ctrl Shift P"); undefined when not listed. */
export function paletteKeys(keys: string): string | undefined {
  return SHORTCUTS.some((s) => s.keys === keys) ? keys.split("+").join(" ").replace(/ {2,}/g, " ") : undefined;
}

/** Ctrl+/ or ⌘/ — by character or physical key, so a layout whose Slash key types another character still works. */
export function isShortcutSheetKey(e: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "key" | "code">): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "/" || e.code === "Slash");
}
