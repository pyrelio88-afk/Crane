/**
 * av4 shared avatar idle engine (zero dependencies).
 *
 * One module-level requestAnimationFrame scheduler drives every mounted bot avatar.
 * Each avatar registers an instance with direct element refs; the tick writes
 * transforms straight to the DOM (no React state per frame). The loop only runs
 * while at least one registered avatar is visible (IntersectionObserver, rootMargin
 * 64px) and the document is visible.
 *
 * Methods adapted (no assets / characters copied):
 *  - Saccade interval probability table: moeru-ai/airi
 *    packages/stage-ui-three/src/composables/vrm/utils/eye-motions.ts (MIT, © moeru-ai).
 *  - Additive channels + seeded mulberry32 phase + dt-driven springs:
 *    nirholas/three.ws src/idle-animation.js (Apache-2.0).
 *  - Idle pool scheduler idea: clippy.js (method only). Blink split / lid floor:
 *    grokbot-web (BSD-3, timing only).
 */

/* ------------------------------------------------------------------ seeded random */

/** mulberry32 PRNG (public domain). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32-bit string hash. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

type Rng = () => number;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const uniform = (rng: Rng, a: number, b: number) => lerp(a, b, rng());
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/* ------------------------------------------------------------------ distributions (spec §2.1–2.2) */

/** Blink interval in seconds: 70% U(2.5,5.5), 20% U(5.5,9), 10% U(0.8,2.5). */
export function sampleBlinkInterval(rng: Rng): number {
  const r = rng();
  if (r < 0.7) return uniform(rng, 2.5, 5.5);
  if (r < 0.9) return uniform(rng, 5.5, 9);
  return uniform(rng, 0.8, 2.5);
}
export const DOUBLE_BLINK_P = 0.12;
/** Reduced motion: blinks only, every 4–8 s. */
export function sampleReducedBlinkInterval(rng: Rng): number { return uniform(rng, 4, 8); }

/** Blink timing (seconds): close 70 ms ease-in, hold 30 ms, open 120 ms ease-out. */
export const BLINK = { close: 0.07, hold: 0.03, open: 0.12, floor: 0.04, lag: 0.01 } as const;
/** Sample rate of the idle eye micro-drift (writes between saccades are held to this). */
export const DRIFT_HZ = 10;
export const BLINK_TOTAL = BLINK.close + BLINK.hold + BLINK.open;
/** Lid closure in [0, 1-floor] at `t` seconds into a blink of speed `k` (k=2 → twice as slow). */
export function blinkClosure(t: number, k = 1): number {
  const c = BLINK.close * k, h = BLINK.hold * k, o = BLINK.open * k;
  const max = 1 - BLINK.floor;
  if (t <= 0) return 0;
  if (t < c) { const x = t / c; return max * x * x; }
  if (t < c + h) return max;
  if (t < c + h + o) { const x = (t - c - h) / o; return max * (1 - (1 - (1 - x) * (1 - x))); }
  return 0;
}

/** airi saccade table (MIT): P for buckets 0.8 s, 1.2 s, … in 0.4 s steps; the rest falls in the last bucket. */
export const SACCADE_P = [0.075, 0.11, 0.125, 0.14, 0.125, 0.05, 0.04, 0.03, 0.02] as const;
export function sampleSaccadeInterval(rng: Rng): number {
  const r = rng();
  let acc = 0;
  let bucket: number = SACCADE_P.length;
  for (let i = 0; i < SACCADE_P.length; i++) { acc += SACCADE_P[i]; if (r < acc) { bucket = i; break; } }
  return 0.8 + bucket * 0.4 + rng() * 0.4;
}

