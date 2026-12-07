/**
 * UX batch 1 · 长对话流畅度: a Code thread draws only its newest rows; older ones come in a page at a time from a
 * 「显示更早的 N 条」 button. A thread with thousands of tool calls no longer mounts thousands of rows (React work,
 * DOM nodes and memory grow with what is on screen, not with the whole history). Jumping to an older event
 * (search, locate) widens the window so the target is drawn and stays drawn.
 */
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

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
  const last = useRef({ threadKey, start });
  const el = scrollRef.current;
  const reading = Boolean(el && el.scrollHeight - el.clientHeight - el.scrollTop > 24);
  if (reading && last.current.threadKey === threadKey && last.current.start < start) start = last.current.start;
  last.current = { threadKey, start };
  // Keep the rows on screen where they were when older ones are added above them.
  const anchor = useRef<number | null>(null);
  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!box || anchor.current === null) return;
    box.scrollTop = box.scrollHeight - anchor.current;
    anchor.current = null;
  }, [start, scrollRef]);
  const showEarlier = useCallback(() => {
    const box = scrollRef.current;
    if (box) anchor.current = box.scrollHeight - box.scrollTop;
    setState({ threadKey, limit: rows.length - start + THREAD_WINDOW });
  }, [rows.length, start, scrollRef, threadKey]);
  return { shown: start ? rows.slice(start) : rows, hidden: start, showEarlier };
}
