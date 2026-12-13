/**
 * One foreground plush avatar. No event source, frame loop, completion callback or business state.
 * Use the existing pivots (both head groups include the painted eye and its lid) and WAAPI.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from "react";
import { ACTIONS, SHAPE_IDLE_ACTIONS } from "./idleActions.ts";
import { hashSeed, mulberry32, type AvatarInstance } from "./idleEngine.ts";
import { useAppReduceMotion } from "./motionPrefs.ts";
import type { BotShapeId } from "../lib/bot-appearance.ts";
import type { Cue, Gesture, Phase } from "./turnPose.ts";

export function useAvatarStill(still: boolean) {
  const app = useAppReduceMotion();
  const media = useMemo(() => {
    const query = !still && !app && typeof window !== "undefined"
      ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
    return {
      read: () => query?.matches ?? false,
      listen(sync: () => void) {
        query?.addEventListener?.("change", sync);
        return () => query?.removeEventListener?.("change", sync);
      },
    };
  }, [still, app]);
  const system = useSyncExternalStore(media.listen, media.read, () => true);
  return still || system || app;
}

/** A parked header must not greet again when a turn ends or an approval closes. */
export function useAvatarReaction(
  host: RefObject<HTMLElement | null>, inst: RefObject<AvatarInstance | null>,
  still: boolean, poke: number, greetOnMount: boolean,
) {
  const parked = useRef<number | null>(null);
  useEffect(() => {
    if (still) { parked.current = poke; return; }
    const el = host.current;
    if (!el || parked.current === poke || (!poke && !greetOnMount)) return;
    el.setAttribute("data-poke", String(poke));
    inst.current?.react(poke ? "poke" : "hop");
    const done = setTimeout(() => el.removeAttribute("data-poke"), 700);
    return () => { clearTimeout(done); el.removeAttribute("data-poke"); };
  }, [host, inst, poke, still, greetOnMount]);
}

type Track = (typeof ACTIONS.nod.tracks)[number];
type Sequence = { ms: number; tracks: readonly Track[] };
const lean = (angle: number, height = 1) => `rotate(${angle}deg) scaleY(${height})`;
const joint = (part: Track["part"], ...keys: [number, string | number][]): Track => ({
  part, frames: keys.map(([pct, value]) => [pct, typeof value === "string" ? value : value ? lean(value) : "none"]),
});

// Only on the empty welcome surface. The five existing actions retain their original curves.
const idles = [
  ...SHAPE_IDLE_ACTIONS.crane.map(id => ACTIONS[id]),
  { id: "ruffle", ms: 1450, tracks: [
    joint("head", [0, 0], [24, -6], [42, -4], [70, -5], [100, 0]),
    joint("wingl", [0, 0], [18, 1], [36, -9], [49, 1], [60, -4], [80, 0], [100, 0]),
    joint("wingr", [0, 0], [24, 0], [43, 5], [54, 0], [73, 2], [90, 0], [100, 0]),
    joint("body", [0, 0], [35, lean(-1.4, .982)], [56, lean(0, 1.007)], [100, 0]),
  ] },
  { id: "rest", ms: 2480, tracks: [
    joint("body", [0, 0], [24, lean(-2.4, .967)], [63, lean(-2, .98)], [82, .5], [100, 0]),
    joint("leg", [0, 0], [11, 0], [28, lean(-19, .93)], [63, lean(-22, .92)], [85, 2], [100, 0]),
    joint("head", [0, 0], [17, lean(6, .97)], [51, lean(5, .97)], [75, -2], [100, 0]),
    joint("wingl", [0, 0], [33, -4], [70, -2], [100, 0]),
  ] },
];

