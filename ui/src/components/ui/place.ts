/**
 * R18-F1b · place a popover menu inside the viewport (R2b-1: moved from lib/place-popover.ts into the Popover primitive).
 *
 * `anchor` is the trigger's rect (or a zero-size rect at the pointer for a context menu). `align: "end"` lines the
 * menu's right edge up with the anchor's right edge (a 「…」 button at the end of a row); `"start"` lines its left edge
 * up with the anchor's left (a right-click point). The menu opens below and flips above when there is no room, flips
 * horizontally when the preferred side would cross the edge, and is finally clamped so all four edges stay at least
 * `margin` px inside the viewport.
 */
interface Rect { left: number; top: number; right: number; bottom: number }
interface Size { width: number; height: number }
interface PlaceOptions { align?: "start" | "end"; gap?: number; margin?: number; alignOffset?: number }

export function placePopover(
  anchor: Rect,
  menu: Size,
  viewport: Size,
  opts: PlaceOptions = {},
): { left: number; top: number; flippedX: boolean; flippedY: boolean } {
  const gap = opts.gap ?? 4;
  const margin = opts.margin ?? 8;
  const align = opts.align ?? "end";
  const offset = opts.alignOffset ?? 0;
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));

  // Horizontal: preferred side, flip when it crosses an edge and the other side fits better.
  const endLeft = anchor.right - menu.width;          // right edges aligned
  const startLeft = anchor.left;                      // left edges aligned
  const fitsX = (left: number) => left >= margin && left + menu.width <= viewport.width - margin;
  // `alignOffset` moves the preferred side inward (start: rightward, end: leftward); a flip uses the plain other side.
  let left = align === "end" ? endLeft - offset : startLeft + offset;
  let flippedX = false;
  if (!fitsX(left)) {
    const other = align === "end" ? startLeft : (anchor.left === anchor.right ? anchor.left - menu.width : endLeft);
    if (fitsX(other)) { left = other; flippedX = true; }
  }
  left = clamp(left, margin, viewport.width - margin - menu.width);

  // Vertical: below, flip above when it would cross the bottom and there is room above.
  let top = anchor.bottom + gap;
  let flippedY = false;
  if (top + menu.height > viewport.height - margin) {
    const above = anchor.top - gap - menu.height;
    if (above >= margin) { top = above; flippedY = true; }
  }
  top = clamp(top, margin, viewport.height - margin - menu.height);
  return { left: Math.round(left), top: Math.round(top), flippedX, flippedY };
}

type Anchor = Rect | { x: number; y: number };

/**
 * Positions a `position: fixed` floating element next to `anchor` (a trigger rect or a pointer point), inside the
 * viewport. An ancestor with a transform/filter makes "fixed" relative to that ancestor, so the result is corrected
 * by what actually rendered (R18-F1b). Writes `data-flip-x` / `data-flip-y` for direction-aware styling.
 */
export function placeFloating(el: HTMLElement, anchor: Anchor, opts: PlaceOptions = {}): void {
  const point = !("left" in anchor);
  const rect: Rect = "left" in anchor ? anchor : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  el.style.position = "fixed";
  el.style.right = "auto";
  el.style.bottom = "auto";
  const place = placePopover(rect, { width: el.offsetWidth, height: el.offsetHeight },
    { width: window.innerWidth, height: window.innerHeight }, { align: opts.align ?? (point ? "start" : "end"), gap: opts.gap ?? (point ? 2 : 4), margin: opts.margin, alignOffset: opts.alignOffset });
  el.style.left = `${place.left}px`;
  el.style.top = `${place.top}px`;
  const got = el.getBoundingClientRect();
  if (got.width || got.height) {
    if (Math.abs(got.left - place.left) > 0.5) el.style.left = `${place.left + (place.left - got.left)}px`;
    if (Math.abs(got.top - place.top) > 0.5) el.style.top = `${place.top + (place.top - got.top)}px`;
  }
  el.dataset.flipX = String(place.flippedX);
  el.dataset.flipY = String(place.flippedY);
}
