/**
 * R18 r2 — SVG avatar (CraneBotAvatar) stays inside its 100×100 box.
 * Contract (R1g S-2): the ≥ 2% inset holds for the steady-loop envelope only — breath (peak / exhale trough) ×
 * thinking wobble, the channels the deleted CSS keyframes breathe / idle-gesture / work stood for, computed from
 * the idle engine's BODY_MOTION. The frozen engine's talk squash (sy ± talkSquash) and blink squash
 * (sy + blinkSquish) are NOT inside the 2% contract: with them stacked on, a few shapes at small sizes come
 * closer than 2% (pre-existing frozen-engine behaviour; see DEVIATIONS 冻结资产 / PENDING). A characterisation
 * test pins that: worst inset ≥ −0.5% everywhere, and the exact list of (shape, size) below 2% — any change
 * to the engine amplitudes or the shapes fails it.
 * Tilt: no engine pose turns the body (and the eyes it carries) more than 22° from upright, so the eyes stay side by side.
 */
import { describe, expect, it } from "vitest";
import { AVATAR_GEOMETRY } from "../components/CraneBotAvatar.tsx";
import { AvatarInstance, type AvatarRig } from "../avatar/idleEngine.ts";
import type { BotShapeId } from "../lib/bot-appearance.ts";
import { applyBodyFrame, bodyFit, bodyMotionEnvelope, maxBodyTiltTarget, sampleSvgPath, talkBlinkEnvelope, wrapRotation } from "./avatar-svg-geometry.ts";

function bodyPoints(shape: BotShapeId): Array<[number, number]> {
  const g = AVATAR_GEOMETRY[shape];
  // The fit the avatar actually renders with (bodyFit: the 「鹤」's built-in wings/tail give it the 0.86 accessory fit).
  const k = bodyFit(shape);
  const pts: Array<[number, number]> = [];
  for (const p of g.parts) {
    if (p.kind === "circle") for (let a = 0; a < 96; a++) pts.push([p.cx + p.r * Math.cos((a / 96) * 2 * Math.PI), p.cy + p.r * Math.sin((a / 96) * 2 * Math.PI)]);
    else pts.push(...sampleSvgPath(p.d));
  }
  return pts.map(([x, y]) => [50 + (x - 50) * k, 50 + (y - 50) * k]);
}

describe("R18 r2 SVG avatar stays inside its box", () => {
  // R1-14: body poses computed from the idle engine's exported amplitudes (was: CSS keyframes breathe / idle-gesture /
  // work, unused since the engine took over and now deleted from r176.css).
  const SIZES = [30, 56, 126];

  it("computes the steady-loop envelope (breath, thinking wobble) from the engine's amplitudes", () => {
    const frames = SIZES.flatMap(bodyMotionEnvelope);
    expect(frames.length).toBeGreaterThanOrEqual(13);
    expect(frames.some((f) => f.deg !== 0)).toBe(true);
    for (const size of SIZES) expect(bodyMotionEnvelope(size).some((f) => f.ty < 0 && f.sy > 1 && f.sx < 1)).toBe(true);
  });

  it("every shape keeps ≥ 2% inset from the box in every steady-loop body pose", () => {
    for (const shape of Object.keys(AVATAR_GEOMETRY) as BotShapeId[]) {
      const pts = bodyPoints(shape);
      for (const size of SIZES) {
        let worst = Infinity;
        for (const f of bodyMotionEnvelope(size)) for (const p of pts) {
          const [x2, y2] = applyBodyFrame(f, p);
          worst = Math.min(worst, x2, 100 - x2, y2, 100 - y2);
        }
        expect(worst, `${shape} @${size}px`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("characterisation: talk + blink squash on top of the envelope — worst inset ≥ −0.5%, below-2% list pinned", () => {
    // Measured R1g (worst inset %, view-box units): flower@30 −0.17, star@30 0.77, drop@30 1.82, clover@30 1.94, flower@56 1.58.
    // Frozen engine behaviour, not a target: changing the list needs a product decision (PENDING), not a test edit.
    const EXPECTED_BELOW_2 = ["clover@30", "drop@30", "flower@30", "flower@56", "star@30"];
    const below: string[] = [];
    let worstAll = Infinity;
    for (const shape of Object.keys(AVATAR_GEOMETRY) as BotShapeId[]) {
      const pts = bodyPoints(shape);
      for (const size of SIZES) {
        let worst = Infinity;
        for (const f of talkBlinkEnvelope(size)) for (const p of pts) {
          const [x2, y2] = applyBodyFrame(f, p);
          worst = Math.min(worst, x2, 100 - x2, y2, 100 - y2);
        }
        worstAll = Math.min(worstAll, worst);
        expect(worst, `${shape} @${size}px`).toBeGreaterThanOrEqual(-0.5);
        if (worst < 2) below.push(`${shape}@${size}`);
      }
    }
    expect(below.sort()).toEqual(EXPECTED_BELOW_2);
    expect(worstAll).toBeLessThan(0); // flower@30 ≈ −0.17: pinned so a silent improvement is noticed too
  });

  it("no engine pose turns the body (and its eyes) more than 22° from upright", () => {
    expect(maxBodyTiltTarget()).toBeLessThanOrEqual(22);
    // Drive a real instance through fidgets, thinking, hover lean and doze; the sprung tilt it writes stays ≤ 22°.
    const wrap = document.createElement("span");
    const rig: AvatarRig = { wrap, eyes: [], wings: [], crest: null, crown: null, tail: null };
    const inst = new AvatarInstance("r18-tilt", rig, { size: 56, mode: "full", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 });
    let worst = 0;
    const run = (seconds: number) => { for (let t = 0; t < seconds; t += 1 / 60) { inst.step(1 / 60); worst = Math.max(worst, Math.abs(wrapRotation(wrap.style.transform))); } };
    run(150);
    inst.inputs = { ...inst.inputs, thinking: true, hovered: true, lean: 1 }; run(6);
    inst.inputs = { ...inst.inputs, thinking: false, hovered: false, lean: 0 }; run(140);
    expect(worst).toBeGreaterThan(2);
    expect(worst).toBeLessThanOrEqual(22);
  });
});
