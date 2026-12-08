/**
 * UX batch 1 · 长对话流畅度: a Code thread draws only its newest rows; older ones come in a page at a time from a
 * 「显示更早的 N 条」 button. A thread with thousands of tool calls no longer mounts thousands of rows (React work,
 * DOM nodes and memory grow with what is on screen, not with the whole history). Jumping to an older event
 * (search, locate) widens the window so the target is drawn and stays drawn.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export const THREAD_WINDOW = 150;

/** First index to draw out of `total` rows when at most `limit` are drawn. */
export function windowStart(total: number, limit: number): number {
  return Math.max(0, total - limit);
}

export function useThreadWindow<T extends { id: number }>(
  threadKey: string,
  rows: T[],
  scrollRef: RefObject<HTMLElement | null>,
  locateEventId?: string | number | null,
) {
  const [state, setState] = useState({ threadKey, limit: THREAD_WINDOW });
  let limit = state.threadKey === threadKey ? state.limit : THREAD_WINDOW;
  const target = locateEventId == null ? -1 : rows.findIndex((row) => String(row.id) === String(locateEventId));
  if (target >= 0 && rows.length - target > limit) limit = rows.length - target;
  if (state.threadKey !== threadKey || state.limit !== limit) setState({ threadKey, limit });
  let start = windowStart(rows.length, limit);
  // While the user reads further up, new rows at the bottom must not push the top row out (the text would jump).
  // Only the user's own scrolling counts as reading. While the timeline still arrives page by page, Crane itself moves
  // the box (first paint at the top, scroll memory, stick-to-bottom); pinning on those scrolls mounted the whole
  // history in a real browser (found by e2e). A scroll is the user's after a wheel, touch, key or pointer press in the box.
  const reading = useRef(false);
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    reading.current = false;
    let byUser = false;
    const intent = () => { byUser = true; };
    const onScroll = () => {
      const away = box.scrollHeight - box.clientHeight - box.scrollTop > 24;
      if (!away) reading.current = false;
      else if (byUser) reading.current = true;
    };
    const kinds = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    for (const kind of kinds) box.addEventListener(kind, intent, { passive: true });
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      for (const kind of kinds) box.removeEventListener(kind, intent);
      box.removeEventListener("scroll", onScroll);
    };
  }, [scrollRef, threadKey]);
  const last = useRef({ threadKey, start });
  if (reading.current && last.current.threadKey === threadKey && last.current.start < start) start = last.current.start;
  last.current = { threadKey, start };
  // Keep the row the user was looking at where it was when older rows are added above it. Rows above draw at a
  // placeholder height first and settle over the next frames (content-visibility), so the row itself is the anchor,
  // not the distance from the bottom, and it is held until the rows settle or the user scrolls (found by e2e).
  const anchor = useRef<{ el: Element; top: number } | null>(null);
  useLayoutEffect(() => {
    const box = scrollRef.current;
    const held = anchor.current;
    if (!box || !held) return;
    const keep = () => {
      if (!held.el.isConnected) return;
      const drift = held.el.getBoundingClientRect().top - box.getBoundingClientRect().top - held.top;
      if (Math.abs(drift) >= 1) box.scrollTop += drift;
    };
    keep();
    if (typeof ResizeObserver === "undefined" || !held.el.parentElement) { anchor.current = null; return; }
    const observer = new ResizeObserver(keep);
    observer.observe(held.el.parentElement);
    const release = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const kind of ["wheel", "touchstart", "keydown", "pointerdown"]) box.removeEventListener(kind, release);
      if (anchor.current === held) anchor.current = null;
    };
    const timer = setTimeout(release, 1500);
    for (const kind of ["wheel", "touchstart", "keydown", "pointerdown"]) box.addEventListener(kind, release, { passive: true });
    return release;
  }, [start, scrollRef]);
  const showEarlier = useCallback(() => {
    const box = scrollRef.current;
    const first = box?.querySelector("[data-event-id]");
    if (box) {
      const boxTop = box.getBoundingClientRect().top;
      const el = [...box.querySelectorAll("[data-event-id]")].find((row) => row.getBoundingClientRect().bottom > boxTop) ?? first;
      anchor.current = el ? { el, top: el.getBoundingClientRect().top - boxTop } : null;
    }
    setState({ threadKey, limit: rows.length - start + THREAD_WINDOW });
  }, [rows.length, start, scrollRef, threadKey]);
  return { shown: start ? rows.slice(start) : rows, hidden: start, showEarlier };
}
