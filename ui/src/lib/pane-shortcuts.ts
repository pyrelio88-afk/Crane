/**
 * Shared pane shortcuts. Physical codes let a layout or IME change the character without
 * making the shortcut inaccessible. The active workspace decides which pane it owns.
 */
export type PaneShortcut = "left" | "right" | "terminal" | "terminalOrDetails" | null;

export function paneShortcutFor(e: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "key" | "code" | "target">): PaneShortcut {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || e.shiftKey) return null;
  const key = e.key.toLowerCase();
  const isB = e.code === "KeyB" || key === "b";
  if (e.altKey) return isB ? "right" : null;
  if (isB) return isRichTextTarget(e.target) ? null : "left";
  if (e.code === "KeyI" || key === "i") return "right";
  if (e.code === "KeyJ" || key === "j") return "terminalOrDetails";
  if (e.code === "Backquote" || key === "`") return "terminal";
  return null;
}

function isRichTextTarget(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const editable = target.closest("[contenteditable]")?.getAttribute("contenteditable")?.toLowerCase();
  return editable === "" || editable === "true" || editable === "plaintext-only";
}
