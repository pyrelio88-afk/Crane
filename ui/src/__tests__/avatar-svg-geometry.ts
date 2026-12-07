/**
 * R1-13 test helper: geometry and motion probes for the SVG Bot avatar (CraneBotAvatar), used by the tests that
 * used to assert the deleted Canvas mark (BotMotionAvatar / botFaceMark / botMark3d). Read-only: it samples
 * AVATAR_GEOMETRY (100×100 view box) and drives the shared idle engine's instances; it never changes either.
 */
import { AVATAR_BODY_SCALE, AVATAR_GEOMETRY } from "../components/CraneBotAvatar.tsx";
import { AvatarInstance, BODY_MOTION, breathAmplitude, sharedScheduler, type AvatarRig } from "../avatar/idleEngine.ts";
import { AVATAR_SHAPES, type BotShapeId } from "../lib/bot-appearance.ts";

type Pt = [number, number];

/** Flatten an absolute SVG path (M L H V Q C A Z — what AVATAR_GEOMETRY uses) into a closed polygon. */
export function sampleSvgPath(d: string, steps = 24): Pt[] {
  const t = d.match(/[A-Za-z]|-?\d*\.?\d+(?:e-?\d+)?/g) ?? [];
  const out: Pt[] = [];
  let i = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  const n = () => Number(t[i++]);
  while (i < t.length) {
    if (/[A-Za-z]/.test(t[i])) {
      cmd = t[i++];
      if (cmd === "Z" || cmd === "z") continue;
    }
    if (cmd === "M" || cmd === "L") {
      cx = n(); cy = n(); out.push([cx, cy]);
    } else if (cmd === "H") {
      cx = n(); out.push([cx, cy]);
    } else if (cmd === "V") {
      cy = n(); out.push([cx, cy]);
    } else if (cmd === "Q") {
      const x1 = n(), y1 = n(), x = n(), y = n();
      for (let k = 1; k <= steps; k++) { const s = k / steps, u = 1 - s; out.push([u * u * cx + 2 * u * s * x1 + s * s * x, u * u * cy + 2 * u * s * y1 + s * s * y]); }
      cx = x; cy = y;
    } else if (cmd === "C") {
      const x1 = n(), y1 = n(), x2 = n(), y2 = n(), x = n(), y = n();
      for (let k = 1; k <= steps; k++) {
        const s = k / steps, u = 1 - s;
        out.push([u * u * u * cx + 3 * u * u * s * x1 + 3 * u * s * s * x2 + s * s * s * x, u * u * u * cy + 3 * u * u * s * y1 + 3 * u * s * s * y2 + s * s * s * y]);
      }
      cx = x; cy = y;
    } else if (cmd === "A") {
      // Circular arcs only: AVATAR_GEOMETRY uses `A` for rounded corners (sparkle) with rx = ry, so the x-axis
      // rotation is irrelevant. An elliptical arc would be sampled wrongly — fail loudly instead.
      const r = n(); const ry = n(); n();
      if (r !== ry) throw new Error(`elliptical arc (rx ${r} ≠ ry ${ry}) not supported in ${d}`);
      const large = n(); const sweep = n(); const x = n(), y = n();
      const mx = (cx + x) / 2, my = (cy + y) / 2, dx = x - cx, dy = y - cy, half = Math.hypot(dx, dy) / 2;
      const h = Math.sqrt(Math.max(0, r * r - half * half));
      const sgn = large !== sweep ? 1 : -1;
      const ox = mx - (sgn * h * dy) / (2 * half), oy = my + (sgn * h * dx) / (2 * half);
      const a0 = Math.atan2(cy - oy, cx - ox);
      let a1 = Math.atan2(y - oy, x - ox);
      if (sweep && a1 < a0) a1 += 2 * Math.PI;
      if (!sweep && a1 > a0) a1 -= 2 * Math.PI;
      for (let k = 1; k <= steps; k++) { const a = a0 + ((a1 - a0) * k) / steps; out.push([ox + r * Math.cos(a), oy + r * Math.sin(a)]); }
      cx = x; cy = y;
    } else {
      throw new Error(`unsupported path command ${cmd} in ${d}`);
    }
  }
  return out;
}

