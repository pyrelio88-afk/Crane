/**
 * 动画迭代 (iter-1203, 2026-12-03): the avatar's idle actions and state motions, as data.
 *
 * Every built-in shape has 2–3 idle actions that fit it (a heart beats, a star spins, a sail billows, a mitten
 * waves …); the felt 「鹤」 moves its own parts (avatar/craneLayers.ts: flap, nod, 伸颈张望, 理羽, 单脚站). Uploaded
 * photos float and now and then tilt. Thinking / talking (streaming) / happy have their own, stronger motions.
 *
 * Nothing here runs a frame loop: the tables below become CSS keyframes (idleMotionCss, injected once), and the shared
 * idle scheduler (idleScheduler.ts) only flips `data-idle-act` on the avatar host every 6–14 s. All motion is
 * transform-only, layered over the engine's breath / blink (which write .crane-avatar-wrap and the eye rig):
 *   body  → .crane-avatar-act (wraps .crane-avatar-wrap; or the photo), transform-origin 50% 92%; % of the avatar box
 *   eyes  → .crane-avatar-eyes-inner (translate in 100-box units, over the engine's pupils)
 *   head / wingl / wingr / leg → the crane's layer groups (rotation about each layer's own pivot, in 100-box units)
 * Every rule is scoped to [data-motion="full"], so still / reduced-motion / 「减少动态」 avatars never animate.
 */
import type { BotShapeId } from "../lib/bot-appearance.ts";

type IdlePart = "body" | "eyes" | "photo" | "head" | "wingl" | "wingr" | "leg";
type Frames = ReadonlyArray<readonly [number, string]>;
interface Track { part: IdlePart; frames: Frames }
interface IdleAction { id: string; label: string; ms: number; tracks: readonly Track[] }

const PART_SELECTOR: Record<IdlePart, string> = {
  body: ".crane-avatar-act",
  eyes: ".crane-avatar-eyes-inner",
  photo: ".crane-avatar-photo",
  head: ".crane-layer-head",
  wingl: ".crane-layer-wingl",
  wingr: ".crane-layer-wingr",
  leg: ".crane-layer-leg",
};

const R = "none";
const body = (frames: Frames): Track => ({ part: "body", frames });
const eyes = (frames: Frames): Track => ({ part: "eyes", frames });
const act = (id: string, label: string, ms: number, ...tracks: Track[]): IdleAction => ({ id, label, ms, tracks });

/* ------------------------------------------------------------------ the action library */