export type FidgetId = "tilt" | "look" | "flap" | "hop" | "tail" | "preen" | "stretch";
export const FIDGETS: ReadonlyArray<{ id: FidgetId; p: number }> = [
  { id: "tilt", p: 0.26 }, { id: "look", p: 0.18 }, { id: "flap", p: 0.18 }, { id: "hop", p: 0.12 },
  { id: "tail", p: 0.12 }, { id: "preen", p: 0.08 }, { id: "stretch", p: 0.06 },
];
/** Fidget pick: never the same twice in a row (one re-roll), stretch only after 30 s idle, `allowed` filters by rig. */
export function pickFidget(rng: Rng, last: FidgetId | null, idleFor: number, allowed?: (id: FidgetId) => boolean): FidgetId {
  const roll = (): FidgetId => {
    let r = rng();
    for (const f of FIDGETS) { if (r < f.p) return f.id; r -= f.p; }
    return "tilt";
  };
  const ok = (id: FidgetId) => (id !== "stretch" || idleFor > 30) && (!allowed || allowed(id));
  let pick = roll();
  if (pick === last || !ok(pick)) pick = roll();
  if (!ok(pick)) pick = "tilt";
  return pick;
}
/** Next fidget delay: U(7, 15) s, ×1.6 at ≤32 px. */
export function sampleFidgetDelay(rng: Rng, size: number): number { return uniform(rng, 7, 15) * (size <= 32 ? 1.6 : 1); }

/** Breath period 3.6 s ±15% seeded. */
export function breathPeriod(rng: Rng): number { return 3.6 * uniform(rng, 0.85, 1.15); }
/** Breath amplitude by size tier. */
export function breathAmplitude(size: number): number { return size <= 32 ? 0.045 : size <= 48 ? 0.035 : size <= 90 ? 0.03 : 0.025; }
/**
 * R1-14: wrap-transform body amplitudes, named so envelope tests compute from the engine (values and arithmetic order unchanged — frozen).
 * Breath: s<0 → s·exhale; sx = 1 − widthRatio·A·s; ty = −liftRatio·A·s·size px; A·asleepGain asleep; sy·(1 + blinkSquish·closure); talk sy ± talkSquash.
 * Tilt deg: thinking ±thinkTiltDeg; drowsy drowsyTiltDeg·side·0.5; asleep asleepTiltDeg·side; hover lean·hoverLeanDeg; fidget U(min, max); look ±lookTiltDeg.
 * Pivot: translateY(−pivotPct%) rotate translateY(pivotPct%) about transform-origin 50% 92%. */
export const BODY_MOTION = {
  exhale: 0.6, widthRatio: 0.55, liftRatio: 0.3, asleepGain: 1.3, blinkSquish: 0.01, talkSquash: 0.015, pivotPct: 32,
  thinkTiltDeg: 3, drowsyTiltDeg: 4, asleepTiltDeg: 6, hoverLeanDeg: 4, fidgetTiltMinDeg: 6, fidgetTiltMaxDeg: 10, lookTiltDeg: 3,
} as const;
/** Continuous channels at 30 fps for ≤32 px avatars. */
export function frameInterval(size: number): number { return size <= 32 ? 1 / 30 : 0; }

export type MotionMode = "full" | "blink" | "none";
/** `still` freezes everything; prefers-reduced-motion keeps blinks only. */
export function motionMode(reduced: boolean, still: boolean): MotionMode { return still ? "none" : reduced ? "blink" : "full"; }

/** Doze thresholds (seconds since last activity): 45 s sidebar (≤32 px), 90 s otherwise. */
export function drowsyAfter(size: number): number { return size <= 32 ? 45 : 90; }
export const ASLEEP_AFTER_DROWSY = 12;

/* ------------------------------------------------------------------ springs */

export interface Spring { x: number; v: number; k: number; c: number }
export const spring = (k = 180, c = 11): Spring => ({ x: 0, v: 0, k, c });
/** Semi-implicit Euler step toward `target`. */
export function stepSpring(s: Spring, target: number, dt: number): number {
  s.v += (s.k * (target - s.x) - s.c * s.v) * dt;
  s.x += s.v * dt;
  return s.x;
}

/* ------------------------------------------------------------------ instance */

export interface AvatarRig {
  wrap: HTMLElement | null;
  eyes: Array<{ lid: SVGGElement; pupil: SVGGElement; cx: number; cy: number }>;
  wings: SVGGElement[];
  crest: SVGGElement | null;
  crown: SVGGElement | null;
  tail: SVGGElement | null;
}

/** rv-fix: put every part the engine writes back to its rest pose (teardown / `still`), so nothing freezes mid-blink or mid-flap. */
export function resetRig(rig: AvatarRig): void {
  rig.wrap?.style.removeProperty("transform");
  for (const e of rig.eyes) { e.lid.removeAttribute("transform"); e.pupil.removeAttribute("transform"); }
  for (const w of rig.wings) w.removeAttribute("transform");
  rig.crest?.removeAttribute("transform");
  rig.crown?.removeAttribute("transform");
  rig.tail?.removeAttribute("transform");
}