/** One closed polygon per silhouette part (circles sampled at 96 points), in view-box units before the fit transform. */
function shapePolygons(shape: BotShapeId): Pt[][] {
  return AVATAR_GEOMETRY[shape].parts.map((p) => p.kind === "circle"
    ? Array.from({ length: 96 }, (_, a): Pt => [p.cx + p.r * Math.cos((a / 96) * 2 * Math.PI), p.cy + p.r * Math.sin((a / 96) * 2 * Math.PI)])
    : sampleSvgPath(p.d));
}

function inPolygon(poly: Pt[], x: number, y: number): boolean {
  let ins = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[j];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) ins = !ins;
  }
  return ins;
}

/** Union of the parts (the painted body, which is also the clip path). */
export function insideShape(shape: BotShapeId, x: number, y: number, polys = shapePolygons(shape)): boolean {
  return polys.some((p) => inPolygon(p, x, y));
}

const outlineCache = new Map<BotShapeId, Array<[number, number, number, number]>>();
/** Segments of the union's boundary (an edge buried inside another lobe is not outline). */
function outlineSegments(shape: BotShapeId): Array<[number, number, number, number]> {
  const hit = outlineCache.get(shape);
  if (hit) return hit;
  const polys = shapePolygons(shape);
  const segs: Array<[number, number, number, number]> = [];
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [ax, ay] = poly[j];
      const [bx, by] = poly[i];
      const mx = (ax + bx) / 2, my = (ay + by) / 2;
      if (polys.some((other) => other !== poly && inPolygon(other, mx, my))) continue;
      segs.push([ax, ay, bx, by]);
    }
  }
  outlineCache.set(shape, segs);
  return segs;
}

/** Distance from (x, y) to the nearest point of the silhouette outline. */
export function distanceToOutline(shape: BotShapeId, x: number, y: number): number {
  let best = Infinity;
  for (const [ax, ay, bx, by] of outlineSegments(shape)) {
    const vx = bx - ax, vy = by - ay;
    const len2 = vx * vx + vy * vy || 1;
    const s = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / len2));
    best = Math.min(best, Math.hypot(x - ax - s * vx, y - ay - s * vy));
  }
  return best;
}

/** Raster stats on a `step`-unit grid (cell centres) over the view box: bbox, filled share of the bbox, area centroid. */
type ShapeStats = { left: number; right: number; top: number; bottom: number; width: number; height: number; aspect: number; fill: number; centroid: Pt };
const statsCache = new Map<string, ShapeStats>();
export function shapeStats(shape: BotShapeId, step = 0.5): ShapeStats {
  const key = `${shape}@${step}`;
  const hit = statsCache.get(key);
  if (hit) return hit;
  const polys = shapePolygons(shape);
  let n = 0, sx = 0, sy = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let x = step / 2; x < 100; x += step)
    for (let y = step / 2; y < 100; y += step)
      if (insideShape(shape, x, y, polys)) {
        n++; sx += x; sy += y;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
  const w = x1 - x0, h = y1 - y0;
  const stats: ShapeStats = { left: x0, right: x1, top: y0, bottom: y1, width: w, height: h, aspect: w / h, fill: (n * step * step) / (w * h), centroid: [sx / n, sy / n] };
  statsCache.set(key, stats);
  return stats;
}

/**
 * The fit scale CraneBotAvatar applies about the box centre with no outer-silhouette accessory picked. The 「鹤」 shape
 * (iter-1203) is a figure with spread wings, which is outer silhouette, so it always takes the accessory fit
 * (0.86, `addsOuterSilhouette ? 0.86 : AVATAR_BODY_SCALE` in CraneBotAvatar.tsx).
 */
export const bodyFit = (shape: BotShapeId) => (AVATAR_GEOMETRY[shape].fit ?? 1) * (shape === "crane" ? 0.86 : AVATAR_BODY_SCALE);

