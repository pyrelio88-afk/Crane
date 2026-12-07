import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  AVATAR_SHAPES,
  BOT_COLORS,
  BOT_FACE_SHAPES,
  encodeBotAvatarSpec,
  getBotColorHex,
  parseBotAvatarSpec,
  resolveBotColor,
  resolveBotShape,
} from "../lib/bot-appearance.ts";
import { AVATAR_GEOMETRY, CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { BotAppearanceModal } from "../features/bot-appearance/BotAppearanceModal.tsx";
import { AvatarInstance, type AvatarRig } from "../avatar/idleEngine.ts";
import { plushBodyHref } from "../avatar/plushMaterial.ts";
import { craneFigureHref } from "../avatar/craneFigure.tsx";
import { bodyFit, PAIRED_EYE_SHAPES, reducedMotionMatchMedia, renderedEyes, sampleSvgPath, shapeStats } from "./avatar-svg-geometry.ts";

// Geometry rasterisation and per-shape renders: give each case headroom under a loaded test run.
vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// R1-13: the Canvas face mark (BotMotionAvatar + botFaceMark.ts geometry + botMark3d pose) is deleted. Shape/colour
// resolution moved to lib/bot-appearance.ts unchanged; every Canvas geometry case is restated on the SVG avatar
// (CraneBotAvatar's AVATAR_GEOMETRY in its 100×100 view box, plus the shared idle engine for gaze).
describe("R17 Bot face marks", () => {
  it("preserves the legacy shapes and color IDs with Crane's own palette", () => {
    expect(BOT_FACE_SHAPES).toHaveLength(13);
    expect(AVATAR_SHAPES).toEqual(expect.arrayContaining([...BOT_FACE_SHAPES]));
    expect(BOT_COLORS).toHaveLength(12); // 云栖台 12-03: + 白 (white) after 黑
    expect(getBotColorHex("black", false)).toBe("#000000");
    expect(getBotColorHex("black", true)).toBe("#FFFFFF");
    expect(getBotColorHex("violet", false)).toBe("#ad9ccc");
    expect(getBotColorHex("violet", true)).toBe("#c4b3e0");
    expect(getBotColorHex("gray", false)).toBe("#9c9ea7");
    expect(resolveBotColor("x", "purple")).toBe("violet");
    expect(resolveBotColor("x", "pink")).toBe("magenta");
    expect(resolveBotShape("x", "blob")).toBe("blob");
    expect(resolveBotShape("x", "companion")).toBe("blob");
    expect(resolveBotShape("x", "cloud")).toBe("pebble");
    expect(resolveBotShape("x", "shield")).toBe("hexagon");
    expect(resolveBotShape("demo", null, { avatar: "crane:star" })).toBe("star");
    expect(parseBotAvatarSpec("hebao:programmer:cyan")).toEqual({ shape: "capsule", color: "cyan" });
    expect(parseBotAvatarSpec("botark:star:blue")).toEqual({ shape: "star", color: "blue" });
    expect(parseBotAvatarSpec("crane:house:black")).toEqual({ shape: "house", color: "black" });
    expect(parseBotAvatarSpec("data:image/png;base64,xx")).toBeNull();
    expect(encodeBotAvatarSpec("blob", "violet")).toBe("crane:blob:violet");
  });

  it("paints every shape (silhouette + plush body) at list and presence sizes", () => {
    for (const shape of AVATAR_SHAPES) {
      for (const size of [96, 36]) {
        const { container, unmount } = render(<CraneBotAvatar seed="preview" shape={shape} color="black" size={size} still />);
        const host = container.querySelector(".crane-avatar") as HTMLElement;
        expect(host.dataset.shape, shape).toBe(shape);
        expect(host.querySelector("[data-avatar-silhouette]")!.children, shape).toHaveLength(AVATAR_GEOMETRY[shape].parts.length);
        // iter-1203 v2: the 「鹤」 body is its own felt figure (黑 → the black crane), its one painted eye carries an eyelid.
        expect(host.querySelector("[data-avatar-bitmap='body']")?.getAttribute("href"), shape).toBe(shape === "crane" ? craneFigureHref("black", size) : plushBodyHref(shape, size));
        expect(host.querySelectorAll("[data-avatar-eye]"), shape).toHaveLength(shape === "crane" ? 1 : 2);
        expect(Number.parseInt(host.style.width, 10)).toBe(size);
        unmount();
      }
    }

    const { container, rerender } = render(<CraneBotAvatar seed="preview" shape="blob" color="black" size={96} follow="near" />);
    const host = container.querySelector(".crane-avatar") as HTMLElement;
    expect(host.dataset.shape).toBe("blob");
    expect(host.querySelector("canvas")).toBeNull();
    vi.stubGlobal("matchMedia", vi.fn(reducedMotionMatchMedia(true)));
    rerender(<CraneBotAvatar seed="preview" shape="house" color="violet" size={36} follow="near" />);
    const list = container.querySelector(".crane-avatar") as HTMLElement;
    expect(list.dataset.shape).toBe("house");
    expect(list.dataset.color).toBe("violet");
    expect(Number.parseInt(list.style.width, 10)).toBe(36);
  });

  it("fills the view box like the picker thumbnails and fuses multi-lobe shapes", () => {
    for (const shape of AVATAR_SHAPES) {
      const s = shapeStats(shape, 1);
      // Fitted half-extent as a share of the 50-unit half box: big enough to read, with room for wings / crown.
      const filled = (Math.max(s.width, s.height) / 2) * bodyFit(shape) / 50;
      expect(filled, shape).toBeGreaterThanOrEqual(0.7);
      expect(filled, shape).toBeLessThanOrEqual(0.88);
    }
    for (const shape of ["clover", "flower"] as const) {
      const lobes = AVATAR_GEOMETRY[shape].parts.filter((p) => p.kind === "circle") as Array<{ cx: number; cy: number; r: number }>;
      const centre = lobes[lobes.length - 1];
      const outer = lobes.slice(0, -1);
      for (let i = 0; i < outer.length; i++) {
        const a = outer[i];
        const b = outer[(i + 1) % outer.length];
        // Adjacent lobes overlap (no notch through to the background) …
        expect((a.r + b.r - Math.hypot(a.cx - b.cx, a.cy - b.cy)) / a.r, `${shape} lobe ${i}`).toBeGreaterThan(0.35);
        // … and every lobe is fused into the centre disc.
        expect(Math.hypot(a.cx - centre.cx, a.cy - centre.cy), `${shape} lobe ${i}`).toBeLessThan(a.r + centre.r);
      }
    }
    expect(AVATAR_GEOMETRY.square.parts[0]).toMatchObject({ kind: "path" });
    const tri = shapeStats("triangle", 1);
    expect(Math.min(tri.width, tri.height) / Math.max(tri.width, tri.height)).toBeGreaterThan(0.85);
  });

  it("draws sparkle as a fat axis-aligned 4-point, not a concave-sided square", () => {
    const part = AVATAR_GEOMETRY.sparkle.parts[0] as { kind: "path"; d: string };
    const pts = sampleSvgPath(part.d);
    const polar = pts.map(([x, y]) => ({ r: Math.hypot(x - 50, y - 50), a: Math.atan2(y - 50, x - 50) }));
    const outer = Math.max(...polar.map((p) => p.r));
    const inner = Math.min(...polar.map((p) => p.r));
    // Tips point at 0/90/180/270°: the farthest point in each quadrant-centred sector sits on an axis.
    for (const axis of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
      const sector = polar.filter((p) => Math.abs(Math.atan2(Math.sin(p.a - axis), Math.cos(p.a - axis))) < Math.PI / 4);
      const tip = sector.reduce((m, p) => (p.r > m.r ? p : m));
      expect(Math.abs(Math.atan2(Math.sin(tip.a - axis), Math.cos(tip.a - axis)))).toBeLessThan(0.2);
    }
    const ratio = inner / outer;
    expect(ratio).toBeGreaterThanOrEqual(0.35);
    expect(ratio).toBeLessThanOrEqual(0.64);
    // Round tips are small next to the arm reach (tip radius from the path's arc command).
    const tipRadius = Number(/A([\d.]+)/.exec(part.d)![1]);
    expect(tipRadius / outer).toBeLessThan(0.18);
    expect(tipRadius).toBeLessThan(outer - inner);
  });

  it("keeps the star's arms plump and its box nearly square", () => {
    const part = AVATAR_GEOMETRY.star.parts[0] as { kind: "path"; d: string };
    // roundedPolygon emits one quadratic corner per vertex: 5 tips + 5 valleys.
    expect(part.d.match(/Q/g)).toHaveLength(10);
    const s = shapeStats("star", 1);
    expect(Math.min(s.width, s.height) / Math.max(s.width, s.height)).toBeGreaterThan(0.85);
    expect(s.fill).toBeGreaterThanOrEqual(0.5);
    expect(s.fill).toBeLessThanOrEqual(0.6);
    expect((Math.max(s.width, s.height) / 2) * bodyFit("star") / 50).toBeGreaterThanOrEqual(0.75);
  });

  it("fills the picker cell and preview well at official-like ratios", () => {
    const { container } = render(
      <BotAppearanceModal open onClose={() => {}} seed="picker" botName="Picker" currentShape="pebble" currentColor="blue" onSave={() => {}} />,
    );
    const preview = container.ownerDocument.querySelector(".crane-avatar-preview .crane-avatar") as HTMLElement;
    expect(Number.parseInt(preview.style.width, 10)).toBe(112);
    const thumbs = [...container.ownerDocument.querySelectorAll("[data-shape-choice] .crane-avatar")] as HTMLElement[];
    expect(thumbs.map((t) => t.dataset.shape)).toEqual([...AVATAR_SHAPES]);
    for (const t of thumbs) expect(Number.parseInt(t.style.width, 10)).toBe(30);
    const pebble = shapeStats("pebble", 1);
    // Pebble (cloud) is a bit wider than tall but not a flat bar.
    expect(pebble.aspect).toBeGreaterThan(1.05);
    expect(pebble.aspect).toBeLessThan(1.28);
  });

  it("keeps rest eyes centred and level, with one unified glance direction", () => {
    for (const shape of PAIRED_EYE_SHAPES) { // the 「鹤」's painted profile eye: iter1203-crane-avatar / r177
      const { container, unmount } = render(<CraneBotAvatar seed="eyes" shape={shape} size={56} still />);
      const [left, right] = renderedEyes(container);
      expect(left.cy, shape).toBe(right.cy);
      expect((left.cx + right.cx) / 2, shape).toBeCloseTo(AVATAR_GEOMETRY[shape].eyes.cx, 9);
      expect(left.rx).toBe(right.rx);
      for (const g of container.querySelectorAll(".crane-avatar-lid, .crane-avatar-pupil")) expect(g.getAttribute("transform"), shape).toBeNull();
      unmount();
    }
    const glance = (gaze: [number, number]) => {
      const el = () => { const attrs: Record<string, string> = {}; return { attrs, setAttribute: (k: string, v: string) => { attrs[k] = v; }, removeAttribute: () => {} }; };
      const eyes = [el(), el()].map((pupil) => ({ lid: el() as unknown as SVGGElement, pupil: pupil as unknown as SVGGElement, cx: 50, cy: 50, raw: pupil }));
      const rig: AvatarRig = { wrap: null, eyes, wings: [], crest: null, crown: null, tail: null };
      const inst = new AvatarInstance("glance", rig, { size: 56, mode: "full", thinking: false, streaming: false, hovered: false, gaze, lean: 0 });
      for (let i = 0; i < 90; i++) inst.step(1 / 60);
      return eyes.map((e) => e.raw.attrs.transform);
    };
    const right = glance([1, 0]);
    expect(new Set(right).size).toBe(1);
    const dx = Number(/translate\((-?[\d.]+)/.exec(right[0])![1]);
    expect(dx).toBeGreaterThan(0);
    const left = glance([-1, 0]);
    expect(new Set(left).size).toBe(1);
    expect(Number(/translate\((-?[\d.]+)/.exec(left[0])![1])).toBeCloseTo(-dx, 1);
  });

  it("adapts eye size and placement per shape", () => {
    const eyesOf = (shape: (typeof AVATAR_SHAPES)[number]) => {
      const { container, unmount } = render(<CraneBotAvatar seed="eyes" shape={shape} size={56} still />);
      const e = renderedEyes(container);
      unmount();
      return { cy: e[0].cy, w: e[0].rx * 2, h: e[0].ry * 2, spread: e[1].cx - e[0].cx };
    };
    const blob = eyesOf("blob");
    // Bottom-heavy silhouettes carry the eyes lower, into their wide part.
    expect(eyesOf("triangle").cy).toBeGreaterThan(blob.cy + 8);
    expect(eyesOf("drop").cy).toBeGreaterThan(blob.cy + 8);
    expect(eyesOf("house").cy).toBeGreaterThan(blob.cy + 6);
    // Pointy shapes get smaller eyes; the wide capsule spreads them less than the round blob.
    expect(eyesOf("sparkle").w).toBeLessThan(blob.w);
    expect(eyesOf("star").w).toBeLessThan(blob.w);
    expect(eyesOf("hexagon").w).toBeGreaterThanOrEqual(blob.w);
    expect(eyesOf("capsule").spread).toBeLessThan(blob.spread);
    for (const shape of PAIRED_EYE_SHAPES) {
      const e = eyesOf(shape);
      expect(e.h / e.w, shape).toBeGreaterThan(1.4);
      expect(e.h / e.w, shape).toBeLessThan(1.8);
      expect(e.w, shape).toBeGreaterThan(7);
      expect(e.w, shape).toBeLessThan(11);
      expect(e.spread, shape).toBeGreaterThan(e.w);
    }
  });

  it("does not stroke the silhouette at rest, so no hairline outline is drawn", () => {
    for (const shape of AVATAR_SHAPES) {
      const { container, unmount } = render(<CraneBotAvatar seed="stroke" shape={shape} color="#9057fd" size={60} still />);
      const silhouette = container.querySelector("[data-avatar-silhouette]")!;
      for (const el of [silhouette, ...silhouette.querySelectorAll("*")]) {
        expect(el.getAttribute("stroke"), shape).toBeNull();
        expect(el.getAttribute("stroke-width"), shape).toBeNull();
      }
      expect(container.querySelector("[data-avatar-dark-rim]"), shape).toBeNull();
      expect(container.querySelector(".crane-avatar-body")!.getAttribute("transform"), shape).not.toMatch(/rotate/);
      unmount();
    }
  });
});