export interface AvatarInputs {
  size: number;
  mode: MotionMode;
  thinking: boolean;
  streaming: boolean;
  hovered: boolean;
  /** Pointer gaze in [-1,1]², or null when not following. */
  gaze: [number, number] | null;
  /** Hover lean direction (-1..1). */
  lean: number;
}

type Reaction = { kind: "hop" | "poke" | "wake" | "done"; t: number } | null;

export class AvatarInstance {
  readonly rng: Rng;
  readonly rig: AvatarRig;
  inputs: AvatarInputs;
  visible = true;
  host: Element | null = null;
  onBlink?: (on: boolean) => void;
  onHappy?: (on: boolean) => void;

  // timing
  t = 0;
  private lastContinuous = -1;
  readonly breathT: number;
  readonly phase: number;
  readonly side: number;
  private nextBlink: number;
  private blinkStart = -10;
  private blinkK = 1;
  private pendingDouble = -1;
  private nextSaccade: number;
  private sacFrom: [number, number] = [0, 0];
  private sacTo: [number, number] = [0, 0];
  private sacStart = -10;
  private nextFidget: number;
  private fidget: { id: FidgetId; t: number; dir: number; hold: number; amp: number } | null = null;
  private lastFidget: FidgetId | null = null;
  private lastReactionEnd = -10;
  lastActivity = 0;
  private dozing: "awake" | "drowsy" | "asleep" = "awake";
  private reaction: Reaction = null;
  private happyUntil = -1;
  private talk = 0;
  private wasStreaming = false;
  private blinkOn = false;
  // springs
  private sTilt = spring(120, 14);
  private sScale = spring(220, 16);
  private sGazeX = spring(260, 24);
  private sGazeY = spring(260, 24);
  private sCrest = spring(180, 11);
  private sCrown = spring(260, 18);
  private sTail = spring(180, 11);
  private sWing = spring(180, 11);
  private prevTy = 0;
  // last written (skip tiny writes)
  private wWrap = "";
  private wEyes: string[] = [];
  private wAcc: string[] = ["", "", "", ""];

  constructor(seed: string, rig: AvatarRig, inputs: AvatarInputs) {
    this.rng = mulberry32(hashSeed(seed));
    this.rig = rig;
    this.inputs = inputs;
    this.breathT = breathPeriod(this.rng);
    this.phase = this.rng() * this.breathT;
    this.side = this.rng() < 0.5 ? -1 : 1;
    this.nextBlink = 0.4 + this.rng() * sampleBlinkInterval(this.rng);
    this.nextSaccade = sampleSaccadeInterval(this.rng) * this.rng();
    this.nextFidget = sampleFidgetDelay(this.rng, inputs.size);
  }

  get doze() { return this.dozing; }
  get blinking() { return this.blinkOn; }

  /** External activity (hover, poke, message): wakes a dozing avatar. */
  activity() {
    this.wake();
    if (this.dozing !== "awake") {
      this.dozing = "awake";
      this.reaction = { kind: "wake", t: this.t + this.rng() * 0.4 };
    }
    this.lastActivity = this.t;
  }
  react(kind: "hop" | "poke" | "done") {
    if (this.inputs.mode === "none") return;
    this.activity();
    if (this.inputs.mode === "blink") { // reduced motion: face crossfade only
      if (kind !== "hop") this.setHappy(this.t + 0.7);
      return;
    }
    this.reaction = { kind, t: this.t };
    if (kind !== "hop") this.setHappy(this.t + (kind === "done" ? 0.6 : 0.7));
  }
  /** Set by the scheduler: asks it to resume frames (it may be sleeping between reduced-motion blinks). */
  onWake?: () => void;
  wake() { this.onWake?.(); }
  /**
   * rv-fix: seconds until this avatar next needs a frame. Full motion always needs one (0). Reduced motion ("blink")
   * only needs frames during a blink / happy crossfade, so the scheduler can sleep until the next blink.
   */
  idleSeconds(): number {
    if (this.inputs.mode !== "blink") return 0;
    if (this.blinkOn || this.happyUntil > 0 || this.pendingDouble > 0) return 0;
    if (this.t - this.blinkStart < BLINK_TOTAL * this.blinkK + BLINK.lag + 0.05) return 0; // let the reopened pose be written
    if (this.wasStreaming !== this.inputs.streaming) return 0;
    return Math.max(0, this.nextBlink - this.t);
  }
  /** Advance the clock without writing (time slept by the scheduler). */
  advance(seconds: number) { if (seconds > 0) this.t += seconds; }
  private setHappy(until: number) { this.happyUntil = until; this.onHappy?.(true); }
  private startBlink(k = 1) {
    if (this.t - this.blinkStart < BLINK_TOTAL * this.blinkK) return;
    this.blinkStart = this.t;
    this.blinkK = k;
  }
  /** Forced blink with probability p (gaze shift, landing, hover enter). */
  maybeBlink(p: number) { if (this.inputs.mode !== "none" && this.rng() < p) { this.startBlink(this.dozing === "drowsy" ? 2 : 1); this.wake(); } }

