import { useEffect, useRef, useState, type RefObject } from "react";
import { afterVisualExit } from "../../lib/visual-exit.ts";
import { prefersReducedMotion, useMediaQuery } from "../../lib/use-media-query.ts";
import { focusables, isTopLayer, trapTab, useLayer } from "./layer.ts";

/*
 * Sheet / Drawer (R2b-1, ADR-0009; replaces lib/use-drawer-layer.ts and the panels' `dialogRole` flag, D-01②/D-07).
 * A side pane (the 420 px left column drawer, the right workbench) stays the caller's own <aside> with its layout
 * classes; `useSheet` gives it the drawer behaviour:
 *   · `mounted` / `openAttr`: stays mounted through the same-side exit transition and reverses mid-flight when
 *     reopened (no wait under prefers-reduced-motion);
 *   · while open and modal (the viewport matches `modalWhen`, and `enabled`): `sheetProps` make the pane a modal dialog (role, aria-modal,
 *     tabIndex), the background named by `inert` becomes inert, focus moves in (retrying while the enter transition
 *     still hides it), Tab wraps while the drawer is the top layer, Esc closes (as the top layer of the overlay stack; a listbox inside keeps its own
 *     Esc), focus returns to what opened it or to `triggerId`, and the pane counts for the native-view occlusion guard.
 */
export interface SheetProps {
  role?: "dialog";
  "aria-modal"?: true;
  tabIndex?: -1;
}

interface UseSheetOptions {
  open: boolean;
  /** Media query under which the pane is a modal drawer (lib/layout.ts DRAWER_QUERY / BENCH_DRAWER_QUERY). */
  modalWhen: string;
  /** Extra condition for being modal (e.g. only while this stage is the front one). Default true. */
  enabled?: boolean;
  panelRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** Fallback focus target on close (the toolbar button that toggles the pane). */
  triggerId?: string;
  /** Background made inert while modal. */
  inert?: string[];
}

export function useSheet({ open, modalWhen, enabled = true, panelRef, onClose, triggerId, inert = [".crane-main"] }: UseSheetOptions) {
  const { mounted, openAttr } = useReversibleMount(open, panelRef);
  const modal = useMediaQuery(modalWhen) && enabled;
  const active = open && modal;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useLayer(active, {
    element: () => panelRef.current,
    trigger: () => (triggerId ? document.getElementById(triggerId) : null),
    onDismiss: (reason) => { if (reason === "escape") onCloseRef.current(); },
    modal: true,
    dismissOnOutside: false,
    escapeFrom: (target) => Boolean(panelRef.current?.contains(target) && target.closest('[role="listbox"]')),
    restoreFocus: false,
    occlude: true,
  });
  useModalFocus(active, panelRef, triggerId, inert);
  const sheetProps: SheetProps = active ? { role: "dialog", "aria-modal": true, tabIndex: -1 } : {};
  return { mounted, openAttr, sheetProps, modal };
}

/** Keeps the pane mounted just long enough for its exit transition; reopening mid-flight reverses it. */
function useReversibleMount(open: boolean, panelRef: RefObject<HTMLElement | null>) {
  const [mounted, setMounted] = useState(open);
  const [openAttr, setOpenAttr] = useState<"true" | "false">(open ? "true" : "false");
  const latestOpenRef = useRef(open);
  latestOpenRef.current = open;

  useEffect(() => {
    if (open) {
      setMounted(true);
      setOpenAttr("true");
      return;
    }
    if (!mounted) return;
    setOpenAttr("false");
    const el = panelRef.current;
    if (prefersReducedMotion() || !el || typeof el.getAnimations !== "function") {
      setMounted(false);
      return;
    }
    let cancelExit: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      if (latestOpenRef.current) return;
      cancelExit = afterVisualExit(el, () => {
        if (!latestOpenRef.current) setMounted(false);
      });
    });
    return () => {
      cancelExit?.();
      cancelAnimationFrame(frame);
    };
  }, [open, mounted, panelRef]);

  return { mounted, openAttr };
}

/** Inert background, focus in (with retries), Tab trap, and focus back out when the modal sheet closes. */
function useModalFocus(active: boolean, panelRef: RefObject<HTMLElement | null>, triggerId: string | undefined, inert: string[]) {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasActiveRef = useRef(false);
  const inertKey = inert.join(",");

  useEffect(() => {
    if (!active) {
      if (!wasActiveRef.current) return;
      wasActiveRef.current = false;
      const container = panelRef.current;
      const activeEl = document.activeElement as HTMLElement | null;
      const shouldRestore = !activeEl || activeEl === document.body || Boolean(container?.contains(activeEl));
      // Back to whatever opened the drawer (e.g. 「Bot 详情」), falling back to the drawer's toolbar trigger.
      const byId = triggerId ? document.getElementById(triggerId) : null;
      const prev = previousFocusRef.current;
      const prevUsable = Boolean(prev?.isConnected && prev !== document.body && !container?.contains(prev) && !prev.hasAttribute("disabled"));
      const target = (prevUsable ? prev : byId?.isConnected ? byId : null) as HTMLElement | null;
      previousFocusRef.current = null;
      if (shouldRestore && target && !target.hasAttribute("disabled")) queueMicrotask(() => target.focus());
      return;
    }

    wasActiveRef.current = true;
    if (!previousFocusRef.current && document.activeElement instanceof HTMLElement) previousFocusRef.current = document.activeElement;

    const container = panelRef.current;
    const inertTargets: HTMLElement[] = [];
    for (const sel of inertKey.split(",").filter(Boolean)) {
      document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
        if (container && (container === el || container.contains(el) || el.contains(container))) return;
        if (!el.inert) {
          el.inert = true;
          inertTargets.push(el);
        }
      });
    }

    // The drawer can still be visibility:hidden for a frame or two while its enter transition starts, and focusing a
    // hidden element silently fails: keep trying for a short while until focus lands inside.
    let frame = 0;
    let tries = 0;
    const schedule = (fn: () => void) => (typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(fn)
      : (setTimeout(fn, 16) as unknown as number));
    const moveFocusIn = () => {
      const box = panelRef.current;
      if (box && !box.contains(document.activeElement)) (focusables(box)[0] ?? box).focus();
      if (box && box.contains(document.activeElement)) return;
      if (++tries < 30) frame = schedule(moveFocusIn);
    };
    frame = schedule(moveFocusIn);

    // Tab belongs to the top layer, like Esc (review M-1): a dialog or menu portalled out of the drawer traps its own.
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopLayer(panelRef.current)) return;
      trapTab(event, panelRef.current);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      else clearTimeout(frame);
      document.removeEventListener("keydown", onKeyDown, true);
      for (const el of inertTargets) el.inert = false;
    };
  }, [active, panelRef, triggerId, inertKey]);
}