const LOOK_EYES = eyes([[0, R], [14, "translate(-3.2px,0)"], [42, "translate(-3.2px,0)"], [56, "translate(3.2px,-0.6px)"], [84, "translate(3.2px,-0.6px)"], [100, R]]);
export const ACTIONS = {
  hop: act("hop", "跳一下", 900, body([[0, R], [12, "scale(1.08,.9)"], [34, "translate(0,-11%) scale(.95,1.06)"], [52, "translate(0,0) scale(1.1,.88)"], [68, "scale(.97,1.03)"], [100, R]])),
  sway: act("sway", "左右晃", 1500, body([[0, R], [22, "rotate(-7deg)"], [50, "rotate(6deg)"], [74, "rotate(-3deg)"], [100, R]])),
  look: act("look", "东张西望", 1900, LOOK_EYES, body([[0, R], [14, "rotate(-3deg)"], [42, "rotate(-3deg)"], [56, "rotate(3deg)"], [84, "rotate(3deg)"], [100, R]])),
  squash: act("squash", "压扁回弹", 850, body([[0, R], [26, "scale(1.14,.84)"], [50, "scale(.93,1.09)"], [72, "scale(1.03,.97)"], [100, R]])),
  turn: act("turn", "转半圈", 1500, body([[0, R], [26, "scale(.06,1)"], [38, "scale(-1,1)"], [62, "scale(-1,1)"], [74, "scale(.06,1)"], [100, R]])),
  spin: act("spin", "转一圈", 1100, body([[0, R], [12, "scale(1.06,.94)"], [70, "rotate(345deg) scale(1)"], [86, "rotate(362deg)"], [100, "rotate(360deg)"]])),
  wobble: act("wobble", "果冻抖", 1000, body([[0, R], [18, "skewX(-9deg) scale(1.04,.97)"], [38, "skewX(7deg)"], [58, "skewX(-4deg)"], [78, "skewX(2deg)"], [100, R]])),
  beat: act("beat", "扑通", 900, body([[0, R], [14, "scale(1.12)"], [28, "scale(.98)"], [42, "scale(1.09)"], [60, "scale(1)"], [100, R]])),
  twinkle: act("twinkle", "闪一闪", 1000, body([[0, R], [25, "rotate(-14deg) scale(1.1)"], [50, "rotate(10deg) scale(.95)"], [75, "rotate(-4deg) scale(1.03)"], [100, R]])),
  rock: act("rock", "不倒翁", 1400, body([[0, R], [20, "rotate(-11deg)"], [45, "rotate(9deg)"], [68, "rotate(-5deg)"], [86, "rotate(2deg)"], [100, R]])),
  roll: act("roll", "滚一滚", 1600, body([[0, R], [30, "translate(-7%,0) rotate(-16deg)"], [64, "translate(6%,0) rotate(13deg)"], [100, R]])),
  drift: act("drift", "飘一飘", 2000, body([[0, R], [30, "translate(-6%,-4%)"], [65, "translate(5%,-3%)"], [100, R]])),
  drip: act("drip", "滴答", 1000, body([[0, R], [24, "translate(0,3%) scale(1.08,.9)"], [48, "translate(0,-8%) scale(.92,1.1)"], [70, "translate(0,0) scale(1.05,.95)"], [100, R]])),
  stretch: act("stretch", "伸懒腰", 1300, body([[0, R], [35, "scale(.92,1.14)"], [60, "scale(.94,1.12) rotate(3deg)"], [82, "scale(1.04,.97)"], [100, R]])),
  billow: act("billow", "鼓帆", 1600, body([[0, R], [30, "skewX(-9deg) scale(1.05,1)"], [62, "skewX(6deg) scale(.98,1.02)"], [100, R]])),
  wave: act("wave", "招手", 1400, body([[0, R], [18, "rotate(-12deg)"], [36, "rotate(7deg)"], [54, "rotate(-9deg)"], [72, "rotate(4deg)"], [100, R]])),
  settle: act("settle", "蹲一蹲", 1200, body([[0, R], [30, "translate(0,3%) scale(1.06,.9)"], [55, "translate(0,-4%) scale(.97,1.05)"], [100, R]])),
  click: act("click", "拧一下", 1200, body([[0, R], [24, "rotate(-30deg)"], [40, "rotate(-26deg)"], [62, "rotate(14deg)"], [80, "rotate(-3deg)"], [100, R]])),
  tilt: act("tilt", "歪头", 1800, { part: "photo", frames: [[0, R], [22, "rotate(-6deg)"], [70, "rotate(-6deg)"], [100, R]] }),
  // the felt crane, part by part (rotations about each layer's pivot; + = clockwise)
  flap: act("flap", "拍翅", 1200,
    { part: "wingl", frames: [[0, R], [22, "rotate(-14deg)"], [46, "rotate(6deg)"], [70, "rotate(-11deg)"], [100, R]] },
    { part: "wingr", frames: [[0, R], [22, "rotate(14deg)"], [46, "rotate(-6deg)"], [70, "rotate(11deg)"], [100, R]] },
    body([[0, R], [22, "translate(0,-3%)"], [46, "translate(0,1%)"], [70, "translate(0,-2%)"], [100, R]])),
  nod: act("nod", "点头", 1000, { part: "head", frames: [[0, R], [28, "rotate(7deg)"], [52, "rotate(-1deg)"], [74, "rotate(5deg)"], [100, R]] }),
  peer: act("peer", "伸颈张望", 2300, { part: "head", frames: [[0, R], [22, "rotate(-6deg) scale(1,1.07)"], [44, "rotate(-6deg) scale(1,1.07)"],
    [62, "rotate(5deg) scale(1,1.07)"], [82, "rotate(5deg) scale(1,1.07)"], [100, R]] }),
  preen: act("preen", "理羽", 2300,
    { part: "head", frames: [[0, R], [28, "rotate(-16deg)"], [42, "rotate(-14deg)"], [52, "rotate(-17deg)"], [62, "rotate(-14deg)"], [76, "rotate(-16deg)"], [100, R]] },
    { part: "wingl", frames: [[0, R], [28, "rotate(4deg)"], [76, "rotate(4deg)"], [100, R]] }),
  tuck: act("tuck", "单脚站", 2600,
    { part: "leg", frames: [[0, R], [24, "rotate(-34deg) scale(1,.82)"], [76, "rotate(-34deg) scale(1,.82)"], [100, R]] },
    body([[0, R], [24, "rotate(-1.5deg)"], [50, "rotate(1deg)"], [76, "rotate(-1deg)"], [100, R]])),
  // ≤ 24 px crane head close-up: only a light nod of the whole picture (and the engine's blink)
  "nod-micro": act("nod-micro", "点头", 900, body([[0, R], [30, "rotate(6deg)"], [55, "rotate(-1deg)"], [76, "rotate(4deg)"], [100, R]])),
} as const satisfies Record<string, IdleAction>;
export type IdleActionId = keyof typeof ACTIONS;

