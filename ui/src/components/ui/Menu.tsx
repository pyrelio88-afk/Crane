import React, { forwardRef, useContext, useLayoutEffect, useRef } from "react";
import { noteReturnFocus } from "./layer.ts";
import { Popover, type PopoverProps } from "./Popover.tsx";
import { MenuContext, SubmenuGroupContext, createSubmenuGroup, ownItems, rove, type MenuCloseReason } from "./menu-core.ts";

/*
 * Menu (R2b-1, ADR-0009): role="menu" on top of Popover, plus what WAI-ARIA menus need and the hand-written menus
 * each did differently (D-03): roving focus (↑/↓/Home/End over the menu's own items, the focused item is the one
 * tab stop), Enter/Space activate (native buttons), Esc closes and returns focus to the trigger, Tab closes (from a
 * submenu too: the whole menu), an item click closes the whole menu (submenus included) and puts focus back on the
 * trigger if nothing else took it. A menu without a trigger (a context menu) returns focus to whatever had it when it
 * opened (review N-2).
 * Submenu (Submenu.tsx): open / close delays, safe triangle, one open submenu per level; → / ← / Esc; inline on
 * touch or narrow screens.
 */
interface MenuProps extends Omit<PopoverProps, "role" | "initialFocus" | "onClose"> {
  /** Accessible name of the menu. */
  label: string;
  onClose: (reason: MenuCloseReason) => void;
  /** Focus the first item when it opens (default true). */
  autoFocus?: boolean;
}

export const Menu = forwardRef<HTMLElement, MenuProps>(function Menu({ label, onClose, autoFocus = true, open, triggerRef, onKeyDown, onFocus, children, ...rest }, forwarded) {
  const ref = useRef<HTMLElement | null>(null);
  const submenus = useRef(createSubmenuGroup()).current;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // What had focus when a trigger-less menu opened (a tab's context menu): Esc / a selection hands focus back to it.
  const openerRef = useRef<HTMLElement | null>(null);
  const close = (reason: MenuCloseReason) => {
    closeRef.current(reason);
    const opener = triggerRef?.current ? null : openerRef.current;
    if (reason === "escape" && opener?.isConnected) {
      // The layer stack returns focus to a trigger only; with none, focus would fall to <body> as the menu unmounts.
      opener.focus();
      requestAnimationFrame(() => {
        const now = document.activeElement;
        if (opener.isConnected && (!now || now === document.body)) opener.focus();
      });
    }
    if (reason !== "select") return;
    // After a selection, focus goes back to the trigger unless the action moved it (a dialog, a renamed row…).
    const trigger = triggerRef?.current ?? opener;
    // A dialog the item opens finds no opener (the item is gone with the menu): it returns focus to the trigger (BU-04).
    if (trigger) noteReturnFocus(() => trigger, { weak: true });
    requestAnimationFrame(() => {
      const now = document.activeElement;
      if (trigger?.isConnected && (!now || now === document.body)) trigger.focus();
    });
  };
  useLayoutEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    const usable = active instanceof HTMLElement && active !== document.body && !ref.current?.contains(active);
    openerRef.current = usable ? active : null;
    if (autoFocus) ownItems(ref.current)[0]?.focus({ preventScroll: true });
  }, [open, autoFocus]);
  const setRef = (node: HTMLElement | null) => {
    ref.current = node;
    if (typeof forwarded === "function") forwarded(node);
    else if (forwarded) forwarded.current = node;
  };
  return <MenuContext.Provider value={{ close }}><SubmenuGroupContext.Provider value={submenus}>
    <Popover ref={setRef} role="menu" aria-label={label} open={open} triggerRef={triggerRef} onClose={close} {...rest}
      onFocus={(event) => {
        onFocus?.(event);
        const items = ownItems(ref.current);
        if (!items.includes(event.target as HTMLElement)) return;
        for (const item of items) item.tabIndex = item === event.target ? 0 : -1;
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) return;
        const menu = ref.current;
        if ((event.target as Element).closest('[role="menu"]') !== menu) return; // a submenu handles its own keys
        if (rove(event, ownItems(menu))) return;
        if (event.key === "Tab") close("tab");
      }}>
      {children}
    </Popover>
  </SubmenuGroupContext.Provider></MenuContext.Provider>;
});

interface MenuItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  role?: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  /** Keep the menu open after this item is chosen (e.g. it swaps the menu's content). */
  keepOpen?: boolean;
}

/** One menu item: a button with the item role, out of the tab order (the menu roves focus). */
export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(function MenuItem({ role = "menuitem", keepOpen, onClick, type = "button", ...rest }, ref) {
  const menu = useContext(MenuContext);
  return <button ref={ref} type={type} role={role} tabIndex={-1} {...rest} onClick={(event) => {
    onClick?.(event);
    if (!keepOpen && !event.defaultPrevented) menu?.close("select");
  }} />;
});

export function MenuSeparator({ className }: { className?: string }) {
  return <div role="separator" className={className} />;
}

/* ------------------------------------------------------------------ submenu (Submenu.tsx) */

export { DESKTOP_CASCADE_QUERY, SUBMENU_CLOSE_DELAY, SUBMENU_OPEN_DELAY, SUBMENU_TRIANGLE_GRACE, Submenu, isInSubmenuTriangle } from "./Submenu.tsx";
