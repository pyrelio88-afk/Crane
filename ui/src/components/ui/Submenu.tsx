import React, { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "../Icons.tsx";
import { useMediaQuery } from "../../lib/use-media-query.ts";
import { useLayer } from "./layer.ts";
import { MenuContext, SubmenuGroupContext, createSubmenuGroup, ownItems, rove, type SubmenuHandle } from "./menu-core.ts";

/*
 * Submenu (R2b-1; pointer intent tightened in the 0.10.1 icons round). Desktop (DESKTOP_CASCADE_QUERY):
 *   · opens SUBMENU_OPEN_DELAY after the pointer rests on its trigger (a sweep across the menu opens nothing);
 *   · closes SUBMENU_CLOSE_DELAY after the pointer leaves trigger and panel for anywhere outside the safe triangle;
 *   · safe triangle: from where the pointer left the trigger to the panel's near edge. Moving through it keeps the
 *     submenu open; a pointer that stops inside it (resting on a sibling item) closes it after SUBMENU_TRIANGLE_GRACE;
 *   · one open submenu per menu level: a sibling waits while this one is held by the triangle, and opening a sibling
 *     closes this one.
 * Keyboard: → opens and focuses the first item, ← / Esc close back to the trigger, Tab closes the whole menu. A
 * keyboard-opened submenu ignores the pointer until the pointer enters the trigger or panel. Touch / narrow screens
 * expand it inline (or run `onCompactClick`); touch pointer events never start the hover timers.
 */
export const DESKTOP_CASCADE_QUERY = "(hover: hover) and (pointer: fine) and (min-width: 761px)";
export const SUBMENU_OPEN_DELAY = 180;
export const SUBMENU_CLOSE_DELAY = 250;
export const SUBMENU_TRIANGLE_GRACE = 600;

interface Point { x: number; y: number }
type Timer = ReturnType<typeof setTimeout> | undefined;

/** Is `point` inside the triangle from `origin` (where the pointer left the trigger) to the submenu's near edge? */
export function isInSubmenuTriangle(point: Point, origin: Point, edge: { x: number; top: number; bottom: number }): boolean {
  const distance = edge.x - origin.x;
  if (Math.abs(distance) < 1) return false;
  const ratio = (point.x - origin.x) / distance;
  if (ratio < 0 || ratio > 1) return false;
  const top = origin.y + (edge.top - origin.y) * ratio;
  const bottom = origin.y + (edge.bottom - origin.y) * ratio;
  return point.y >= top && point.y <= bottom;
}

export function Submenu({ label, icon, className, menuClassName, children, onCompactClick }: {
  label: string;
  icon?: React.ReactNode;
  /** Class of the trigger item (the parent menu's item look). */
  className?: string;
  /** Extra class on the submenu panel. */
  menuClassName?: string;
  children: React.ReactNode;
  onCompactClick?: () => void;
}) {
  const desktop = useMediaQuery(DESKTOP_CASCADE_QUERY);
  const parentMenu = useContext(MenuContext);
  const group = useContext(SubmenuGroupContext);
  const childGroup = useRef(createSubmenuGroup()).current;
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const openTimer = useRef<Timer>(undefined);
  const closeTimer = useRef<Timer>(undefined);
  const holdTimer = useRef<Timer>(undefined);
  const lastTriggerPoint = useRef<Point | null>(null);
  const triangleOrigin = useRef<Point | null>(null);
  const keyboardOpen = useRef(false);
  const closeRef = useRef<() => void>(() => {});
  const handle = useRef<SubmenuHandle>({ close: () => closeRef.current(), holding: () => holdTimer.current !== undefined }).current;

  const cancelOpen = () => { clearTimeout(openTimer.current); openTimer.current = undefined; };
  const cancelClose = () => { clearTimeout(closeTimer.current); closeTimer.current = undefined; };
  const endHold = () => { clearTimeout(holdTimer.current); holdTimer.current = undefined; };
  function close() {
    cancelOpen();
    cancelClose();
    endHold();
    triangleOrigin.current = null;
    keyboardOpen.current = false;
    if (group?.active.current === handle) group.active.current = null;
    setOpen(false);
  }
  closeRef.current = close;
  function scheduleClose() {
    if (!keyboardOpen.current && closeTimer.current === undefined) closeTimer.current = setTimeout(close, SUBMENU_CLOSE_DELAY);
  }
  function passesThroughTriangle(point: Point) {
    const origin = triangleOrigin.current;
    const bounds = submenu.current?.getBoundingClientRect();
    const anchor = trigger.current?.getBoundingClientRect();
    if (!origin || !bounds || !anchor) return false;
    return isInSubmenuTriangle(point, origin, { x: bounds.left >= anchor.right ? bounds.left : bounds.right, top: bounds.top - 6, bottom: bounds.bottom + 6 });
  }
  /** Where the mouse is now decides: inside trigger / panel holds, the triangle holds for a grace period, else close. */
  function track(point: Point, target: Node | null) {
    if (target && (trigger.current?.contains(target) || submenu.current?.contains(target))) { cancelClose(); endHold(); return; }
    if (passesThroughTriangle(point)) {
      cancelClose();
      endHold();
      if (!keyboardOpen.current) holdTimer.current = setTimeout(close, SUBMENU_TRIANGLE_GRACE);
      return;
    }
    endHold();
    scheduleClose();
  }
  function reveal(focus: boolean) {
    cancelOpen();
    cancelClose();
    endHold();
    triangleOrigin.current = null;
    keyboardOpen.current = focus;
    const sibling = group?.active.current;
    if (sibling && sibling !== handle) sibling.close();
    if (group) group.active.current = handle;
    if (open && focus) ownItems(submenu.current)[0]?.focus();
    setOpen(true);
  }
  /** The open timer: a sibling still held by its triangle gets to finish first (the pointer may be heading there). */
  function tryOpen() {
    openTimer.current = undefined;
    const sibling = group?.active.current;
    if (sibling && sibling !== handle && sibling.holding()) { openTimer.current = setTimeout(tryOpen, SUBMENU_OPEN_DELAY); return; }
    reveal(false);
  }

  useEffect(() => () => {
    cancelOpen(); cancelClose(); endHold();
    if (group?.active.current === handle) group.active.current = null;
  }, []);
  // Its own layer: Esc closes only the submenu (focus back on its trigger); a click elsewhere in the parent closes it.
  useLayer(open, { element: () => submenu.current, trigger: () => trigger.current, onDismiss: close, occlude: desktop });

  useLayoutEffect(() => {
    const menu = submenu.current;
    if (!open || !menu) return;
    const position = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor || !desktop) return;
      const { width, height } = menu.getBoundingClientRect();
      const margin = 8;
      const sideHost = trigger.current?.closest('[role="menu"]')?.getBoundingClientRect() ?? anchor;
      const right = sideHost.right + 4;
      const left = sideHost.left - width - 4;
      const x = right + width <= window.innerWidth - margin || left < margin ? right : left;
      menu.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - width - margin))}px`;
      menu.style.top = `${Math.max(margin, Math.min(anchor.top, window.innerHeight - height - margin))}px`;
    };
    if (desktop && typeof menu.showPopover === "function") {
      menu.setAttribute("popover", "manual");
      menu.showPopover();
    }
    position();
    if (keyboardOpen.current) ownItems(menu)[0]?.focus({ preventScroll: true });
    window.addEventListener("resize", position);
    // Content that grows after opening (a lazily listed project) is re-clamped inside the window.
    const observer = desktop && typeof ResizeObserver === "function" ? new ResizeObserver(position) : null;
    observer?.observe(menu);
    return () => {
      window.removeEventListener("resize", position);
      observer?.disconnect();
      if (desktop && typeof menu.hidePopover === "function" && menu.matches?.(":popover-open")) menu.hidePopover();
    };
  }, [desktop, open]);

  useEffect(() => {
    if (!open || !desktop) return;
    const followPointer = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      track({ x: event.clientX, y: event.clientY }, event.target as Node);
    };
    document.addEventListener("pointermove", followPointer, true);
    return () => document.removeEventListener("pointermove", followPointer, true);
  }, [desktop, open]);

  const cascades = desktop || !onCompactClick;
  return <div className="crane-ui-submenu-host" data-submenu-open={open || undefined} onBlur={(event) => {
    if (keyboardOpen.current && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close();
  }}>
    <button ref={trigger} type="button" role="menuitem" tabIndex={-1} className={className} aria-haspopup={cascades ? "menu" : undefined}
      aria-expanded={cascades ? open : undefined} aria-controls={open ? menuId : undefined}
      onClick={(event) => {
        if (!desktop && onCompactClick) { onCompactClick(); return; }
        if (open && event.detail !== 0) close();
        else reveal(event.detail === 0);
      }}
      onPointerEnter={(event) => {
        if (!desktop || event.pointerType !== "mouse") return;
        keyboardOpen.current = false;
        triangleOrigin.current = null;
        lastTriggerPoint.current = { x: event.clientX, y: event.clientY };
        cancelClose();
        endHold();
        if (!open && openTimer.current === undefined) openTimer.current = setTimeout(tryOpen, SUBMENU_OPEN_DELAY);
      }}
      onPointerMove={(event) => { lastTriggerPoint.current = { x: event.clientX, y: event.clientY }; }}
      onPointerLeave={(event) => {
        cancelOpen();
        if (!desktop || !open || event.pointerType !== "mouse") return;
        triangleOrigin.current = lastTriggerPoint.current;
        track({ x: event.clientX, y: event.clientY }, null);
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight" || (!desktop && onCompactClick)) return;
        event.preventDefault();
        event.stopPropagation();
        reveal(true);
      }}>
      {icon}<span className="min-w-0 flex-1 truncate">{label}</span><ChevronRight aria-hidden />
    </button>
    {open && <div ref={submenu} id={menuId} role="menu" aria-label={label}
      className={`crane-ui-submenu${menuClassName ? ` ${menuClassName}` : ""}`} data-desktop={desktop}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") keyboardOpen.current = false;
        cancelClose();
        endHold();
      }}
      onPointerLeave={(event) => {
        // A finger lifting off the panel is not the pointer leaving it (touch screens with a fine pointer too).
        if (!desktop || event.pointerType !== "mouse") return;
        triangleOrigin.current = null;
        endHold();
        scheduleClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          event.stopPropagation();
          close();
          trigger.current?.focus();
          return;
        }
        // Tab leaves the menu altogether: close the whole menu, not just this submenu (review N-1).
        if (event.key === "Tab") {
          close();
          parentMenu?.close("tab");
          return;
        }
        rove(event, ownItems(submenu.current));
      }}>
      <SubmenuGroupContext.Provider value={childGroup}>{children}</SubmenuGroupContext.Provider>
    </div>}
  </div>;
}