/** Per shape: the idle actions that fit it (2–3 each, ids from ACTIONS). */
export const SHAPE_IDLE_ACTIONS: Record<BotShapeId, readonly IdleActionId[]> = {
  crane: ["flap", "nod", "peer", "preen", "tuck"],
  blob: ["wobble", "squash", "look"],
  pebble: ["drift", "squash", "look"],
  square: ["hop", "turn", "look"],
  sparkle: ["spin", "twinkle", "hop"],
  clover: ["spin", "sway", "look"],
  heart: ["beat", "hop", "sway"],
  flower: ["spin", "sway", "look"],
  drop: ["drip", "wobble", "look"],
  capsule: ["roll", "hop", "look"],
  triangle: ["rock", "hop", "look"],
  house: ["settle", "look", "sway"],
  star: ["spin", "twinkle", "hop"],
  hexagon: ["click", "turn", "look"],
  "rounded-diamond": ["rock", "hop", "turn"],
  sprout: ["stretch", "sway", "look"],
  sail: ["billow", "sway", "look"],
  mitten: ["wave", "hop", "look"],
  "tide-pod": ["wobble", "squash", "look"],
};
/** Avatar kinds that are not a plain shape. */
export const KIND_IDLE_ACTIONS = { photo: ["tilt"], "crane-micro": ["nod-micro"] } as const satisfies Record<string, readonly IdleActionId[]>;
type IdleKind = BotShapeId | keyof typeof KIND_IDLE_ACTIONS;
export function idleActionsFor(kind: IdleKind): readonly IdleActionId[] {
  return kind in KIND_IDLE_ACTIONS ? KIND_IDLE_ACTIONS[kind as keyof typeof KIND_IDLE_ACTIONS] : SHAPE_IDLE_ACTIONS[kind as BotShapeId];
}

/* ------------------------------------------------------------------ state motions (loops while the state holds) */

