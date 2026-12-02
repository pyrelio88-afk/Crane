/**
 * A Bot row's one-line preview (spec §4): the last message with Markdown marks stripped, whitespace collapsed.
 * Same rules as the Bot list's own preview (modes/bot/BotRosterSidebar messagePreview); kept here because
 * features/sidebar never imports modes/* (depcruise `ui-sidebar-no-modes`).
 */
export function plainPreview(text?: string): string {
  return (text ?? "").slice(0, 4096)
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/^[ \t]*(?:[>#]+[ \t]*|[-+*][ \t]+|\d+[.)][ \t]+)/gm, "")
    .replace(/!?(?:\[([^\]]*)\])(?:\([^\n)]*\)|\[[^\]]*\])/g, "$1")
    .replace(/(?:\*{1,3}|_{2,3}|~~|`{1,3})(\S(?:[^\n]*?\S)?)(?:\*{1,3}|_{2,3}|~~|`{1,3})/g, "$1")
    .replace(/(^|\s)_([^_\n]+)_(?=$|\s|[.,!?，。！？])/g, "$1$2")
    .replace(/\s+/g, " ").trim();
}
