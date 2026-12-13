import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "../Icons.tsx";
import { afterVisualExit } from "../../lib/visual-exit.ts";
import { IconButton } from "./Button.tsx";
import { takeReturnFocus, trapTab, useLayer } from "./layer.ts";

function pointerOutsideDialog(e: React.PointerEvent<HTMLDialogElement>, dlg: HTMLDialogElement): boolean {
  const r = dlg.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

let cachedDisplayTransition: boolean | undefined;
function canTransitionDisplay(): boolean {
  if (cachedDisplayTransition !== undefined) return cachedDisplayTransition;
  if (typeof window === "undefined" || !window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    cachedDisplayTransition = false;
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  cachedDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return cachedDisplayTransition;
}

interface ReturnFocus { opener: HTMLElement | null; fallback: (() => HTMLElement | null) | null }

const usable = (el: HTMLElement | null | undefined): el is HTMLElement => Boolean(el?.isConnected && !el.hasAttribute("disabled"));

/**
 * Back to the opener when focus would otherwise be lost (inside the closing dialog, or on <body>). When the opener is
 * gone (a menu item that unmounted with its menu, a row the dialog deleted), the fallback noted by whoever opened it
 * (layer.ts noteReturnFocus: the menu's trigger, the neighbouring row) takes focus instead (BU-04, R2-03b).
 */
function restoreFocus(dlg: HTMLDialogElement, back: ReturnFocus) {
  const active = document.activeElement;
  if (active && active !== document.body && !dlg.contains(active)) return;
  queueMicrotask(() => {
    const now = document.activeElement;
    if (now && now !== document.body && !dlg.contains(now)) return;
    const target = usable(back.opener) ? back.opener : back.fallback?.();
    if (usable(target)) target.focus({ preventScroll: true });
  });
}

function supportsTopLayerExit(): boolean {
  return typeof window !== "undefined" && Boolean(window.CSS?.supports?.("overlay", "auto")) && canTransitionDisplay();
}

/**
 * Dialog (R2b-1, ADR-0009; formerly components/CraneDialog.tsx): the one centred modal. A native
 * `<dialog closedby="any">` opened with showModal() (top layer, inert background, Esc → `cancel`), with smooth
 * discrete entry & exit motion (none under prefers-reduced-motion, tokens.css). On top of the native behaviour:
 *   · it is a modal layer in the overlay stack (components/ui/layer.ts), so a popover beneath never takes its Esc or
 *     reacts to clicks inside it;
 *   · Tab / Shift+Tab wrap inside it;
 *   · closing hands focus back to what had it when the dialog opened (if that still exists and focus is not
 *     already somewhere else), else to the fallback its opener noted (layer.ts noteReturnFocus);
 *   · it renders into <body> through a portal, so a folded or hidden host never hides it (BU-01);
 *   · `trackOverlay` counts it for the native Bot view occlusion guard (dialogs opened through store.setModal are
 *     already counted there).
 */
export function Dialog({
  open,
  onClose,
  title,
  maxWidth = "max-w-4xl",
  trackOverlay = false,
  dismissible = true,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  maxWidth?: string;
  /** Local dialogs (not opened via setModal) count themselves so native Bot views get occluded. */
  trackOverlay?: boolean;
  /** Non-cancellable operations must not offer an enabled dismiss action. */
  dismissible?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutsideRef = useRef(false);
  const [rendered, setRendered] = useState(open);
  const titleId = useId();
  const returnFocus = useRef<ReturnFocus>({ opener: null, fallback: null });
  useLayer(open || rendered, { element: () => ref.current, modal: true, occlude: trackOverlay });

  useEffect(() => {
    if (open) setRendered(true);
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;

    if (open) {
      setRendered(true);
      dlg.removeAttribute("data-closing");
      if (!dlg.open) {
        const opener = document.activeElement;
        returnFocus.current = {
          opener: opener instanceof HTMLElement && opener !== document.body && !dlg.contains(opener) ? opener : null,
          fallback: takeReturnFocus(),
        };
        try {
          if (typeof dlg.showModal === "function") dlg.showModal();
          else dlg.setAttribute("open", "");
        } catch {
          dlg.setAttribute("open", "");
        }
        // showModal() focuses the first focusable node (the header close button), which swallows a
        // React `autoFocus` on the dialog's field: typing then went nowhere and Space closed the dialog.
        // Prefer an explicit [data-autofocus]; else, when the body *starts* with a text field (palette,
        // rename, new-group forms), focus that field. Other dialogs keep the native first-focus.
        const first = dlg.querySelector<HTMLElement>("[data-dialog-body] :is(input:not([type=hidden]), textarea, select, button, a[href], [tabindex]:not([tabindex='-1'])):not([disabled])");
        const isTextField = first instanceof HTMLTextAreaElement
          || (first instanceof HTMLInputElement && !["checkbox", "radio", "range", "button", "submit", "file", "color"].includes(first.type) && !first.readOnly);
        const preferred = dlg.querySelector<HTMLElement>("[data-autofocus]") ?? (isTextField ? first : null);
        preferred?.focus({ preventScroll: true });
      }
      return;
    }

    if (!rendered) return;
    const back = returnFocus.current;
    returnFocus.current = { opener: null, fallback: null };

    const finalizeClose = () => {
      dlg.removeAttribute("data-closing");
      if (dlg.open) {
        try {
          if (typeof dlg.close === "function") dlg.close();
          else dlg.removeAttribute("open");
        } catch {
          dlg.removeAttribute("open");
        }
      }
      restoreFocus(dlg, back);
      setRendered(false);
    };

    if (!dlg.open) {
      restoreFocus(dlg, back);
      setRendered(false);
      return;
    }

    const canNativeTopLayer = supportsTopLayerExit();
    if (canNativeTopLayer) {
      dlg.setAttribute("data-closing", "");
      try {
        if (typeof dlg.close === "function") dlg.close();
        else dlg.removeAttribute("open");
      } catch {
        dlg.removeAttribute("open");
      }
      restoreFocus(dlg, back);
      return afterVisualExit(dlg, () => {
        dlg.removeAttribute("data-closing");
        setRendered(false);
      }, true);
    }

    dlg.setAttribute("data-closing", "");
    return afterVisualExit(dlg, finalizeClose, true);
  }, [open, rendered]);

  if (!open && !rendered) return null;

  // Portalled to <body> (BU-01): a dialog whose React host sits in a folded ([hidden]) slot still opened modally,
  // made the whole page inert and drew nothing (0×0). React events still bubble through the host's tree.
  return createPortal(
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      // React 19 passes custom attributes like closedby directly onto <dialog>
      {...({ closedby: dismissible ? "any" : "none" } as Record<string, string>)}
      onCancel={(e) => {
        // A file picker also bubbles cancel. Only the dialog's own event dismisses it.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        if (dismissible) onClose();
      }}
      onClose={() => {
        if (open && dismissible && !ref.current?.open) onClose();
      }}
      onKeyDown={(e) => trapTab(e.nativeEvent, ref.current)}
      onPointerDown={(e) => {
        const dlg = ref.current;
        pressedOutsideRef.current = dlg ? pointerOutsideDialog(e, dlg) : false;
      }}
      onPointerUp={(e) => {
        const dlg = ref.current;
        if (dismissible && dlg && pressedOutsideRef.current && pointerOutsideDialog(e, dlg)) {
          pressedOutsideRef.current = false;
          onClose();
        }
      }}
      className={`w-[min(94vw,980px)] ${maxWidth} overflow-hidden text-[var(--fg)]`}
    >
      <div className="flex max-h-[85vh] flex-col">
        <div className="flex items-start justify-between gap-4 px-7 pt-6 pb-3">
          <div className="min-w-0">
            <h1 id={titleId} className="m-0 text-[18px] font-semibold leading-snug tracking-[-0.015em] text-[var(--fg)]">
              {title}
            </h1>
          </div>
          <IconButton
            disabled={!dismissible}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="-mr-1 -mt-0.5 shrink-0 p-0 text-[var(--fg-2)]"
          >
            <X />
          </IconButton>
        </div>
        <div data-dialog-body className="flex-1 overflow-y-auto overscroll-contain px-7 py-6">{children}</div>
      </div>
    </dialog>,
    document.body,
  );
}
