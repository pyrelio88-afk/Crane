import { useEffect, useRef } from "react";
import { holdOverlay } from "../../lib/overlay-sink.ts";

/*
 * The overlay primitives' shared layer stack (R2b-1, ADR-0009). Every open Popover, Menu, Submenu, Dialog and Sheet
 * registers one layer; the stack replaces the per-component document listeners that used to race each other
 * (D-05: two capture-phase Esc handlers both closed; some used capture, some did not):
 *   · Esc goes to the top layer only. A layer without `onDismiss` (the native <dialog>) lets the browser handle it.
 *   · An outside pointerdown dismisses layers from the top down until it reaches a layer that contains the target
 *     (or its trigger: the trigger's own click toggles, so a second click closes instead of close-then-reopen) or a
 *     modal layer (Dialog / Sheet own the clicks outside them: backdrop, scrim).
 *   · `occlude` layers are counted for the native Bot view occlusion guard (lib/overlay-sink.ts), once, here.
 */
export type DismissReason = "escape" | "outside";

interface LayerSpec {
  element: () => HTMLElement | null;
  trigger?: () => HTMLElement | null;
  /** Other controls that toggle this layer (their pointerdown is not "outside" either). */
  toggles?: () => Array<HTMLElement | null>;
  /** Called for Esc (when top) and outside pointerdown. Omit to leave both to the element (native dialog). */
  onDismiss?: (reason: DismissReason) => void;
  /** Modal layers stop outside dismissal from reaching layers beneath them. */
  modal?: boolean;
  /** false: outside pointerdown does not dismiss (Esc still does). */
  dismissOnOutside?: boolean;
  /** Esc from inside these targets belongs to them (e.g. a listbox inside a sheet). */
  escapeFrom?: (target: Element) => boolean;
  /** After Esc, focus goes back to the trigger (default true). */
  restoreFocus?: boolean;
  /** Counted for the native-view occlusion guard while active. */
  occlude?: boolean;
}

interface Entry { spec: { current: LayerSpec } }

const stack: Entry[] = [];

const inside = (node: Node | null, el: HTMLElement | null | undefined) => Boolean(node && el && el.contains(node));

function onPointerDown(event: PointerEvent) {
  const target = event.target as Node | null;
  if (!target) return;
  for (const entry of [...stack].reverse()) {
    const spec = entry.spec.current;
    if (inside(target, spec.element()) || inside(target, spec.trigger?.())) return;
    if (spec.toggles?.().some((el) => inside(target, el))) return;
    if (spec.modal) return;
    if (!spec.onDismiss || spec.dismissOnOutside === false) return;
    spec.onDismiss("outside");
  }
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.isComposing) return;
  const top = stack[stack.length - 1]?.spec.current;
  if (!top?.onDismiss) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target && top.escapeFrom?.(target)) return;
  event.preventDefault();
  event.stopPropagation();
  const el = top.element();
  const active = document.activeElement;
  const focusWasInside = !active || active === document.body || inside(active, el);
  top.onDismiss("escape");
  if (top.restoreFocus === false || !focusWasInside) return;
  const trigger = top.trigger?.();
  if (!trigger?.isConnected) return;
  trigger.focus();
  // The closing layer re-renders on the next commit; if that commit moved focus to <body>, hand it back once more.
  requestAnimationFrame(() => {
    const now = document.activeElement;
    if (trigger.isConnected && (!now || now === document.body)) trigger.focus();
  });
}

function listen(on: boolean) {
  if (on) {
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
  } else {
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
  }
}

/** Registers a layer while `active`. The spec is read live (no re-registration when callbacks change). */
export function useLayer(active: boolean, spec: LayerSpec): void {
  const ref = useRef(spec);
  ref.current = spec;
  const occlude = Boolean(spec.occlude);
  useEffect(() => {
    if (!active) return;
    const entry: Entry = { spec: ref };
    // A layer that contains already-open layers (a parent that registered after its child) sits beneath them.
    const el = spec.element();
    const firstChild = el ? stack.findIndex((other) => other.spec.current.element() !== el && inside(other.spec.current.element(), el)) : -1;
    if (firstChild >= 0) stack.splice(firstChild, 0, entry); else stack.push(entry);
    if (stack.length === 1) listen(true);
    const release = occlude ? holdOverlay() : null;
    return () => {
      release?.();
      const at = stack.indexOf(entry);
      if (at >= 0) stack.splice(at, 1);
      if (!stack.length) listen(false);
    };
  }, [active, occlude]);
}

