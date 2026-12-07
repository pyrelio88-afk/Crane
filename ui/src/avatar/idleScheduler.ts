/**
 * 动画迭代 (iter-1203): the shared idle-action scheduler.
 *
 * One scheduler for every avatar on the page, holding at most ONE pending timer (the earliest due avatar), however many
 * avatars are mounted — no per-avatar timer, no frame loop. When an avatar is due it sets `data-idle-act="<id>"` on
 * its host (the CSS keyframes in idleActions.ts play it) and clears it when the action's time is up; the next action
 * comes 6–14 s later. Each avatar's random stream is seeded by its bot id, so the first action lands at a different
 * moment for each and two avatars of the same shape never move in step.
 *
 * An avatar skips its turn (and tries again later) while it is off screen (one shared IntersectionObserver), busy
 * (thinking / talking / happy — those have their own motions). A hidden tab parks the scheduler (no timer
 * at all) and shifts every due time by the time spent hidden, so nothing fires in a burst on return.
 */
import { hashSeed, mulberry32 } from "./idleEngine.ts";
import { ACTIONS, type IdleActionId } from "./idleActions.ts";

/** Seconds between two idle actions of one avatar. */
export const IDLE_GAP_S = [6, 14] as const;
/** The first action of a freshly mounted avatar lands somewhere in [1, 14] s (its random phase). */
const FIRST_S = [1, 14] as const;
/** A skipped turn (off screen / busy) is retried this many seconds later. */
const RETRY_S = [2, 5] as const;

export interface IdleClock { now(): number; set(fn: () => void, ms: number): unknown; clear(id: unknown): void }

interface Entry {
  el: HTMLElement;
  actions: readonly IdleActionId[];
  rng: () => number;
  /** ms timestamp of the next start (when idle) or of the end of the playing action. */
  due: number;
  playing: IdleActionId | null;
  last: IdleActionId | null;
  visible: boolean;
}

const between = (rng: () => number, [a, b]: readonly [number, number]) => (a + (b - a) * rng()) * 1000;
const busy = (el: HTMLElement) => el.dataset.thinking === "true" || el.dataset.streaming === "true" || el.dataset.happy === "true";

export class IdleScheduler {
  private entries = new Set<Entry>();
  private byEl = new WeakMap<Element, Entry>();
  private timer: unknown = null;
  private timerDue = Infinity;
  private hiddenAt: number | null = null;
  constructor(private clock: IdleClock) {}

  /** Pending timers this scheduler holds right now (0 or 1). */
  get pendingTimers(): number { return this.timer === null ? 0 : 1; }
  get size(): number { return this.entries.size; }

  /** Start idle actions on `el`; returns the stop function (which also clears a playing action). */
  add(el: HTMLElement, seed: string, actions: readonly IdleActionId[]): () => void {
    const rng = mulberry32(hashSeed(`idle:${seed}`));
    const e: Entry = { el, actions, rng, due: this.clock.now() + between(rng, FIRST_S), playing: null, last: null, visible: true };
    this.entries.add(e);
    this.byEl.set(el, e);
    this.arm();
    return () => {
      if (!this.entries.delete(e)) return;
      this.byEl.delete(el);
      if (e.playing) el.removeAttribute("data-idle-act");
      this.arm();
    };
  }

  setVisible(el: Element, visible: boolean) { const e = this.byEl.get(el); if (e) e.visible = visible; }

  setHidden(hidden: boolean) {
    const now = this.clock.now();
    if (hidden && this.hiddenAt === null) { this.hiddenAt = now; this.disarm(); return; }
    if (!hidden && this.hiddenAt !== null) {
      const away = now - this.hiddenAt;
      this.hiddenAt = null;
      for (const e of this.entries) e.due += away;
      this.arm();
    }
  }

  /** Pick the next action: uniform over the shape's table, never the same one twice in a row. */
  private pick(e: Entry): IdleActionId {
    const pool = e.actions.length > 1 ? e.actions.filter((a) => a !== e.last) : e.actions;
    return pool[Math.min(pool.length - 1, Math.floor(e.rng() * pool.length))];
  }

  private fire = () => {
    this.timer = null;
    this.timerDue = Infinity;
    const now = this.clock.now();
    for (const e of this.entries) {
      if (e.due > now) continue;
      if (e.playing) {
        e.el.removeAttribute("data-idle-act");
        e.last = e.playing;
        e.playing = null;
        e.due = now + between(e.rng, IDLE_GAP_S);
      } else if (!e.visible || busy(e.el) || !e.actions.length) {
        e.due = now + between(e.rng, RETRY_S);
      } else {
        const id = this.pick(e);
        e.playing = id;
        e.el.setAttribute("data-idle-act", id);
        e.due = now + ACTIONS[id].ms + 60;
      }
    }
    this.arm();
  };

  private disarm() {
    if (this.timer !== null) this.clock.clear(this.timer);
    this.timer = null;
    this.timerDue = Infinity;
  }

  /** Keep exactly one timer, for the earliest due avatar (none when hidden or empty). */
  private arm() {
    if (this.hiddenAt !== null) return;
    let due = Infinity;
    for (const e of this.entries) if (e.due < due) due = e.due;
    if (due === this.timerDue) return;
    this.disarm();
    if (!Number.isFinite(due)) return;
    this.timerDue = due;
    this.timer = this.clock.set(this.fire, Math.max(0, due - this.clock.now()));
  }
}

/* ------------------------------------------------------------------ browser singleton */

let shared: IdleScheduler | null = null;
let observer: IntersectionObserver | null = null;

function sharedIdleScheduler(): IdleScheduler {
  if (shared) return shared;
  shared = new IdleScheduler({ now: () => Date.now(), set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) });
  if (typeof document !== "undefined") {
    const sync = () => shared?.setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", sync);
    sync();
  }
  return shared;
}

/** Register an avatar host for idle actions; returns the stop function. */
export function startIdleActions(el: HTMLElement, seed: string, actions: readonly IdleActionId[]): () => void {
  const sch = sharedIdleScheduler();
  const stop = sch.add(el, seed, actions);
  if (typeof IntersectionObserver === "function") {
    observer ??= new IntersectionObserver((list) => { for (const it of list) sch.setVisible(it.target, it.isIntersecting); }, { rootMargin: "32px" });
    observer.observe(el);
  }
  return () => { observer?.unobserve(el); stop(); };
}
