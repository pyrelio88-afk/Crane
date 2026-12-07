import { useEffect, useState } from "react";

/*
 * The one place that reads CSS media queries (D-31, R2b-1). `matchesQuery` is the non-hook snapshot (store actions,
 * layout helpers), `useMediaQuery` the subscribing hook, `prefersReducedMotion` the reduced-motion reading the overlay
 * primitives share. The theme query stays in lib/appearance.ts (D-17) and the frozen avatar keeps its own.
 */
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** Snapshot of a media query; false where matchMedia does not exist (SSR, old test environments). */
export function matchesQuery(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return Boolean(window.matchMedia(query).matches);
}

/** Subscribes to a media query and re-renders when it flips. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => matchesQuery(query));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query);
    setMatches(Boolean(mq.matches));
    const onChange = (ev: MediaQueryListEvent) => setMatches(ev.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, [query]);
  return matches;
}

export function prefersReducedMotion(): boolean {
  return matchesQuery(REDUCED_MOTION_QUERY);
}
