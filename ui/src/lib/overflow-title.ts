/**
 * Full text for ellipsized labels (R17.7 round 4).
 *
 * Long project / session / Bot / model names, paths and error messages are ellipsized in narrow
 * columns. Instead of threading a `title` prop through every call site, one delegated listener
 * gives any truncated element its full text as a native tooltip the moment it is hovered or
 * focused, and only while it is actually truncated. Elements that already carry a title
 * (or an aria-label that differs from their text) are left alone.
 */
const MARK = "data-overflow-title";

export function isTruncated(el: Element): boolean {
  const html = el as HTMLElement;
  if (!html.isConnected) return false;
  if (html.scrollWidth <= html.clientWidth + 1 && html.scrollHeight <= html.clientHeight + 1) return false;
  const style = getComputedStyle(html);
  if (style.textOverflow === "ellipsis" && html.scrollWidth > html.clientWidth + 1) return true;
  const clamp = style.webkitLineClamp;
  return Boolean(clamp) && clamp !== "none" && html.scrollHeight > html.clientHeight + 1;
}

/** Walk up from the event target (max 4 levels) to the first truncated box and sync its tooltip. */
export function syncOverflowTitle(target: EventTarget | null): HTMLElement | null {
  let el = target instanceof Element ? target : null;
  for (let depth = 0; el && depth < 4; depth++, el = el.parentElement) {
    const html = el as HTMLElement;
    const owned = html.hasAttribute(MARK);
    if (html.hasAttribute("title") && !owned) return null;
    if (isTruncated(html)) {
      const text = (html.innerText || html.textContent || "").trim().replace(/\s+/g, " ");
      if (!text) return null;
      html.setAttribute("title", text);
      html.setAttribute(MARK, "");
      return html;
    }
    if (owned) {
      // no longer truncated (pane was widened): drop the tooltip we added
      html.removeAttribute("title");
      html.removeAttribute(MARK);
    }
  }
  return null;
}

let installed = false;
export function installOverflowTitles(doc: Document = document): () => void {
  if (installed) return () => {};
  installed = true;
  const onOver = (event: Event) => { syncOverflowTitle(event.target); };
  doc.addEventListener("pointerover", onOver, { passive: true, capture: true });
  doc.addEventListener("focusin", onOver, { capture: true });
  return () => {
    installed = false;
    doc.removeEventListener("pointerover", onOver, { capture: true });
    doc.removeEventListener("focusin", onOver, { capture: true });
  };
}
