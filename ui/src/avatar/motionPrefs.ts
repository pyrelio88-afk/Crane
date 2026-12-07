/**
 * 动画迭代 (iter-1203): the app's own 「减少动态」 switch for Bot avatars, next to the system's prefers-reduced-motion.
 *
 * Either one turns every avatar into a still frame (no breath, blink, idle action or state motion). The choice is kept
 * in localStorage (`crane.reduceMotion`) and mirrored to <html data-reduce-motion="true"> so a stylesheet can follow it.
 */
import { useSyncExternalStore } from "react";

const KEY = "crane.reduceMotion";
const listeners = new Set<() => void>();

function read(): boolean {
  try { return typeof localStorage !== "undefined" && localStorage.getItem(KEY) === "true"; } catch { return false; }
}
let value = read();
function mirror() {
  if (typeof document === "undefined") return;
  if (value) document.documentElement.setAttribute("data-reduce-motion", "true");
  else document.documentElement.removeAttribute("data-reduce-motion");
}
mirror();

export function setAppReduceMotion(on: boolean): void {
  value = on;
  try { if (on) localStorage.setItem(KEY, "true"); else localStorage.removeItem(KEY); } catch { /* storage unavailable: session only */ }
  mirror();
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
/** True while the in-app 「减少动态」 is on. */
export function useAppReduceMotion(): boolean {
  return useSyncExternalStore(subscribe, () => value, () => false);
}