/**
 * Shapes with the drawn cartoon eye pair. The 「鹤」 (iter-1203 v2) is the user's felt crane in profile: its one eye is
 * painted in the art, and the avatar draws only an eyelid over it (craneFigure.tsx), checked by craneEyelid() instead.
 */
export const PAIRED_EYE_SHAPES = AVATAR_SHAPES.filter((shape) => shape !== "crane");

/** The 「鹤」's eyelid as rendered: the lid ellipse over the painted eye (view-box units, before the fit) and its expression shape. */
export function craneEyelid(root: ParentNode): { cx: number; cy: number; rx: number; ry: number; shape: string | null; pupilChildren: number; eyes: number } | null {
  const lid = root.querySelector("[data-crane-eyelid]");
  if (!lid) return null;
  const num = (name: string) => Number(lid.getAttribute(name));
  return {
    cx: num("cx"), cy: num("cy"), rx: num("rx"), ry: num("ry"),
    shape: root.querySelector("[data-crane-lid-shape]")?.getAttribute("data-crane-lid-shape") ?? null,
    pupilChildren: root.querySelector("[data-avatar-eye] .crane-avatar-pupil")?.childElementCount ?? -1,
    eyes: root.querySelectorAll("[data-avatar-eye]").length,
  };
}

/** Open-eye ellipses as rendered (view-box units, same fit transform as the body). */
export function renderedEyes(root: ParentNode): Array<{ cx: number; cy: number; rx: number; ry: number; el: Element }> {
  return [...root.querySelectorAll("[data-avatar-eye] .crane-avatar-pupil ellipse")].map((el) => ({
    cx: Number(el.getAttribute("cx")), cy: Number(el.getAttribute("cy")), rx: Number(el.getAttribute("rx")), ry: Number(el.getAttribute("ry")), el,
  }));
}

/** Points on an ellipse outline grown by `margin`. */
export function ellipseSamples(cx: number, cy: number, rx: number, ry: number, margin = 0, n = 48): Pt[] {
  return Array.from({ length: n }, (_, k): Pt => {
    const a = (k / n) * 2 * Math.PI;
    return [cx + (rx + margin) * Math.cos(a), cy + (ry + margin) * Math.sin(a)];
  });
}

/** Engine instances that belong to avatars mounted under `root`. */
export function avatarInstancesIn(root: Element): AvatarInstance[] {
  return [...sharedScheduler().items].filter((i) => i.host && root.contains(i.host));
}

/** Advance every engine instance under `root` by `seconds` in `dt` steps (what the shared rAF loop does per frame). */
export function stepAvatars(root: Element, seconds: number, dt = 1 / 60): void {
  const items = avatarInstancesIn(root);
  for (let k = 0; k < Math.round(seconds / dt); k++) for (const i of items) i.step(dt);
}

/** Degrees in the wrapper's `rotate(…deg)`, 0 when there is none. */
export const wrapRotation = (transform: string) => Number(/rotate\((-?[\d.]+)deg\)/.exec(transform)?.[1] ?? 0);

