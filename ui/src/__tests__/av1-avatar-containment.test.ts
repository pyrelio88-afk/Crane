/**
 * v0.10.1 av1 — SVG avatar containment: for every shape, at max pointer gaze, the
 * thinking scan offset and every steady-loop body pose of the idle engine (breath, thinking wobble), both
 * (enlarged) eyes stay inside the body's bounds and inside the 2% safe area, and the
 * accessory anchor boxes stay inside the 100×100 box.
 */
import { describe, expect, it } from "vitest";
import { AVATAR_BODY_SCALE, AVATAR_EYE_SCALE, AVATAR_GEOMETRY } from "../components/CraneBotAvatar.tsx";
import { toggleAvatarAccessory, wingSides } from "../lib/bot-appearance.ts";
import { applyBodyFrame, bodyMotionEnvelope } from "./avatar-svg-geometry.ts";

// R1-14: the body poses come from the idle engine's exported amplitudes (breath + thinking wobble at the 30/56/126 px
// matrix sizes), no longer from the unused CSS keyframes that were deleted from r176.css.
const KF = [30, 56, 126].flatMap(bodyMotionEnvelope);
const apply = applyBodyFrame;
function fitPt(f: number, [x, y]: [number, number]): [number, number] { return [50 + (x - 50) * f, 50 + (y - 50) * f]; }
function bodyBox(shape: keyof typeof AVATAR_GEOMETRY) {
  const xs: number[] = [], ys: number[] = [];
  for (const p of AVATAR_GEOMETRY[shape].parts) {
    if (p.kind === "circle") { xs.push(p.cx - p.r, p.cx + p.r); ys.push(p.cy - p.r, p.cy + p.r); continue; }
    const nums = (p.d.match(/-?\d*\.?\d+/g) ?? []).map(Number);
    for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
  }
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}
const GAZES: Array<[number, number]> = [[0, 0], [2, 1.4], [-2, -1.4], [2, -1.4], [-2, 1.4], [1.6, 0.5], [-1.6, -0.5]];

describe("av1 SVG avatar containment", () => {
  for (const shape of Object.keys(AVATAR_GEOMETRY) as Array<keyof typeof AVATAR_GEOMETRY>) {
    it(`${shape}: eyes stay inside body + safe area at max gaze, breathe and working deformation`, () => {
      const g = AVATAR_GEOMETRY[shape];
      const box = bodyBox(shape);
      const w = g.eyes.w * 0.81 * AVATAR_EYE_SCALE * 0.56, h = (g.eyes.h * 0.72 * AVATAR_EYE_SCALE) / 2;
      const gap = g.eyes.gap * 1.08;
      for (const fitBase of [AVATAR_BODY_SCALE, 0.86]) {
        const f = (g.fit ?? 1) * fitBase;
        for (const [gx, gy] of GAZES) for (const k of KF) for (const side of [-1, 1]) {
          const cx = g.eyes.cx + side * gap / 2 + gx, cy = g.eyes.cy + gy;
          expect(cx - w).toBeGreaterThan(box.x0); expect(cx + w).toBeLessThan(box.x1);
          expect(cy - h).toBeGreaterThan(box.y0); expect(cy + h).toBeLessThan(box.y1);
          for (const c of [[cx - w, cy - h], [cx + w, cy + h], [cx - w, cy + h], [cx + w, cy - h]] as Array<[number, number]>) {
            const [x, y] = apply(k, fitPt(f, c));
            expect(x).toBeGreaterThan(2); expect(x).toBeLessThan(98); expect(y).toBeGreaterThan(2); expect(y).toBeLessThan(98);
          }
        }
        // accessory anchor boxes (wings at eyes.cy+18 ±19, tail at 80,80 ±16, crown above anchor) stay in the box.
        const acc: Array<[number, number, number]> = [[Math.max(g.eyes.cx - 15, 33), g.eyes.cy + 18, 22], [Math.min(g.eyes.cx + 15, 67), g.eyes.cy + 18, 22], [80, 80, 15]];
        for (const [ax, ay, r] of acc) for (const k of KF) for (const c of [[ax - r, ay - r], [ax + r, ay + r]] as Array<[number, number]>) {
          const [x, y] = apply(k, fitPt(0.86 * (g.fit ?? 1), c));
          expect(x).toBeGreaterThan(-1); expect(x).toBeLessThan(101); expect(y).toBeGreaterThan(-1); expect(y).toBeLessThan(104);
        }
      }
    });
  }
  it("wing rule: left+right → both; both replaces singles; legacy crane-wing = right", () => {
    expect(toggleAvatarAccessory(["crane-wing"], "crane-wing-left")).toEqual(["crane-wings"]);
    expect(toggleAvatarAccessory(["crane-wing", "bow"], "crane-wings")).toEqual(["bow", "crane-wings"]);
    expect(toggleAvatarAccessory(["crane-wings"], "crane-wing-left")).toEqual(["crane-wing-left"]);
    expect(wingSides(["crane-wing"])).toEqual({ left: false, right: true });
    expect(toggleAvatarAccessory(["cap"], "feather")).toEqual(["cap", "feather"]);
  });
});
