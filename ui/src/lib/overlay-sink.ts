/*
 * Where an open floating layer reports itself so native Bot views (desktop shell child webviews) get occluded (D-07).
 * The overlay primitives (components/ui/) sit below store/ and may not import it; the store registers itself here
 * when it is created, so every layer is counted by one path instead of each caller counting by hand (the store's old pushOverlay/popOverlay, removed in R2b-1).
 */
interface OverlaySink { push: () => void; pop: () => void }

let sink: OverlaySink | null = null;

export function setOverlaySink(next: OverlaySink | null): void {
  sink = next;
}

/** A store holding `openOverlayCount` (the app store) as the sink: each held layer adds one, each release takes it back. */
interface CountingStore {
  setState(update: (state: { openOverlayCount: number }) => { openOverlayCount: number }): void;
}

export function countingSink(store: CountingStore): OverlaySink {
  const shift = (delta: number) => store.setState((state) => ({ openOverlayCount: Math.max(0, state.openOverlayCount + delta) }));
  return { push: () => shift(1), pop: () => shift(-1) };
}

/** Counts one open layer; returns the matching release (safe to call once). */
export function holdOverlay(): () => void {
  const held = sink;
  held?.push();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held?.pop();
  };
}