  /** Advance by dt seconds and write the DOM. */
  step(dt: number) {
    const inp = this.inputs;
    if (inp.mode === "none") return;
    this.t += dt;
    const t = this.t;
    const full = inp.mode === "full";

    // ---- doze state
    if (full && !inp.hovered && !inp.thinking && !inp.streaming) {
      const idle = t - this.lastActivity;
      const d = drowsyAfter(inp.size);
      this.dozing = idle > d + ASLEEP_AFTER_DROWSY ? "asleep" : idle > d ? "drowsy" : "awake";
    } else if (this.dozing !== "awake") this.activity();
    if (inp.thinking || inp.streaming || inp.hovered) this.lastActivity = t;
    if (this.wasStreaming && !inp.streaming) this.react("done");
    this.wasStreaming = inp.streaming;

    // ---- blink scheduler (time-exact)
    if (t >= this.nextBlink && this.dozing !== "asleep") {
      this.startBlink(this.dozing === "drowsy" ? 2 : 1);
      let iv = full ? sampleBlinkInterval(this.rng) : sampleReducedBlinkInterval(this.rng);
      if (this.dozing === "drowsy") iv *= 1.5;
      if (inp.thinking) iv *= 0.7;
      if (full && this.rng() < DOUBLE_BLINK_P) this.pendingDouble = t + BLINK_TOTAL + uniform(this.rng, 0.16, 0.24);
      this.nextBlink = t + iv;
    }
    if (this.pendingDouble > 0 && t >= this.pendingDouble) { this.pendingDouble = -1; this.startBlink(this.blinkK); }
    const bt = t - this.blinkStart;
    const closeL = blinkClosure(bt, this.blinkK);
    const closeR = blinkClosure(bt - BLINK.lag, this.blinkK);
    const on = closeL > 0.5;
    if (on !== this.blinkOn) { this.blinkOn = on; this.onBlink?.(on); }
    if (this.happyUntil > 0 && t > this.happyUntil) { this.happyUntil = -1; this.onHappy?.(false); }

    // ---- continuous channels (30 fps at ≤32 px)
    const fi = frameInterval(inp.size);
    const writeContinuous = !fi || t - this.lastContinuous >= fi - 1e-4;
    let restLid = 0;
    if (this.dozing === "drowsy") restLid = 0.55;
    else if (this.dozing === "asleep") restLid = 0.96;

    if (!full) {
      this.writeEyes(Math.max(closeL, restLid), Math.max(closeR, restLid), 0, 0, closeL);
      return;
    }

    // saccades / gaze target
    let gx = 0, gy = 0;
    if (inp.gaze) { gx = inp.gaze[0] * 2; gy = inp.gaze[1] * 1.4; }
    else if (inp.thinking) { gx = -0.6 * 1.6; gy = -0.5 * 1.0; }
    else {
      if (t >= this.nextSaccade && this.dozing === "awake") {
        this.sacFrom = [this.sacTo[0], this.sacTo[1]];
        if (this.rng() < 0.55) { const a = this.rng() * Math.PI * 2, r = this.rng() * 0.15; this.sacTo = [Math.cos(a) * r, Math.sin(a) * r]; }
        else { const a = this.rng() * Math.PI * 2, r = Math.sqrt(this.rng()); this.sacTo = [Math.cos(a) * r, Math.sin(a) * r * 0.6]; }
        if (Math.hypot(this.sacTo[0] - this.sacFrom[0], this.sacTo[1] - this.sacFrom[1]) > 0.6) this.maybeBlink(0.35);
        this.sacStart = t;
        this.nextSaccade = t + sampleSaccadeInterval(this.rng);
      }
      const k = clamp((t - this.sacStart) / 0.075, 0, 1);
      gx = lerp(this.sacFrom[0], this.sacTo[0], k) * 1.6;
      gy = lerp(this.sacFrom[1], this.sacTo[1], k) * 1.0;
      // micro-drift ±0.15 at 0.5 Hz, sampled at 10 Hz (rv-fix): between saccades the pupils are written ≤10×/s, not every frame.
      gx += Math.sin(Math.floor(t * DRIFT_HZ) / DRIFT_HZ * Math.PI + this.phase) * 0.15;
    }

    // ---- fidgets
    let tilt = 0, sx = 1, sy = 1, ty = 0, wing = 0, crestS = 1, tailRot = 0, squint = 0;
    if (!this.fidget && !this.reaction && this.dozing === "awake" && !inp.hovered && !inp.thinking && !inp.streaming
      && t >= this.nextFidget && t - this.lastReactionEnd > 2) {
      const id = pickFidget(this.rng, this.lastFidget, t - this.lastActivity, (f) => (f !== "tail" || !!this.rig.tail) && (f !== "flap" || this.rig.wings.length > 0) && (f !== "preen" || !!(this.rig.crest || this.rig.crown)));
      this.fidget = { id, t, dir: this.rng() < 0.5 ? -1 : 1, hold: uniform(this.rng, 0.8, 1.6), amp: uniform(this.rng, BODY_MOTION.fidgetTiltMinDeg, BODY_MOTION.fidgetTiltMaxDeg) };
      this.lastFidget = id;
    }
    if (this.fidget) {
      const f = this.fidget, ft = t - f.t;
      let done = false;
      switch (f.id) {
        case "tilt": { const dur = 0.35 + f.hold + 0.35; const amp = f.dir * f.amp;
          tilt = ft < 0.35 + f.hold ? amp : 0; gx += f.dir * 0.8 * (ft < 0.35 + f.hold ? 1 : 0); done = ft > dur + 0.4; break; }
        case "look": { const ph = ft < 0.5 ? -1 : ft < 1.0 ? 1 : 0; gx = ph * 1.6; tilt = ph * BODY_MOTION.lookTiltDeg; done = ft > 1.4; break; }
        case "flap": { const n = f.hold > 1.2 ? 3 : 2, dur = n / 7; const x = ft / dur;
          if (x < 1) { const w = Math.sin(Math.PI * ((ft * 7) % 1)); wing = -28 * w; sy = 1 + 0.03 * w; } done = x >= 1; break; }
        case "hop": { const r = hopCurve(ft, 1); ty = r.ty; sx = r.sx; sy = r.sy; done = ft > 0.85;
          if (done) this.maybeBlink(0.6); break; }
        case "tail": { const dur = 2 / 1.6; tailRot = ft < dur ? 14 * Math.sin(2 * Math.PI * 1.6 * ft) : 0; done = ft > dur; break; }
        case "preen": { crestS = ft < 0.4 ? 1.15 : 1; squint = ft < 0.4 ? 0.3 : 0; done = ft > 0.9; break; }
        case "stretch": { sy = ft < 0.6 ? 1.1 : 1; sx = ft < 0.6 ? 0.95 : 1; squint = ft < 0.6 ? 0.2 : 0; done = ft > 1.2; break; }
      }
      if (done) { this.fidget = null; this.nextFidget = t + sampleFidgetDelay(this.rng, inp.size); }
    }

    // ---- reactions (interrupt fidgets)
    if (this.reaction && t >= this.reaction.t) {
      const rt = t - this.reaction.t;
      const kind = this.reaction.kind;
      this.fidget = null;
      const r = kind === "poke" ? pokeCurve(rt) : hopCurve(rt, kind === "wake" ? 0.5 : 1);
      ty = r.ty; sx = r.sx; sy = r.sy;
      if (kind === "poke" || kind === "done") wing = rt < 0.3 ? -24 * Math.sin((rt / 0.3) * Math.PI * 2) ** 2 : 0;
      if (kind === "wake" && (Math.abs(rt - 0.0) < dt || Math.abs(rt - 0.22) < dt)) this.startBlink(0.5);
      if (rt > 0.85) { this.reaction = null; this.lastReactionEnd = t; this.nextFidget = Math.max(this.nextFidget, t + 2); }
    }

    // ---- states
    if (inp.thinking) tilt += BODY_MOTION.thinkTiltDeg * Math.sin((2 * Math.PI * t) / 1.6);
    if (inp.streaming) { this.talk = Math.min(1, this.talk + dt * 4); } else this.talk = Math.max(0, this.talk - dt / 0.4);
    if (this.talk > 0) sy *= 1 + BODY_MOTION.talkSquash * this.talk * Math.sin(2 * Math.PI * 2.2 * t);
    if (this.dozing === "drowsy") tilt += BODY_MOTION.drowsyTiltDeg * this.side * 0.5;
    if (this.dozing === "asleep") tilt += BODY_MOTION.asleepTiltDeg * this.side;

    // hover: lean + 6% grow + crest lift
    const hoverScale = stepSpring(this.sScale, inp.hovered ? 0.06 : 0, dt);
    if (inp.hovered) { tilt += clamp(inp.lean, -1, 1) * BODY_MOTION.hoverLeanDeg; crestS *= 1.1; }
    const tiltNow = stepSpring(this.sTilt, tilt, dt);

    // breath (shaped, volume preserving)
    const T = this.breathT * (this.dozing === "asleep" ? 5.5 / 3.6 : this.dozing === "drowsy" ? 1.3 : 1) * (inp.thinking ? 0.8 : 1);
    const A = breathAmplitude(inp.size) * (this.dozing === "asleep" ? BODY_MOTION.asleepGain : 1);
    let s = Math.sin((2 * Math.PI * (t + this.phase)) / T);
    if (s < 0) s *= BODY_MOTION.exhale;
    const blinkSquish = 1 + BODY_MOTION.blinkSquish * (closeL / (1 - BLINK.floor));
    const bsy = (1 + A * s) * sy * blinkSquish;
    const bsx = (1 - BODY_MOTION.widthRatio * A * s) * sx;
    const bty = -BODY_MOTION.liftRatio * A * s * inp.size + ty * inp.size;
    const g = 1 + hoverScale;

    // pupils follow pointer with spring; saccades are near-instant (handled by the 75 ms tween above)
    const px = inp.gaze ? stepSpring(this.sGazeX, gx, dt) : (this.sGazeX.x = gx, this.sGazeX.v = 0, gx);
    const py = inp.gaze ? stepSpring(this.sGazeY, gy, dt) : (this.sGazeY.x = gy, this.sGazeY.v = 0, gy);
    const dip = closeL > 0 ? 0.5 : 0;

    // accessory springs from root vertical velocity + tilt (spec §2.4)
    const vel = dt > 0 ? (bty - this.prevTy) / dt : 0;
    this.prevTy = bty;
    const crestA = stepSpring(this.sCrest, -0.05 * vel - 0.6 * tiltNow + (this.dozing === "asleep" ? 10 : 0), dt);
    const crownA = stepSpring(this.sCrown, -0.02 * vel - 0.3 * tiltNow, dt);
    const tailA = stepSpring(this.sTail, 0.04 * vel + 0.8 * tiltNow + tailRot, dt);
    const wingA = stepSpring(this.sWing, 0.03 * vel - 4 * Math.max(0, s), dt) + wing;

    if (writeContinuous) {
      this.lastContinuous = t;
      const tr = `translate3d(0,${bty.toFixed(2)}px,0) translateY(-${BODY_MOTION.pivotPct}%) rotate(${tiltNow.toFixed(2)}deg) translateY(${BODY_MOTION.pivotPct}%) scale(${(bsx * g).toFixed(4)},${(bsy * g).toFixed(4)})`;
      if (tr !== this.wWrap && this.rig.wrap) { this.rig.wrap.style.transform = tr; this.wWrap = tr; }
      this.writeAcc(0, this.rig.crest, `rotate(${crestA.toFixed(1)}) scale(1 ${crestS.toFixed(3)})`);
      this.writeAcc(1, this.rig.crown, `rotate(${crownA.toFixed(1)})`);
      this.writeAcc(2, this.rig.tail, `rotate(${tailA.toFixed(1)})`);
      const wt = `rotate(${wingA.toFixed(1)})`;
      if (wt !== this.wAcc[3]) { for (const w of this.rig.wings) w.setAttribute("transform", wt); this.wAcc[3] = wt; }
    }
    const lidBase = Math.max(restLid, squint);
    this.writeEyes(Math.max(closeL, lidBase), Math.max(closeR, lidBase), px, py + dip, closeL);
  }