const beats: Record<Exclude<Cue, "none">, Sequence> = {
  attention: { ms: 710, tracks: [
    joint("head", [0, 0], [19, lean(7, .98)], [45, lean(-4, 1.04)], [72, 2], [100, 0]),
    joint("body", [0, 0], [10, 0], [27, lean(2, .956)], [50, lean(-.5, 1.018)], [78, .4], [100, 0]),
    joint("wingl", [0, 0], [21, 3], [48, -14], [76, 2], [100, 0]),
    joint("wingr", [0, 0], [24, -2], [55, 11], [82, -1], [100, 0]),
    joint("leg", [0, 0], [28, -2], [59, -11], [89, 1], [100, 0]),
  ] },
  // No jump or open-wing hold. A small compression into the planted foot, neck first,
  // then a single shoulder beat. At 28px the raised leg stays put.
  takeoff: { ms: 570, tracks: [
    joint("body", [0, 0], [24, lean(-.6, .977)], [52, .7], [100, 0]),
    joint("head", [0, 0], [16, -2], [43, lean(5, 1.025)], [71, 3], [100, 0]),
    joint("wingl", [0, 0], [22, 3], [52, -10], [100, 0]),
    joint("wingr", [0, 0], [27, -2], [59, 7], [100, 0]),
  ] },
  write: { ms: 240, tracks: [joint("head", [0, 0], [66, 7], [100, 5])] },
  focus: { ms: 200, tracks: [joint("head", [0, 0], [100, lean(-4, 1.02)])] },
  // Only release an existing pose. Never manufacture a nod on a new or restored row.
  settle: { ms: 225, tracks: [joint("head", [0, 0], [100, 0])] },
};

// Manual interactions only. The eyes lead the body; the profile Crane moves its
// neck and matching lid together instead. Keep the contact shadow planted and
// never mirror the original artwork, flatten a face to zero, or imply success.
function explore(shape: BotShapeId, rev: number): Sequence {
  const crane = shape === "crane";
  if (crane && rev % 3 === 0) return beats.attention; // keep the original shoulder greeting
  const turn = rev % (crane ? 3 : 2) === (crane ? 2 : 0);
  const tilt = crane ? 2 : ["triangle", "house", "drop", "sail"].includes(shape) ? 3 : 4;
  if (!turn) return { ms: 1360, tracks: [
    crane ? joint("head", [0, 0], [15, -8], [34, -7], [57, 8], [76, 6], [100, 0])
      : joint("eyes", [0, 0], [12, "translateX(-2.6px)"], [34, "translateX(-2.6px)"],
        [51, "translate(2.6px,-.5px)"], [75, "translate(2.6px,-.5px)"], [100, 0]),
    joint("body", [0, 0], [24, -tilt], [37, -tilt * .8], [64, tilt], [81, tilt * .8], [100, 0]),
  ] };
  return { ms: 900, tracks: [
    joint("body", [0, 0], [17, lean(-tilt * .6, .97)],
      [48, `rotate(${tilt * 1.6}deg) scale(.91,1.015)`], [72, -tilt * .35], [100, 0]),
    ...(crane ? [
      joint("head", [0, 0], [30, 6], [55, -3], [100, 0]),
      joint("wingl", [0, 0], [45, -7], [76, 2], [100, 0]),
      joint("wingr", [0, 0], [53, 5], [100, 0]),
    ] : [joint("eyes", [0, 0], [14, "translateX(-1px)"], [39, "translateX(3px)"], [68, "translateX(-.6px)"], [100, 0])]),
  ] };
}

const permitted: Partial<Record<Phase, Cue>> = {
  idle: "attention", waiting: "takeoff", replying: "write", tool: "focus", end: "settle",
};
const played = new WeakSet<Gesture>();
let idleIndex = 0;

