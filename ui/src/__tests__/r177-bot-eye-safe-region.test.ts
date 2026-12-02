/**
 * R17.7 round 6 — eyes never leave the head.
 *
 * R1-13: this used to walk the Canvas mark's pose envelope (botFaceMark eyeLayoutForPose / botMark3d REST_POSE),
 * which is deleted. The SVG avatar (CraneBotAvatar) draws eyes and body under one shared fit transform and the
 * idle engine rotates / squashes / hops them together on one wrapper, so containment only depends on where the
 * eyes sit inside the silhouette and how far the engine moves the pupils. For every shape (13 recorded + 5
 * original), every expression and the full pupil envelope the engine can produce, every point on both eyes —
 * plus an edge margin — must lie inside the painted silhouette.
 */
import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { AVATAR_GEOMETRY, CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { AVATAR_EXPRESSIONS, AVATAR_SHAPES, type AvatarExpression, type BotShapeId } from "../lib/bot-appearance.ts";
import { ellipseSamples, insideShape, pupilEnvelope, renderedEyes } from "./avatar-svg-geometry.ts";

const ENVELOPE_TIMEOUT_MS = 30_000;
/** 3.5% of the view box, the same share the Canvas clamp kept between eye and edge. */
const EDGE_MARGIN = 3.5;


function eyesFor(shape: BotShapeId, expression: AvatarExpression) {
  const { container, unmount } = render(React.createElement(CraneBotAvatar, { seed: "safe", shape, size: 56, avatarExpression: expression, still: true }));
  const eyes = renderedEyes(container);
  const arcs = [...container.querySelectorAll("[data-avatar-eye] .crane-avatar-pupil path")].map((p) => p.getAttribute("d")!);
  unmount();
  return { eyes, arcs };
}

describe("R17.7 r6 bot eye safe region (SVG avatar)", () => {
  it("rest eyes sit at their traced spot (full size, upright, level, symmetric) for all 18 shapes", () => {
    expect(AVATAR_SHAPES).toHaveLength(18);
    for (const shape of AVATAR_SHAPES) {
      const { eyes } = eyesFor(shape, "calm");
      const g = AVATAR_GEOMETRY[shape].eyes;
      expect(eyes, shape).toHaveLength(2);
      expect(Math.abs(eyes[0].cy - eyes[1].cy), shape).toBeLessThan(1e-9);
      expect(eyes[0].cy, shape).toBe(g.cy);
      expect((eyes[0].cx + eyes[1].cx) / 2, shape).toBeCloseTo(g.cx, 9);
      expect(eyes[0].rx).toBe(eyes[1].rx);
      expect(eyes[0].ry).toBe(eyes[1].ry);
      for (const e of eyes) expect(e.el.getAttribute("transform"), shape).toBeNull();
    }
  });

  it("triangle rest eyes are inside the body (the reported escape)", () => {
    const { eyes } = eyesFor("triangle", "calm");
    for (const e of eyes) {
      for (const [x, y] of ellipseSamples(e.cx, e.cy, e.rx, e.ry, EDGE_MARGIN)) {
        expect(insideShape("triangle", x, y)).toBe(true);
      }
    }
  });

  it("the eye anchor is inside every silhouette, and eyes ride the body's transform", () => {
    for (const shape of AVATAR_SHAPES) {
      const g = AVATAR_GEOMETRY[shape].eyes;
      expect(insideShape(shape, g.cx, g.cy), shape).toBe(true);
      const { container, unmount } = render(React.createElement(CraneBotAvatar, { seed: "safe", shape, size: 56, still: true }));
      const body = container.querySelector(".crane-avatar-body")!.getAttribute("transform");
      expect(container.querySelector(".crane-avatar-rig-front > g")!.getAttribute("transform"), shape).toBe(body);
      // Both live inside the one wrapper the engine rotates, so a tilt can never separate them.
      const wrap = container.querySelector(".crane-avatar-wrap")!;
      expect(wrap.contains(container.querySelector(".crane-avatar-svg")), shape).toBe(true);
      expect(wrap.contains(container.querySelector(".crane-avatar-eyes")), shape).toBe(true);
      unmount();
    }
  });

  const envelope = pupilEnvelope();
  for (const shape of AVATAR_SHAPES) {
    it(`${shape}: both eyes (+margin) stay inside the head across expressions and the pupil envelope`, () => {
      expect(envelope.x).toBeGreaterThan(1.5);
      expect(envelope.x).toBeLessThan(4);
      let n = 0;
      let arcEyes = 0;
      for (const expression of Object.keys(AVATAR_EXPRESSIONS) as AvatarExpression[]) {
        const { eyes, arcs } = eyesFor(shape, expression);
        expect(eyes.length + arcs.length, `${shape} ${expression}`).toBe(2);
        for (const e of eyes) {
          for (const dx of [-envelope.x, 0, envelope.x]) for (const dy of [envelope.yMin, 0, envelope.yMax]) {
            for (const [x, y] of ellipseSamples(e.cx + dx, e.cy + dy, e.rx, e.ry, EDGE_MARGIN, 32)) {
              if (!insideShape(shape, x, y)) throw new Error(`${shape} ${expression} eye escapes at (${x.toFixed(2)}, ${y.toFixed(2)})`);
              n++;
            }
          }
        }
        for (const d of arcs) {
          // Arc eyes (cheery / sleepy / wink): the same margin and full pupil envelope (x and y) as the ellipse eyes.
          // The painted extent is the stroked quadratic (round caps, width max(3, w·0.36) as CraneBotAvatar draws it),
          // so every sampled point on the curve carries a disc of stroke half-width + EDGE_MARGIN.
          const [, x0, y0, qx, dyc, w] = /M(-?[\d.]+) (-?[\d.]+)q(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) 0/.exec(d)!.map(Number);
          const half = Math.max(3, w * 0.36) / 2;
          arcEyes++;
          for (let k = 0; k <= 8; k++) {
            const t = k / 8;
            const ax = x0 + 2 * (1 - t) * t * qx + t * t * w;
            const ay = y0 + 2 * (1 - t) * t * dyc;
            for (const dx of [-envelope.x, 0, envelope.x]) for (const dy of [envelope.yMin, 0, envelope.yMax]) {
              for (const [x, y] of ellipseSamples(ax + dx, ay + dy, half, half, EDGE_MARGIN, 16)) {
                if (!insideShape(shape, x, y)) throw new Error(`${shape} ${expression} arc eye escapes at (${x.toFixed(2)}, ${y.toFixed(2)})`);
                n++;
              }
            }
          }
        }
      }
      expect(n).toBeGreaterThan(0);
      // cheery (2 arcs), sleepy (2 arcs), wink (1 arc + 1 ellipse) — the arc branch must not pass vacuously.
      expect(arcEyes, shape).toBe(5);
    }, ENVELOPE_TIMEOUT_MS);
  }
});