  private writeAcc(i: number, el: SVGGElement | null, tr: string) {
    if (!el || tr === this.wAcc[i]) return;
    el.setAttribute("transform", tr);
    this.wAcc[i] = tr;
  }
  private writeEyes(cl: number, cr: number, px: number, py: number, _c: number) {
    const eyes = this.rig.eyes;
    for (let i = 0; i < eyes.length; i++) {
      const e = eyes[i];
      const c = i === 0 ? cl : cr;
      const sy = (1 - c).toFixed(3);
      const lid = `translate(0 ${e.cy}) scale(1 ${sy}) translate(0 ${-e.cy})`;
      const pupil = `translate(${px.toFixed(2)} ${py.toFixed(2)})`;
      const key = lid + pupil;
      if (this.wEyes[i] === key) continue;
      this.wEyes[i] = key;
      e.lid.setAttribute("transform", lid);
      e.pupil.setAttribute("transform", pupil);
    }
  }
}

/** Hop (spec §2.2): anticipation 90 ms, launch 160 ms, fall 140 ms, land squash 60 ms, spring back ~0.4 s. ty in fractions of size. */
export function hopCurve(t: number, amp: number): { ty: number; sx: number; sy: number } {
  const H = -0.14 * amp;
  if (t < 0.09) { const x = t / 0.09; return { ty: 0, sx: lerp(1, 1.08, x), sy: lerp(1, 0.9, x) }; }
  if (t < 0.25) { const x = (t - 0.09) / 0.16, e = 1 - (1 - x) * (1 - x); return { ty: H * e, sx: lerp(1.08, 0.94, Math.min(1, x * 2)), sy: lerp(0.9, 1.08, Math.min(1, x * 2)) }; }
  if (t < 0.39) { const x = (t - 0.25) / 0.14; return { ty: H * (1 - x * x), sx: lerp(0.94, 1, x), sy: lerp(1.08, 1, x) }; }
  if (t < 0.45) { const x = (t - 0.39) / 0.06; return { ty: 0, sx: lerp(1, 1.1, x), sy: lerp(1, 0.88, x) }; }
  const x = t - 0.45, d = Math.exp(-x * 9) * Math.cos(x * 22);
  return { ty: 0, sx: 1 + 0.1 * d, sy: 1 - 0.12 * d };
}
/** Click squash-hop: .86/1.12 for 70 ms → spring to 1 (bounce .5) with a 6% hop. */
export function pokeCurve(t: number): { ty: number; sx: number; sy: number } {
  if (t < 0.07) { const x = t / 0.07; return { ty: 0, sx: lerp(1, 1.12, x), sy: lerp(1, 0.86, x) }; }
  const x = t - 0.07, d = Math.exp(-x * 7) * Math.cos(x * 20);
  return { ty: -0.06 * Math.max(0, Math.sin(Math.min(1, x / 0.35) * Math.PI)), sx: 1 + 0.12 * d, sy: 1 - 0.14 * d };
}