interface StateMotion { state: "thinking" | "streaming" | "happy"; kind: "shape" | "crane" | "photo"; ms: number; loop: boolean; alternate?: boolean; tracks: readonly Track[] }
export const STATE_MOTIONS: readonly StateMotion[] = [
  // 思考: a slow lean-and-lift with the eyes up and to the side (stronger than the engine's ±3° wobble)
  { state: "thinking", kind: "shape", ms: 2400, loop: true, tracks: [
    body([[0, R], [25, "translate(0,-3%) rotate(-5deg)"], [50, "translate(0,-1%)"], [75, "translate(0,-3%) rotate(5deg)"], [100, R]]),
    eyes([[0, "translate(-1.6px,-1.6px)"], [50, "translate(1.6px,-1.8px)"], [100, "translate(-1.6px,-1.6px)"]])] },
  // 说话: a quick talking bob
  { state: "streaming", kind: "shape", ms: 520, loop: true, alternate: true, tracks: [body([[0, "scale(1.035,.965)"], [100, "translate(0,-3%) scale(.975,1.03)"]])] },
  // 开心 (poke / reply done): a bouncy wiggle
  { state: "happy", kind: "shape", ms: 700, loop: false, tracks: [body([[0, R], [20, "translate(0,-8%) rotate(-8deg)"], [45, "translate(0,0) rotate(7deg) scale(1.06,.94)"], [70, "rotate(-3deg)"], [100, R]])] },
  // the crane: 伸颈微摆 while thinking, a light nod while talking, a happy flap
  { state: "thinking", kind: "crane", ms: 2600, loop: true, tracks: [{ part: "head", frames: [[0, "scale(1,1.05) rotate(-3deg)"], [50, "scale(1,1.06) rotate(3deg)"], [100, "scale(1,1.05) rotate(-3deg)"]] }] },
  { state: "streaming", kind: "crane", ms: 640, loop: true, tracks: [{ part: "head", frames: [[0, R], [40, "rotate(4deg)"], [100, R]] }] },
  { state: "happy", kind: "crane", ms: 700, loop: false, tracks: [
    { part: "wingl", frames: [[0, R], [30, "rotate(-12deg)"], [60, "rotate(5deg)"], [100, R]] },
    { part: "wingr", frames: [[0, R], [30, "rotate(12deg)"], [60, "rotate(-5deg)"], [100, R]] }] },
  { state: "thinking", kind: "photo", ms: 2400, loop: true, tracks: [{ part: "photo", frames: [[0, "rotate(-4deg)"], [50, "rotate(4deg)"], [100, "rotate(-4deg)"]] }] },
  { state: "streaming", kind: "photo", ms: 560, loop: true, alternate: true, tracks: [{ part: "photo", frames: [[0, R], [100, "translate(0,-4%)"]] }] },
];
/** The uploaded photo's continuous float (on .crane-avatar-act, phase from --avatar-idle-delay). */
const PHOTO_FLOAT: Frames = [[0, R], [50, "translate(0,-4%)"], [100, R]];

/* ------------------------------------------------------------------ CSS */

const HOST = '.crane-avatar[data-motion="full"]';
const ease = "cubic-bezier(.45,.05,.35,1)";
function keyframes(name: string, frames: Frames): string {
  return `@keyframes ${name}{${frames.map(([p, t]) => `${p}%{transform:${t}}`).join("")}}`;
}

/** The whole idle-motion stylesheet (pure; tests read it). */
export function idleMotionCss(): string {
  const out: string[] = [
    ".crane-avatar-act{display:block;width:100%;height:100%;transform-origin:50% 92%}",
    ".crane-avatar-act>.crane-avatar-photo{display:block;transform-origin:50% 60%}",
    `${HOST}[data-avatar-kind="photo"] .crane-avatar-act{animation:crane-photo-float 4.6s ease-in-out infinite;animation-delay:var(--avatar-idle-delay,0s)}`,
    keyframes("crane-photo-float", PHOTO_FLOAT),
  ];
  for (const a of Object.values(ACTIONS) as IdleAction[]) {
    for (const t of a.tracks) {
      const name = `crane-idle-${a.id}-${t.part}`;
      out.push(`${HOST}[data-idle-act="${a.id}"] ${PART_SELECTOR[t.part]}{animation:${name} ${a.ms}ms ${ease} both}`);
      out.push(keyframes(name, t.frames));
    }
  }
  // state motions come last so they win over an idle action that is still playing
  for (const s of STATE_MOTIONS) {
    const attr = s.state === "happy" ? '[data-happy="true"]' : `[data-${s.state}="true"]`;
    const kind = s.kind === "crane" ? '[data-crane-rig="layers"]' : s.kind === "photo" ? '[data-avatar-kind="photo"]' : ':not([data-crane-rig="layers"]):not([data-avatar-kind="photo"])';
    for (const t of s.tracks) {
      const name = `crane-state-${s.state}-${s.kind}-${t.part}`;
      out.push(`${HOST}${kind}${attr} ${PART_SELECTOR[t.part]}{animation:${name} ${s.ms}ms ${ease} ${s.loop ? "infinite" : "both"}${s.alternate ? " alternate" : ""}}`);
      out.push(keyframes(name, t.frames));
    }
  }
  return out.join("\n");
}

/** Inject the stylesheet once per document (idempotent). */
export function ensureIdleMotionCss(doc: Document | undefined = typeof document === "undefined" ? undefined : document): void {
  if (!doc?.head || doc.head.querySelector("style[data-crane-idle-motion]")) return;
  const style = doc.createElement("style");
  style.setAttribute("data-crane-idle-motion", "");
  style.textContent = idleMotionCss();
  doc.head.appendChild(style);
}
