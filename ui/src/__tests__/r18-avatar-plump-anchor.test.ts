/**
 * R18 — 「爱心和菱形都有点扁了，不够饱满」 and 「眼也还是有点飘了」.
 *
 * R1-13: the Canvas outline polygons and pose layout (botFaceMark / botMark3d) are deleted; the same promises are
 * checked on the SVG avatar. Geometry-only (no jsdom pixels): rasterise CraneBotAvatar's silhouettes and assert
 * heart and sparkle are plump, the eye pair sits on the face (area centroid) for every shape and expression, the
 * engine never turns the pair past 22° and moves both eyes as one, and no body comes near the view-box edge.
 */
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { AVATAR_GEOMETRY, CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { AvatarInstance, type AvatarRig } from "../avatar/idleEngine.ts";
import { AVATAR_EXPRESSIONS, AVATAR_SHAPES, type AvatarExpression, type BotShapeId } from "../lib/bot-appearance.ts";
import { bodyFit, PAIRED_EYE_SHAPES, renderedEyes, sampleSvgPath, shapeStats, wrapRotation } from "./avatar-svg-geometry.ts";

// Geometry rasterisation and per-shape renders: give each case headroom under a loaded test run.
vi.setConfig({ testTimeout: 30_000 });
const EXPRESSIONS = Object.keys(AVATAR_EXPRESSIONS) as AvatarExpression[];

/** Eye-pair centre as rendered (ellipse centres, or each arc's box centre for cheery / sleepy / wink). */
function eyePair(shape: BotShapeId, expression: AvatarExpression): [number, number] {
  const { container, unmount } = render(React.createElement(CraneBotAvatar, { seed: "anchor", shape, size: 56, avatarExpression: expression, still: true }));
  const pts: Array<[number, number]> = renderedEyes(container).map((e) => [e.cx, e.cy]);
  for (const p of container.querySelectorAll("[data-avatar-eye] .crane-avatar-pupil path")) {
    const [, x0, y0, , curve, w] = /M(-?[\d.]+) (-?[\d.]+)q(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) 0/.exec(p.getAttribute("d")!)!.map(Number);
    // Centre of the arc's box: between its endpoints' line and its apex (y0 + curve / 2).
    pts.push([x0 + w / 2, y0 + curve / 4]);
  }
  unmount();
  expect(pts, `${shape} ${expression}`).toHaveLength(2);
  return [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2];
}

const fakeEl = () => { const a: Record<string, string> = {}; return { a, setAttribute: (k: string, v: string) => { a[k] = v; }, removeAttribute: (k: string) => { delete a[k]; } }; };

describe("R18 plump heart and sparkle", () => {
  it("heart is close to 1:1 and fills its box like a full heart (was 1.35 wide, 0.64 fill)", () => {
    const h = shapeStats("heart");
    expect(h.aspect).toBeGreaterThan(0.95);
    expect(h.aspect).toBeLessThan(1.12);
    expect(h.fill).toBeGreaterThan(0.7);
  });

  it("heart has no rest lean, so the heart never reads flat", () => {
    const { container, unmount } = render(React.createElement(CraneBotAvatar, { seed: "heart", shape: "heart", size: 56, still: true }));
    expect(container.querySelector(".crane-avatar-body")!.getAttribute("transform")).not.toMatch(/rotate/);
    expect((container.querySelector(".crane-avatar-wrap") as HTMLElement).style.transform).toBe("");
    unmount();
    // Its lobes are round and full: the top notch is shallow next to the heart's height.
    const pts = sampleSvgPath((AVATAR_GEOMETRY.heart.parts[0] as { d: string }).d);
    const top = Math.min(...pts.map(([, y]) => y));
    const notch = Math.max(...pts.filter(([x]) => Math.abs(x - 51) < 1.5).map(([, y]) => (y < 50 ? y : -Infinity)));
    expect((notch - top) / shapeStats("heart").height).toBeLessThan(0.2);
  });

  it("sparkle is plump yet a crisp 4-point, not a starfish/blob (fill 0.44–0.52)", () => {
    const s = shapeStats("sparkle");
    expect(s.aspect).toBeGreaterThan(0.97);
    expect(s.aspect).toBeLessThan(1.03);
    expect(s.fill).toBeGreaterThanOrEqual(0.44);
    // Concave waists: a disc/blob would be ~0.79, a clover ~0.69.
    expect(s.fill).toBeLessThanOrEqual(0.52);
    const d = (AVATAR_GEOMETRY.sparkle.parts[0] as { d: string }).d;
    const reach = Math.max(...sampleSvgPath(d).map(([x, y]) => Math.hypot(x - 50, y - 50)));
    expect(Number(/A([\d.]+)/.exec(d)![1]) / reach).toBeLessThan(0.18);
  });
});

describe("R18 eyes anchored to the face", () => {
  // iter-1203 v2: the 「鹤」 is a felt crane in profile whose one eye is painted in the art (no drawn pair to anchor);
  // its eyelid sits on that painted eye, checked in iter1203-crane-avatar and r177.
  it("rest eyes sit on the face's horizontal centre for every shape", () => {
    for (const shape of PAIRED_EYE_SHAPES) {
      const s = shapeStats(shape);
      const [x] = eyePair(shape, "calm");
      expect(Math.abs(x - s.centroid[0]) / Math.max(s.width, s.height), shape).toBeLessThan(0.03);
    }
  }, 30_000);

  it("every shape × expression keeps the pair within 6% of the body diameter of the face centre", () => {
    for (const shape of PAIRED_EYE_SHAPES) {
      const s = shapeStats(shape);
      const diameter = Math.max(s.width, s.height);
      let worst = 0;
      for (const expression of EXPRESSIONS) {
        const [x, y] = eyePair(shape, expression);
        worst = Math.max(worst, Math.hypot(x - s.centroid[0], y - s.centroid[1]) / diameter);
      }
      expect(worst, shape).toBeLessThan(0.06);
    }
  }, 30_000);

  it("the eye pair turns at most ±22° from upright (head-turn, never stacked) and keeps its gap", () => {
    let maxDeg = 0;
    for (const seed of ["a", "b", "c"]) for (const thinking of [false, true]) for (const hovered of [false, true]) {
      const wrap = { style: { transform: "" } } as unknown as HTMLElement;
      const els = [fakeEl(), fakeEl()];
      const rig: AvatarRig = { wrap, eyes: els.map((pupil) => ({ lid: fakeEl() as unknown as SVGGElement, pupil: pupil as unknown as SVGGElement, cx: 50, cy: 50 })), wings: [], crest: null, crown: null, tail: null };
      const inst = new AvatarInstance(seed, rig, { size: 56, mode: "full", thinking, streaming: false, hovered, gaze: null, lean: hovered ? 1 : 0 });
      for (let k = 0; k < 60 * 150; k++) {
        if (k % 700 === 0) inst.react("poke");
        inst.step(1 / 60);
        maxDeg = Math.max(maxDeg, Math.abs(wrapRotation(wrap.style.transform)));
        // Both pupils always get the same offset, so the pair's gap and level never change relative to the body.
        expect(els[0].a.transform).toBe(els[1].a.transform);
      }
    }
    expect(maxDeg).toBeGreaterThan(2);
    expect(maxDeg).toBeLessThanOrEqual(22);
  }, 30_000);
});

describe("R18 r2 no clipping at the view-box edge", () => {
  it("every shape keeps its fitted bbox ≥ 2% of the box inside every edge, with and without wings/crown", () => {
    for (const shape of AVATAR_SHAPES) {
      const s = shapeStats(shape);
      // 0.86 mirrors the accessory fit in CraneBotAvatar.tsx (`addsOuterSilhouette ? 0.86 : AVATAR_BODY_SCALE`), which
      // is not exported; exporting it touches the frozen file and is tracked in TASKS (R1d nit N6).
      for (const fit of [bodyFit(shape), (AVATAR_GEOMETRY[shape].fit ?? 1) * 0.86]) {
        const box = { left: 50 - (50 - s.left) * fit, right: 50 + (s.right - 50) * fit, top: 50 - (50 - s.top) * fit, bottom: 50 + (s.bottom - 50) * fit };
        expect(Math.min(box.left, box.top, 100 - box.right, 100 - box.bottom) / 100, shape).toBeGreaterThanOrEqual(0.02);
      }
    }
  }, 30_000);

  // Not the Canvas `poseCanvasShrink > 0.97` (that quantity no longer exists): the SVG avatar applies one static fit,
  // so this checks the rendered rest transform is exactly that fit (no extra shrink at rest) and stays > 0.85.
  it("rest poses are (almost) not shrunk by the edge fit", () => {
    for (const shape of AVATAR_SHAPES) {
      const { container, unmount } = render(React.createElement(CraneBotAvatar, { seed: "fit", shape, size: 56, still: true }));
      const scale = Number(/scale\(([\d.]+)\)/.exec(container.querySelector(".crane-avatar-body")!.getAttribute("transform")!)![1]);
      expect(scale, shape).toBeCloseTo(bodyFit(shape), 9);
      expect(scale, shape).toBeGreaterThan(0.85);
      unmount();
    }
  });
});