/* ------------------------------------------------------------------ scheduler */

export interface SchedulerEnv {
  raf: (cb: (now: number) => void) => number;
  caf: (id: number) => void;
}

export class AvatarScheduler {
  readonly items = new Set<AvatarInstance>();
  private frame = 0;
  private last = -1;
  private hidden = false;
  /** rv-fix: reduced-motion sleep between blinks (no rAF while every visible avatar is idle). */
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sleptAt = 0;
  constructor(private env: SchedulerEnv) {}
  get running() { return this.frame !== 0 || this.timer !== null; }
  /** True while the loop is parked on a timer (no rAF pending). */
  get sleeping() { return this.timer !== null; }
  register(inst: AvatarInstance) { this.items.add(inst); inst.onWake = () => this.update(); this.update(); }
  unregister(inst: AvatarInstance) { this.items.delete(inst); if (inst.onWake) inst.onWake = undefined; this.update(); }
  setVisible(inst: AvatarInstance, v: boolean) { inst.visible = v; this.update(); }
  setDocumentHidden(h: boolean) { this.hidden = h; this.update(); }
  private wanted() {
    if (this.hidden) return false;
    for (const i of this.items) if (i.visible && i.inputs.mode !== "none") return true;
    return false;
  }
  /** Seconds every visible avatar can go without a frame (0 = keep the rAF loop). */
  private idleFor() {
    let idle = Infinity;
    for (const i of this.items) if (i.visible && i.inputs.mode !== "none") idle = Math.min(idle, i.idleSeconds());
    return idle;
  }
  private clearTimer() { if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; } }
  /** Leave the timer sleep: credit the slept time to every visible avatar, then resume frames. */
  private resume() {
    if (this.timer !== null) { this.clearTimer(); this.creditSleep(); }
    this.last = -1;
    this.frame = this.env.raf(this.tick);
  }
  private creditSleep() {
    const slept = Math.max(0, (Date.now() - this.sleptAt) / 1000);
    for (const i of this.items) if (i.visible) i.advance(slept);
  }
  private onTimer = () => { this.timer = null; this.creditSleep(); this.last = -1; this.frame = this.env.raf(this.tick); };
  update() {
    const want = this.wanted();
    if (want && !this.frame && !this.ticking) this.resume();
    else if (!want) { this.clearTimer(); if (this.frame) { this.env.caf(this.frame); this.frame = 0; } }
  }
  /** One frame: dt clamped to ≤50 ms (tab return). */
  private ticking = false;
  tick = (now: number) => {
    // A synchronous rAF (test mocks call back inline) must not recurse: drop the nested frame.
    if (this.ticking) { this.frame = 0; return; }
    this.ticking = true;
    this.frame = 0;
    const dt = this.last < 0 ? 1 / 60 : clamp((now - this.last) / 1000, 0, 0.05);
    this.last = now;
    try {
      for (const i of this.items) if (i.visible) i.step(dt);
      if (this.wanted()) {
        const idle = this.idleFor();
        if (idle > 0.05 && Number.isFinite(idle)) { this.sleptAt = Date.now(); this.timer = setTimeout(this.onTimer, idle * 1000); }
        else this.frame = this.env.raf(this.tick); // a synchronous nested call returns early above
      }
    } finally { this.ticking = false; }
  };
}