function bindRig(host: HTMLElement, seed: string, welcome: boolean, shape: BotShapeId) {
  const joints = shape === "crane" ? ["body", "head", "wingl", "wingr", "leg"] : ["body", "eyes"];
  const parts = joints.map(part => ({
    part,
    nodes: [...host.querySelectorAll<HTMLElement | SVGGElement>(
      part === "body" ? ".crane-avatar-act" : part === "eyes"
        ? '.crane-avatar-eyes-inner, [data-avatar-accessory="glasses"]' : ".crane-layer-" + part,
    )],
  }));
  let animations: Animation[] = [];
  let timer: number | undefined;
  let offscreen = false;
  let last: Gesture | undefined;

  function park() {
    window.clearTimeout(timer);
    for (const animation of animations) animation.cancel();
    animations = [];
    for (const { nodes } of parts) for (const node of nodes) node.style.removeProperty("transform");
    delete host.dataset.idleAct;
    host.dataset.beat = "none";
  }

  function visible() {
    if (document.hidden || offscreen || !host.isConnected || !host.animate) return false;
    if (host.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return false;
    const box = host.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.left < innerWidth && box.right > 0 && box.top < innerHeight && box.bottom > 0;
  }

  function play({ ms, tracks }: Sequence, cue: Cue) {
    // Snapshot once, before cancelling a superseded beat. Bring any unmentioned
    // moving joint gently home too, instead of snapping the shoulders shut on first text.
    const from = parts.map(({ nodes }) => nodes[0] ? getComputedStyle(nodes[0]).transform || "none" : "none");
    park();
    parts.forEach(({ part, nodes }, i) => {
      const track = tracks.find(item => item.part === part);
      if (from[i] === "none" && (!track || cue === "settle")) return;
      const frames = track?.frames ?? [[0, "none"], [100, "none"]] as const;
      const keys = frames.map(([at, transform]) => ({
        offset: at / 100, transform: at === 0 ? from[i] : transform, easing: "cubic-bezier(.4,.04,.27,1)",
      }));
      for (const node of nodes) {
        const end = frames[frames.length - 1][1];
        if (end !== "none") node.style.transform = end;
        animations.push(node.animate(keys, { duration: ms, iterations: 1, fill: "backwards" }));
      }
    });
    if (animations.length) host.dataset.beat = cue;
  }

  function show(view: Gesture) {
    const { phase, rev, cue } = view;
    if (last?.rev === rev && last.phase === phase && last.cue === cue) return;
    last = view;
    if (!visible() || welcome !== (phase === "idle")) return park();
    if (welcome && cue === "none") {
      park();
      // One timer for this welcome; no repeat, no catch-up after hiding, scrolling or typing.
      const random = mulberry32(hashSeed("idle:" + seed));
      timer = window.setTimeout(() => {
        if (!visible() || host.matches(":hover")) return;
        const options = shape === "crane" ? idles : SHAPE_IDLE_ACTIONS[shape].map(id => ACTIONS[id]);
        const idle = options[(Math.floor(random() * options.length) + idleIndex++) % options.length];
        play(idle, "none");
        host.dataset.idleAct = idle.id;
        timer = window.setTimeout(park, idle.ms + 60);
      }, 6000 + 8000 * random());
      return;
    }
    if (cue === "none" || permitted[phase] !== cue) return park();
    if (cue === "takeoff") {
      park();
      timer = window.setTimeout(() => { if (visible()) play(beats.takeoff, cue); }, 145);
    } else {
      play(cue === "attention" ? explore(shape, rev) : beats[cue], cue);
    }
  }

  const visibility = () => { if (document.hidden) park(); };
  const enter = () => { if (last?.cue === "none") park(); };
  const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
    offscreen = !entries[entries.length - 1].isIntersecting;
    if (offscreen) park();
  }) : null;
  observer?.observe(host);
  document.addEventListener("visibilitychange", visibility);
  if (welcome) host.addEventListener("pointerenter", enter);
  return { show, pause(view: Gesture) { last = view; park(); }, dispose() {
    observer?.disconnect();
    document.removeEventListener("visibilitychange", visibility);
    host.removeEventListener("pointerenter", enter);
    park();
    if (!host.dataset.phase) delete host.dataset.beat;
  } };
}

export function useTurnRig(
  host: RefObject<HTMLElement | null>, seed: string, size: number, gesture: Gesture | undefined,
  still: boolean, shape: BotShapeId | null, accessories: string,
) {
  const rig = useRef<ReturnType<typeof bindRig> | null>(null);
  const active = !!gesture && !!shape && !still && (size === 112 || (size === 28 && shape === "crane"));
  useLayoutEffect(() => {
    if (!active || !host.current) return;
    const live = bindRig(host.current, seed, size === 112, shape);
    rig.current = live;
    return () => { live.dispose(); rig.current = null; };
  }, [host, active, seed, size, shape, accessories]);

  useLayoutEffect(() => {
    if (!gesture) return;
    const live = rig.current;
    const quiet = gesture.phase !== "idle" && permitted[gesture.phase] !== gesture.cue;
    if (!live || played.has(gesture) || quiet) {
      played.add(gesture);
      live?.pause(gesture);
      return;
    }
    // StrictMode mounts effects twice. Let only the surviving commit own this
    // immutable view, including across row remounts and motion preference changes.
    let current = true;
    queueMicrotask(() => {
      if (!current || played.has(gesture)) return;
      played.add(gesture);
      live.show(gesture);
    });
    return () => { current = false; };
  }, [gesture, active, seed, size, shape, accessories]);
  return active;
}
