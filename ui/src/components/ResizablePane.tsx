import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { observeSidebarRange } from "./sidebar-range.ts";
import { saveLayout, type LayoutMode } from "../lib/layout.ts";

/**
 * rAF-throttled splitter updating a root CSS variable directly without React re-renders during drag.
 */
export function ResizablePane({
  cssVar,
  defaultWidth,
  minWidth = 200,
  maxWidth = 640,
  direction = "left",
  onCollapse,
  ariaLabel = "调整分栏宽度",
  persistMode,
  controls,
}: {
  cssVar: "--side-w" | "--bench-w";
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
  /** "left" means pane sits to the left of handle (dragging right widens it); "right" means pane sits to the right. */
  direction?: "left" | "right";
  onCollapse?: () => void;
  ariaLabel?: string;
  /** When set, the final width is remembered per mode in crane_layout_v1. */
  persistMode?: LayoutMode;
  /** id of the pane this handle resizes (aria-controls). */
  controls?: string;
}) {
  const handleRef = useRef<HTMLDivElement>(null);
  const sidebarLimit = useRef<number | null>(null);
  const [rangeMax, setRangeMax] = useState(maxWidth);
  const rafRef = useRef<number | null>(null);
  const currentRef = useRef<number>(defaultWidth);
  const cleanupRef = useRef<(() => void) | null>(null);
  const [dragging, setDragging] = useState(false);
  const [valueNow, setValueNow] = useState<number>(defaultWidth);

  useEffect(() => {
    const val = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar));
    if (Number.isFinite(val)) setValueNow(Math.round(val));
  }, [cssVar]);

  useLayoutEffect(() => {
    if (cssVar !== "--side-w" || !handleRef.current) return;
    return observeSidebarRange(handleRef.current, minWidth, maxWidth, (limit) => {
      sidebarLimit.current = limit;
      setRangeMax(limit);
    });
  }, [cssVar, minWidth, maxWidth]);

  const persist = (px: number) => {
    setValueNow(px);
    if (persistMode) saveLayout(persistMode, cssVar === "--side-w" ? { side: px } : { bench: px });
  };

  useEffect(() => () => cleanupRef.current?.(), []);

  const readCssWidth = () => {
    const val = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar));
    return Number.isFinite(val) ? val : defaultWidth;
  };

  const measureMax = (host?: HTMLElement | null) => {
    if (sidebarLimit.current !== null) return sidebarLimit.current;
    const workspace = host?.closest(".crane-workspace");
    const workspaceWidth = workspace?.getBoundingClientRect().width;
    const siblingVar = cssVar === "--side-w" ? "--bench-w" : "--side-w";
    let siblingWidth = 0;
    if (workspace) {
      const siblingSel = cssVar === "--side-w" ? ".crane-workbench" : ".crane-navigation";
      const siblingEl = workspace.querySelector<HTMLElement>(siblingSel);
      if (siblingEl) {
        const style = getComputedStyle(siblingEl);
        const visible = style.display !== "none" && style.visibility !== "hidden" && siblingEl.dataset.open !== "false";
        const inFlow = style.position !== "absolute" && style.position !== "fixed";
        if (visible && inFlow) {
          const measured = siblingEl.getBoundingClientRect().width;
          const fallback = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(siblingVar)) || 0;
          siblingWidth = measured > 0 ? measured : fallback;
        }
      }
    }
    return workspaceWidth
      ? Math.max(minWidth, Math.min(maxWidth, workspaceWidth - siblingWidth - 260))
      : maxWidth;
  };

  const applyWidth = (px: number, effectiveMax: number) => {
    const clamped = Math.max(minWidth, Math.min(effectiveMax, Math.round(px)));
    currentRef.current = clamped;
    setValueNow(clamped);
    document.documentElement.style.setProperty(cssVar, `${clamped}px`);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Primary button only: right-click / middle-click must not start a drag that never ends.
    if (e.button !== 0 || e.isPrimary === false) return;
    e.preventDefault();
    cleanupRef.current?.();
    const target = e.currentTarget;
    const pointerId = e.pointerId;
    try { target.setPointerCapture?.(pointerId); } catch {
      // Window listeners still handle the drag when the host cannot capture the pointer.
    }
    const startX = e.clientX;
    const requestedWidth = readCssWidth();
    const effectiveMax = measureMax(target);
    const startWidth = Math.min(requestedWidth, effectiveMax);
    let latestClientX = startX;
    currentRef.current = startWidth;
    document.documentElement.dataset.resizing = "true";
    setDragging(true);

    const cleanup = () => {
      cleanupRef.current = null;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      delete document.documentElement.dataset.resizing;
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", commitLatest);
      window.removeEventListener("keydown", onEsc, true);
      target.removeEventListener("lostpointercapture", onLost);
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
    };
    cleanupRef.current = cleanup;

    const flush = (clientX = latestClientX) => {
      const dx = clientX - startX;
      const raw = direction === "left" ? startWidth + dx : startWidth - dx;
      if (onCollapse && raw < minWidth - 52) {
        cleanup();
        onCollapse();
        return false;
      }
      applyWidth(raw, sidebarLimit.current ?? effectiveMax);
      return true;
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      latestClientX = ev.clientX;
      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          flush();
        });
      }
    };

    const cancel = () => {
      if (cleanupRef.current !== cleanup) return;
      cleanup();
      currentRef.current = startWidth;
      setValueNow(requestedWidth);
      document.documentElement.style.setProperty(cssVar, `${requestedWidth}px`);
    };
    const finish = (clientX = latestClientX) => {
      if (cleanupRef.current !== cleanup || !flush(clientX)) return;
      // A click or a drag back to the same visible edge must not save a temporary cap.
      if (requestedWidth > startWidth && currentRef.current === startWidth) return cancel();
      cleanup();
      persist(currentRef.current);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish(ev.clientX);
    };
    const onCancel = (ev: Event) => {
      if (ev.type === "pointercancel" && (ev as PointerEvent).pointerId !== pointerId) return;
      cancel();
    };
    // Esc while dragging restores the width the drag started from.
    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    };
    // Embedded webview / focus handoff can release pointer capture mid-drag; keep the latest width instead of snapping back.
    const commitLatest = () => finish();
    const onLost = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) commitLatest();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", commitLatest);
    window.addEventListener("keydown", onEsc, true);
    target.addEventListener("lostpointercapture", onLost);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 12;
    const effectiveMax = measureMax(e.currentTarget);
    const requested = readCssWidth();
    const cur = Math.min(requested, effectiveMax);
    const growKey = direction === "left" ? "ArrowRight" : "ArrowLeft";
    if (requested > cur && (e.key === growKey || e.key === "End")) {
      e.preventDefault();
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      applyWidth(cur + (direction === "left" ? -step : step), effectiveMax);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      applyWidth(cur + (direction === "left" ? step : -step), effectiveMax);
    } else if (e.key === "Home") {
      e.preventDefault();
      applyWidth(defaultWidth, effectiveMax);
    } else if (e.key === "End") {
      e.preventDefault();
      applyWidth(maxWidth, effectiveMax);
    } else if (e.key === "Enter" && onCollapse) {
      e.preventDefault();
      onCollapse();
      return;
    } else {
      return;
    }
    persist(currentRef.current);
  };

  return (
    <div
      ref={handleRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-controls={controls}
      data-dragging={dragging ? "true" : undefined}
      aria-valuenow={Math.min(valueNow, rangeMax)}
      aria-valuemin={minWidth}
      aria-valuemax={rangeMax}
      title="拖动调整宽度 · 双击恢复默认"
      tabIndex={0}
      onPointerDown={onPointerDown}
      onDoubleClick={(e) => {
        applyWidth(defaultWidth, measureMax(e.currentTarget));
        persist(currentRef.current);
      }}
      onKeyDown={onKeyDown}
      className="crane-resize-handle group relative z-20 -mx-1.5 w-3 shrink-0 cursor-col-resize select-none bg-transparent focus-visible:outline-none"
    >
      <div aria-hidden className="crane-resize-line" />
      <div aria-hidden className="crane-resize-grip" />
      {dragging && <span aria-hidden className="crane-resize-badge">{valueNow}px</span>}
    </div>
  );
}
