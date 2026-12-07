/** The avatars' shared window pointer listener (one for all avatars) and the gaze maths (moved out of CraneBotAvatar.tsx, 动画迭代). */
type PointerFn = (x: number, y: number, inside: boolean) => void;
const pointerFns = new Set<PointerFn>();
let pointerAttached = false;
function onWindowPointer(event: PointerEvent) { for (const fn of pointerFns) fn(event.clientX, event.clientY, true); }
function onWindowLeave() { for (const fn of pointerFns) fn(0, 0, false); }
export function subscribePointer(fn: PointerFn): () => void {
  pointerFns.add(fn);
  if (!pointerAttached && typeof window !== "undefined") {
    window.addEventListener("pointermove", onWindowPointer, { passive: true });
    document.documentElement.addEventListener("pointerleave", onWindowLeave);
    pointerAttached = true;
  }
  return () => {
    pointerFns.delete(fn);
    if (pointerFns.size === 0 && pointerAttached) {
      window.removeEventListener("pointermove", onWindowPointer);
      document.documentElement.removeEventListener("pointerleave", onWindowLeave);
      pointerAttached = false;
    }
  };
}
export const avatarPointerSubscribers = () => pointerFns.size;

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Gaze in [-1, 1] for a pointer at (x, y) relative to a rect; `reach` px is where it saturates. */
export function gazeToward(rect: { left: number; top: number; width: number; height: number }, x: number, y: number, reach = 160): [number, number] {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  return [clamp((x - cx) / reach), clamp((y - cy) / reach)];
}
