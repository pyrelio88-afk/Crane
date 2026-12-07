import React, { forwardRef, useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { focusables, useLayer, type DismissReason } from "./layer.ts";
import { placeFloating } from "./place.ts";

/*
 * Popover (R2b-1, ADR-0009): the one floating-panel primitive. It owns what every hand-written popover used to
 * repeat (D-05, D-06, D-07): dismissal (Esc → back to the trigger; outside pointerdown; the trigger's own click
 * toggles), viewport placement, initial focus, and the native-view occlusion count. Menu builds on it.
 *
 * Placement: with `placement` the panel is `position: fixed` next to the trigger (or a pointer point for a context
 * menu), flipped and clamped inside the viewport, and re-placed when it or the window resizes, or when a column
 * scrolls under a trigger-anchored panel (review S-1: it follows the trigger rather than closing, as the old
 * ProjectSidebar row menu did). Without it the panel stays where CSS puts it (inside the trigger's relative wrapper): the anchored composer / toolbar popovers.
 * Look stays with the caller's class (`className`); the primitive adds no default appearance.
 */
export interface Placement {
  align?: "start" | "end";
  gap?: number;
  margin?: number;
  /** Moves the aligned edge inward by this many px (start: rightward, end: leftward). */
  alignOffset?: number;
  /** A pointer point (context menu); the trigger's rect otherwise. */
  at?: { x: number; y: number } | null;
}

export interface PopoverProps extends Omit<React.HTMLAttributes<HTMLElement>, "role"> {
  open: boolean;
  onClose: (reason: DismissReason) => void;
  triggerRef?: RefObject<HTMLElement | null>;
  /** Other controls that also toggle it (a split button's main half): pressing them is not an outside press. */
  toggleRefs?: ReadonlyArray<RefObject<HTMLElement | null>>;
  placement?: Placement;
  role?: "dialog" | "menu" | "group" | "region" | "listbox";
  /** Where focus goes when it opens: the first focusable (or [data-autofocus]), the panel itself, or nowhere. */
  initialFocus?: "first" | "self" | "none";
  /** false: an outside pointerdown leaves it open (Esc still closes). */
  dismissOnOutside?: boolean;
  as?: "div" | "section";
  children?: React.ReactNode;
}

function assignRef<T>(ref: React.ForwardedRef<T>, value: T) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

export const Popover = forwardRef<HTMLElement, PopoverProps>(function Popover(
  { open, onClose, triggerRef, toggleRefs, placement, role, initialFocus = "none", dismissOnOutside = true, as = "div", children, ...rest },
  forwarded,
) {
  const ref = useRef<HTMLElement | null>(null);
  const setRef = useCallback((node: HTMLElement | null) => { ref.current = node; assignRef(forwarded, node); }, [forwarded]);
  const close = useRef(onClose);
  close.current = onClose;
  useLayer(open, {
    element: () => ref.current,
    trigger: () => triggerRef?.current ?? null,
    toggles: () => (toggleRefs ?? []).map((toggle) => toggle.current),
    onDismiss: (reason) => close.current(reason),
    dismissOnOutside,
    occlude: true,
  });

  const placeKey = placement ? `${placement.align ?? ""}|${placement.gap ?? ""}|${placement.margin ?? ""}|${placement.alignOffset ?? ""}|${placement.at?.x ?? ""},${placement.at?.y ?? ""}` : null;
  const placementRef = useRef(placement);
  placementRef.current = placement;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el || placeKey === null) return;
    const place = () => {
      const current = placementRef.current;
      if (!current) return;
      const rect = triggerRef?.current?.isConnected ? triggerRef.current.getBoundingClientRect() : null;
      const anchor = current.at ?? (rect && (rect.width > 0 || rect.height > 0) ? rect : el.parentElement?.getBoundingClientRect());
      if (anchor) placeFloating(el, anchor, current);
    };
    place();
    // A column that scrolls under a trigger-anchored panel carries the trigger away: follow it (review S-1, the old
    // ProjectSidebar positionRowMenu did). A scroll inside the panel itself moves nothing. A pointer-anchored context
    // menu (`at`) keeps its viewport point.
    const onScroll = (event: Event) => {
      if (placementRef.current?.at) return;
      if (event.target instanceof Node && el.contains(event.target)) return;
      place();
    };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", onScroll, true);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(el);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
      observer?.disconnect();
    };
  }, [open, placeKey, triggerRef]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el || initialFocus === "none") return;
    if (initialFocus === "self") { el.focus({ preventScroll: true }); return; }
    const target = el.querySelector<HTMLElement>("[data-autofocus]") ?? focusables(el)[0] ?? el;
    target.focus({ preventScroll: true });
  }, [open, initialFocus]);

  if (!open) return null;
  const Tag = as;
  return <Tag ref={setRef} role={role} data-popover="" data-floating={placement ? "fixed" : undefined}
    tabIndex={initialFocus === "self" ? -1 : undefined} {...rest}>{children}</Tag>;
});