/**
 * Whether the layer drawn by `element` is the top of the stack for focus purposes: no open layer above it lives
 * outside it. A layer nested inside it (a non-portalled menu in a drawer) keeps it on top; a layer outside it (a
 * Dialog portalled to <body>, a portalled menu) takes over. Tab traps follow this the way Esc follows the top layer
 * (R2b-1 review M-1: a drawer's document-level Tab trap used to swallow Tab inside a dialog opened from the drawer).
 */
export function isTopLayer(element: HTMLElement | null): boolean {
  if (!element) return false;
  const at = stack.findIndex((entry) => entry.spec.current.element() === element);
  if (at < 0) return false;
  return stack.slice(at + 1).every((entry) => {
    const other = entry.spec.current.element();
    return !other || inside(other, element);
  });
}

/** For tests and diagnostics: how many layers are open. */
export function openLayerCount(): number {
  return stack.length;
}

/* ------------------------------------------------------------------ return-focus fallback (BU-04, R2-03b) */

/*
 * A dialog opened from a menu item captures no opener: the item unmounts with its menu before the dialog mounts, so
 * focus sits on <body>. A dialog whose opener leaves the page while it is open (the row a confirmed 删除… removes)
 * loses its return target too. The control that started it notes where focus should go instead; the next Dialog to
 * open takes the note and uses it whenever its own opener is gone. A note nobody takes lapses after NOTE_LIFETIME
 * (a lazily loaded dialog that arrives later finds focus already handed back to the trigger by its menu).
 */
type FocusTarget = () => HTMLElement | null;
const NOTE_LIFETIME = 1000;
let note: { target: FocusTarget; timer: ReturnType<typeof setTimeout>; fresh: boolean } | null = null;

/**
 * Notes where focus should return if the dialog this action opens has no live opener. `weak`: keep a note made
 * earlier in the same task (the menu item's own action is more specific than the menu's trigger).
 * Edge (review N-8): every menu selection leaves a weak note, which lives NOTE_LIFETIME; a Dialog opened by something
 * else within that second may take it. Harmless: a Dialog uses the note only when its own opener is gone.
 */
export function noteReturnFocus(target: FocusTarget, { weak = false }: { weak?: boolean } = {}): void {
  if (note?.fresh && weak) return;
  if (note) clearTimeout(note.timer);
  const timer = setTimeout(() => { if (note?.timer === timer) note = null; }, NOTE_LIFETIME);
  const current = { target, timer, fresh: true };
  note = current;
  queueMicrotask(() => { current.fresh = false; });
}

/** Takes (and clears) the pending note; a Dialog calls it once as it opens. */
export function takeReturnFocus(): FocusTarget | null {
  if (!note) return null;
  clearTimeout(note.timer);
  const { target } = note;
  note = null;
  return target;
}

/* ------------------------------------------------------------------ focus helpers (Dialog, Sheet) */

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export function focusables(container: HTMLElement | null): HTMLElement[] {
  return [...(container?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => {
    if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") return false;
    return typeof window === "undefined" || window.getComputedStyle(el).visibility !== "hidden";
  });
}

/** Keeps Tab / Shift+Tab inside `container` (wraps at both ends). */
export function trapTab(event: KeyboardEvent, container: HTMLElement | null): void {
  if (event.key !== "Tab" || !container) return;
  const list = focusables(container);
  if (!list.length) {
    event.preventDefault();
    container.focus();
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  const current = document.activeElement as HTMLElement | null;
  const outside = !current || !container.contains(current);
  if (event.shiftKey ? outside || current === first : outside || current === last) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}