/* ------------------------------------------------------------------ browser singleton */

let shared: AvatarScheduler | null = null;
let observer: IntersectionObserver | null = null;
const byEl = new WeakMap<Element, AvatarInstance>();

export function sharedScheduler(): AvatarScheduler {
  if (shared) return shared;
  const hasRaf = typeof window !== "undefined" && typeof window.requestAnimationFrame === "function";
  shared = new AvatarScheduler(hasRaf
    ? { raf: (cb) => window.requestAnimationFrame(cb), caf: (id) => window.cancelAnimationFrame(id) }
    : { raf: (cb) => setTimeout(() => cb(Date.now()), 16) as unknown as number, caf: (id) => clearTimeout(id) });
  if (typeof document !== "undefined") {
    const sync = () => shared?.setDocumentHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", sync);
    sync();
  }
  return shared;
}

/** Register an avatar with the shared loop; returns the unregister function. */
export function attachAvatar(inst: AvatarInstance, host: Element | null): () => void {
  const sch = sharedScheduler();
  inst.host = host;
  if (host && typeof IntersectionObserver === "function") {
    if (!observer) {
      observer = new IntersectionObserver((entries) => {
        for (const e of entries) { const i = byEl.get(e.target); if (i) sch.setVisible(i, e.isIntersecting); }
      }, { rootMargin: "64px" });
    }
    byEl.set(host, inst);
    observer.observe(host);
  }
  sch.register(inst);
  return () => {
    if (host && observer) { observer.unobserve(host); byEl.delete(host); }
    sch.unregister(inst);
  };
}