/** A matchMedia stub that matches prefers-reduced-motion only when `reduced`. */
export function reducedMotionMatchMedia(reduced: boolean) {
  return (query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
}

/** Farthest pupil offsets (view-box units) the engine writes (gaze, thinking, saccades, look fidget, blink dip), measured from the engine itself.
 * Shared by r177 (eye safe region) and r8 (small-size eye margin) so both follow the engine if its amplitudes change. */
export function pupilEnvelope(): { x: number; yMin: number; yMax: number } {
  let x = 0, yMin = 0, yMax = 0;
  const attrs = () => { const a: Record<string, string> = {}; return { a, setAttribute: (k: string, v: string) => { a[k] = v; }, removeAttribute: () => {} }; };
  for (const seed of ["a", "b", "c", "d"]) for (const thinking of [false, true]) for (const gaze of [null, [1, 1], [-1, -1], [1, -1]] as const) {
    const pupil = attrs();
    const rig: AvatarRig = { wrap: null, eyes: [{ lid: attrs() as unknown as SVGGElement, pupil: pupil as unknown as SVGGElement, cx: 50, cy: 50 }], wings: [], crest: null, crown: null, tail: null };
    const inst = new AvatarInstance(seed, rig, { size: 56, mode: "full", thinking, streaming: false, hovered: false, gaze: gaze ? [gaze[0], gaze[1]] : null, lean: 0 });
    for (let k = 0; k < 60 * 120; k++) {
      if (k % 600 === 0) inst.react("poke");
      inst.step(1 / 60);
      const m = /translate\((-?[\d.]+) (-?[\d.]+)\)/.exec(pupil.a.transform ?? "");
      if (m) { x = Math.max(x, Math.abs(Number(m[1]))); yMin = Math.min(yMin, Number(m[2])); yMax = Math.max(yMax, Number(m[2])); }
    }
  }
  return { x, yMin, yMax };
}

/**
 * R1-14: one pose of the wrap transform the idle engine writes —
 * `translate3d(0,ty) translateY(-pivot%) rotate(deg) translateY(pivot%) scale(sx,sy)` about transform-origin 50% 92%,
 * in view-box units (size px ≙ 100 units).
 */
type BodyFrame = { ty: number; deg: number; sx: number; sy: number; pivot: number };

/**
 * Steady-loop body envelope at one avatar size, computed from the engine's exported amplitudes (BODY_MOTION,
 * breathAmplitude): rest, breath peak and exhale trough (awake) × thinking wobble 0 / ±thinkTiltDeg — the channels the
 * deleted CSS keyframes breathe / breathe-sm / idle-gesture / work stood for. Transient channels (fidgets, hop/poke,
 * hover grow, doze lean) and the small talk / blink squash are not part of it (talkBlinkEnvelope; r18 header, DEVIATIONS).
 */
export function bodyMotionEnvelope(size: number): BodyFrame[] {
  const M = BODY_MOTION;
  const A = breathAmplitude(size);
  const out: BodyFrame[] = [];
  for (const s of [0, 1, -M.exhale]) for (const deg of [0, M.thinkTiltDeg, -M.thinkTiltDeg])
    out.push({ ty: -M.liftRatio * A * s * 100, deg, sx: 1 - M.widthRatio * A * s, sy: 1 + A * s, pivot: M.pivotPct });
  return out;
}

/**
 * R1g S-2: the steady-loop envelope with the frozen engine's small vertical squashes stacked on top — talk
 * (sy × (1 ± talkSquash), at full talk) and blink (sy × (1 + blinkSquish), eyes fully shut) — every combination.
 * Not part of the 2% contract (see r18 header); used for the characterisation test that pins today's behaviour.
 */
export function talkBlinkEnvelope(size: number): BodyFrame[] {
  const M = BODY_MOTION;
  return bodyMotionEnvelope(size).flatMap((f) => [0, 1, -1].flatMap((talk) => [0, 1].map((blink) =>
    ({ ...f, sy: f.sy * (1 + M.talkSquash * talk) * (1 + M.blinkSquish * blink) }))));
}

/** Map a view-box point through one wrap pose (scale about (50, 92), rotate about (50, 92 − pivot), then lift). */
export function applyBodyFrame(f: BodyFrame, [x, y]: Pt): Pt {
  const X = (x - 50) * f.sx, Y = (y - 92) * f.sy + f.pivot, a = (f.deg * Math.PI) / 180;
  return [50 + X * Math.cos(a) - Y * Math.sin(a), 92 - f.pivot + X * Math.sin(a) + Y * Math.cos(a) + f.ty];
}

/** Largest body tilt target (deg) the engine can ask for, before its tilt spring: the larger of an awake fidget/look and the stacked hover + thinking + doze leans. */
export function maxBodyTiltTarget(): number {
  const M = BODY_MOTION;
  return Math.max(M.fidgetTiltMaxDeg, M.lookTiltDeg, M.hoverLeanDeg + M.thinkTiltDeg, M.asleepTiltDeg, M.drowsyTiltDeg * 0.5);
}
