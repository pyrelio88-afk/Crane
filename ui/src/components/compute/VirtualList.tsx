/*
 * 算力舱的长列表（API 渠道、登录账号、CLI 账号、额度条）只渲染滚动窗口附近的几条。
 * 深测：300 渠道时每张卡片都挂进 DOM，打开 API 渠道页约 2 s、页面约 2.6 万个元素。
 * 条数不多（≤ threshold）时照常全部渲染，行为与以前完全一样；超过才开窗口。
 * 卡片高度不一（展开设置、错误提示），用 ResizeObserver 量过的真实高度，没量过的按 estimate 估；
 * 上下各用一个占位块撑出总高度，滚动条长度与位置和全部渲染时一致。滚动容器是最近的可滚动祖先（对话框正文）。
 */
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    if (p.hasAttribute("data-dialog-body")) return p;
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll") return p;
  }
  return null;
}

/** First index whose bottom edge is below y (offsets[i] = top of item i, offsets[n] = total). */
function firstBelow(offsets: number[], y: number): number {
  let lo = 0, hi = offsets.length - 2;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (offsets[mid + 1] <= y) lo = mid + 1; else hi = mid; }
  return Math.max(0, lo);
}

export function VirtualList<T>({ items, itemKey, renderItem, estimate = 96, gap = 12, overscan = 6, threshold = 40, className = "", label }: {
  items: readonly T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => React.ReactNode;
  /** Height guessed for a card not measured yet (px, without the gap). */
  estimate?: number;
  gap?: number;
  /** Cards rendered beyond each edge of the visible window. */
  overscan?: number;
  /** Up to this many cards everything renders, exactly as before. */
  threshold?: number;
  className?: string;
  label?: string;
}) {
  const virtual = items.length > threshold;
  const box = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const [measured, setMeasured] = useState(0); // bumps when a card's real height changes
  const [view, setView] = useState({ top: 0, height: 0 });

  const keys = useMemo(() => items.map(itemKey), [items, itemKey]);
  const offsets = useMemo(() => {
    const o = new Array<number>(keys.length + 1); o[0] = 0;
    for (let i = 0; i < keys.length; i++) o[i + 1] = o[i] + (heights.current.get(keys[i]) ?? estimate + (i ? gap : 0));
    return o;
    // `measured` is the version of heights.current
  }, [keys, estimate, gap, measured]);

  useLayoutEffect(() => {
    if (!virtual) return;
    const el = box.current; const sp = scrollParent(el);
    const update = () => {
      if (!el) return;
      const vh = sp ? sp.clientHeight : window.innerHeight;
      const top = sp ? sp.getBoundingClientRect().top - el.getBoundingClientRect().top : -el.getBoundingClientRect().top;
      setView((v) => (v.top === top && v.height === vh ? v : { top, height: vh }));
    };
    update();
    const target: HTMLElement | Window = sp ?? window;
    target.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const ro = typeof ResizeObserver !== "undefined" && sp ? new ResizeObserver(update) : null;
    ro?.observe(sp!);
    return () => { target.removeEventListener("scroll", update); window.removeEventListener("resize", update); ro?.disconnect(); };
  }, [virtual]);

  const observer = useMemo(() => (typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
    let changed = false;
    for (const e of entries) {
      const k = (e.target as HTMLElement).dataset.vkey; if (!k) continue;
      const h = (e.target as HTMLElement).offsetHeight;
      if (h > 0 && heights.current.get(k) !== h) { heights.current.set(k, h); changed = true; }
    }
    if (changed) setMeasured((n) => n + 1);
  })), []);
  useLayoutEffect(() => () => observer?.disconnect(), [observer]);
  const measure = useCallback((node: HTMLDivElement | null) => { if (node) observer?.observe(node); }, [observer]);

  if (!virtual) return <div className={`space-y-3 ${className}`}>{items.map(renderItem)}</div>;

  const total = offsets[items.length];
  const start = Math.max(0, firstBelow(offsets, view.top) - overscan);
  const end = Math.min(items.length, firstBelow(offsets, view.top + Math.max(view.height, estimate)) + 1 + overscan);
  return (
    <div ref={box} className={className} style={{ position: "relative" }} role="list" aria-label={label} data-virtual-list={items.length}>
      <div aria-hidden="true" style={{ height: offsets[start] }} />
      {items.slice(start, end).map((item, j) => {
        const i = start + j;
        return (
          <div key={keys[i]} ref={measure} data-vkey={keys[i]} role="listitem" aria-posinset={i + 1} aria-setsize={items.length} style={{ paddingTop: i ? gap : 0 }}>
            {renderItem(item)}
          </div>
        );
      })}
      <div aria-hidden="true" style={{ height: total - offsets[end] }} />
    </div>
  );
}
