import type React from "react";
import { createContext } from "react";
import type { DismissReason } from "./layer.ts";

/*
 * What Menu and Submenu share (split out of Menu.tsx so the submenu's pointer-intent logic has room of its own):
 * the menu context, the item query, roving focus, and the submenu group — one open submenu per menu level.
 */
export type MenuCloseReason = DismissReason | "select" | "tab";

export const MenuContext = createContext<{ close: (reason: MenuCloseReason) => void } | null>(null);

/** One open submenu on a level: what its siblings need to know about it. */
export interface SubmenuHandle {
  close: () => void;
  /** The pointer is travelling through this submenu's safe triangle: siblings wait before they open. */
  holding: () => boolean;
}

/** One per menu level (the Menu itself, and each open submenu panel for its own nested submenus). */
interface SubmenuGroup { active: { current: SubmenuHandle | null } }

export const SubmenuGroupContext = createContext<SubmenuGroup | null>(null);

export function createSubmenuGroup(): SubmenuGroup {
  return { active: { current: null } };
}

const ITEM = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

/** The menu's own enabled items (not those of a nested submenu). */
export function ownItems(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  return [...menu.querySelectorAll<HTMLElement>(ITEM)].filter((item) =>
    item.closest('[role="menu"]') === menu && !(item as HTMLButtonElement).disabled && item.getAttribute("aria-disabled") !== "true");
}

/** ↑/↓/Home/End over `items`; returns true when the key was a navigation key. */
export function rove(event: React.KeyboardEvent, items: HTMLElement[]): boolean {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || !items.length) return false;
  event.preventDefault();
  event.stopPropagation();
  const current = items.indexOf(document.activeElement as HTMLElement);
  const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
    : current < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1)
      : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[index]?.focus();
  return true;
}
