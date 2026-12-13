/** Keep the shared column's preferred --side-w intact when the viewport has to clamp it. */
export function observeSidebarRange(
  handle: HTMLElement, min: number, max: number, report: (limit: number) => void,
) {
  const shell = handle.closest<HTMLElement>(".crane-shell");
  const nav = shell?.querySelector<HTMLElement>(":scope > .crane-shell-nav");
  if (!shell || !nav) return;

  const px = (value: string) => parseFloat(value) || 0;
  const margins = (style: CSSStyleDeclaration) => px(style.marginLeft) + px(style.marginRight);
  let observed: HTMLElement | null = null;
  const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
  function sync() {
    if (!shell || !nav) return;
    // Code and Bot can both be mounted. A hidden stage or an overlay consumes no space.
    const bench = shell.querySelector<HTMLElement>("[data-mode-stage]:not([inert]) .crane-workbench");
    if (observed !== bench) {
      if (observed) sizes?.unobserve(observed);
      if (bench) sizes?.observe(bench);
      observed = bench;
    }
    const outer = getComputedStyle(shell);
    const column = getComputedStyle(nav);
    const inspector = bench && getComputedStyle(bench);
    const inline = (style: CSSStyleDeclaration) => style.position !== "absolute" && style.position !== "fixed";
    const right = bench && inspector && inline(inspector) && bench.dataset.open !== "false"
      && inspector.display !== "none" && inspector.visibility !== "hidden" ? bench.getBoundingClientRect().width + margins(inspector) : 0;
    const available = shell.clientWidth - px(outer.paddingLeft) - px(outer.paddingRight) - margins(column) - right - 260;
    const bound = shell.clientWidth && inline(column) && shell.dataset.sideOpen !== "false"
      ? Math.max(min, Math.min(max, Math.floor(available))) : max;
    const cap = inline(column) ? bound + "px" : "";
    if (nav.style.maxWidth !== cap) nav.style.maxWidth = cap;
    report(bound);
  }
  const changes = new MutationObserver(sync);
  changes.observe(shell, { subtree: true, attributes: true, attributeFilter: ["data-side-open", "data-workbench-open", "inert"] });
  sizes?.observe(shell);
  window.addEventListener("resize", sync);
  sync();
  return () => {
    sizes?.disconnect();
    changes.disconnect();
    window.removeEventListener("resize", sync);
    nav.style.removeProperty("max-width");
  };
}
