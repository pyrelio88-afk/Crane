/*
 * Keyboard model of the unified sidebar (R2a S-3): the column is one tab stop. Every navigable control — section
 * heads, project heads, conversation rows — carries `data-sb-nav` and renders with tabIndex -1; exactly one of them
 * (the last one focused, else the open conversation, else the first) holds tabIndex 0. Arrow keys move between them;
 * Shift+F10 or the context-menu key opens the focused row's 「…」 menu; Shift+Enter on a project head starts
 * 「在此项目新建会话」 (a project head has no context menu until R2b).
 * Folded content (`[hidden]`) is skipped. The old lists portalled in (`data-sb-foreign`) keep their own tab order.
 */
import { useLayoutEffect, type KeyboardEvent, type RefObject } from "react";

const NAV = "[data-sb-nav]";

function navigable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(NAV)].filter((item) => !item.closest("[hidden]"));
}

/** The navigable button of the row or project head that holds `element` (e.g. its 「…」 trigger). */
export function rowNav(element: Element | null | undefined): HTMLElement | null {
  return element?.closest(".crane-sb-row, .crane-sb-project-head")?.querySelector<HTMLElement>(NAV) ?? null;
}

/** Position of `item` among the column's navigable items (-1 when it is not one). */
export function navIndex(root: HTMLElement, item: Element): number {
  return navigable(root).indexOf(item as HTMLElement);
}

/**
 * After the item at `index` left the list (snoozed, archived, moved), focuses what now sits there — the next row —
 * or the last item when it was the last, so keyboard focus never falls to <body> (R2a S-2).
 */
export function focusNeighbor(root: HTMLElement, index: number) {
  const items = navigable(root);
  items[Math.min(index, items.length - 1)]?.focus();
}

/** Gives tabIndex 0 to one navigable item (`preferred` when it is navigable) and -1 to every other. */
export function syncRovingTabStop(root: HTMLElement, preferred?: Element | null) {
  const items = navigable(root);
  const current = (preferred && items.find((item) => item === preferred))
    ?? items.find((item) => item.tabIndex === 0)
    ?? items.find((item) => item.getAttribute("aria-current") === "page")
    ?? items[0];
  for (const item of root.querySelectorAll<HTMLElement>(NAV)) {
    const value = item === current ? 0 : -1;
    if (item.tabIndex !== value) item.tabIndex = value;
  }
}

/**
 * Keeps the single tab stop right as rows mount, unmount, fold or become the open conversation, and moves it to
 * whatever item takes focus (click, arrow key, focus returned after a rename or a menu).
 */
export function useRovingFocus(root: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    if (root.current) syncRovingTabStop(root.current);
  });
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const onFocus = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.matches(NAV)) syncRovingTabStop(element, target);
    };
    // tabindex itself is not observed, so syncing never re-triggers the observer.
    const observer = new MutationObserver(() => syncRovingTabStop(element, element.contains(document.activeElement) ? document.activeElement : null));
    observer.observe(element, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "aria-current"] });
    element.addEventListener("focusin", onFocus);
    return () => { observer.disconnect(); element.removeEventListener("focusin", onFocus); };
  }, [root]);
}

/** Arrow-key movement inside the column: ↑/↓/Home/End between heads and rows, →/← unfold/fold a head or go to it. */
export function onSidebarKeyDown(event: KeyboardEvent<HTMLElement>) {
  // Focus returned to a row's 「…」 after its menu closes: keys act as if on that row.
  const origin = event.target as HTMLElement;
  // Expanded project: → reaches the create and delete buttons without adding tab stops to every row.
  const project = origin.closest(".crane-sb-project-head");
  if (project && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
    const controls = [...project.querySelectorAll<HTMLButtonElement>("button")];
    const index = controls.indexOf(origin as HTMLButtonElement);
    const next = event.key === "ArrowRight" ? index + 1 : index - 1;
    if (index >= 0 && controls[next] && (index > 0 || origin.getAttribute("aria-expanded") === "true")) {
      event.preventDefault();
      controls[next].focus();
      return;
    }
  }
  const target = origin.matches(".crane-sb-more") ? rowNav(origin) ?? origin : origin;
  if (!target.matches(NAV)) return;
  const items = navigable(event.currentTarget);
  const at = items.indexOf(target);
  const focus = (index: number) => { event.preventDefault(); items[Math.max(0, Math.min(items.length - 1, index))]?.focus(); };
  const expanded = target.getAttribute("aria-expanded");
  if (((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") && origin === target) {
    // Rows only: a project head has no context menu yet (R2b), and the menu key must not start 新建会话.
    const more = target.closest(".crane-sb-row")?.querySelector<HTMLButtonElement>(".crane-sb-more");
    if (more) { event.preventDefault(); more.click(); }
    return;
  }
  if (event.key === "Enter" && event.shiftKey && origin === target) {
    // A project head's own shortcut (aria-keyshortcuts="Shift+Enter"): 在此项目新建会话.
    const create = target.closest(".crane-sb-project-head")?.querySelector<HTMLButtonElement>(".crane-sb-more");
    if (create) { event.preventDefault(); create.click(); }
    return;
  }
  switch (event.key) {
    case "ArrowDown": return focus(at + 1);
    case "ArrowUp": return focus(at - 1);
    case "Home": return focus(0);
    case "End": return focus(items.length - 1);
    case "ArrowRight":
      if (expanded === "false") { event.preventDefault(); target.click(); }
      return;
    case "ArrowLeft":
      if (expanded === "true") { event.preventDefault(); target.click(); return; }
      if (expanded === null) {
        // A row: jump to the head of the group it sits in (its project, else its section).
        for (let index = at - 1; index >= 0; index--) if (items[index].hasAttribute("aria-expanded")) return focus(index);
      }
  }
}
