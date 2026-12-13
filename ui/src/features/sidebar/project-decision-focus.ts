// React 19 callback ref, scoped to the project decisions. Reflow may move a
// focused button outside the scrollport without changing focus or firing Tab.
export function keepDecisionVisible(grid: HTMLDivElement | null) {
  const body = grid?.closest<HTMLElement>("[data-dialog-body]");
  if (!body || !grid) return;

  function reveal() {
    const button = document.activeElement;
    if (!(button instanceof HTMLButtonElement) || !grid?.contains(button) || !body) return false;
    const box = button.getBoundingClientRect(), frame = body.getBoundingClientRect();
    if (!box.height || !frame.height) return false;
    const shift = box.top < frame.top ? box.top - frame.top - 4
      : box.bottom > frame.bottom ? box.bottom - frame.bottom + 4 : 0;
    if (shift) body.scrollTop += shift;
    return shift !== 0;
  }

  // A key can arrive before the resize callback or after scrolling away
  // to read the scope. Reveal first; never turn a held key into confirmation.
  const onKey = (event: KeyboardEvent) => {
    if (!(event.target instanceof HTMLButtonElement) || event.target !== document.activeElement
      || event.isComposing || (event.key !== "Enter" && event.key !== " ")) return;
    if (reveal() || event.repeat) event.preventDefault();
  };
  grid.addEventListener("keydown", onKey);
  grid.addEventListener("keyup", onKey);
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(reveal) : null;
  observer?.observe(body);
  observer?.observe(grid);
  return () => {
    observer?.disconnect();
    grid.removeEventListener("keydown", onKey);
    grid.removeEventListener("keyup", onKey);
  };
}
