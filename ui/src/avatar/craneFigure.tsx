/**
 * The 「鹤」 Bot avatar, v2 (iter-1203, 2026-12-03 — the user picked concept B 「全身」): the user's felt crane figure
 * (one leg, wings spread, red 丹顶) as the body, in white or black, replacing the round SVG crane of the first round.
 *
 * - Body: the cleaned figure raster (scripts/assets/gen-crane-figure.py) in final colour. 黑 uses the black crane;
 *   白 the white one untouched; every other colour the white one with a light multiply tint (TINT_MIX), so the white
 *   felt takes the colour and the black wing tips / red crown stay what they are.
 * - Eyes are painted in the art, so the engine's eye is an eyelid over the painted eye: an eyelid-coloured ellipse
 *   masked by an opening the engine squashes on a blink (.crane-avatar-lid), so the lid closes over the eye from top and
 *   bottom. The painted eye cannot move, so the engine's pupil group is empty. Expressions are static lid shapes
 *   (sleepy: upper lid half down; cheery: a smiling lower lid, also the happy reaction; curious: a level lower lid;
 *   wink: the eye shut). The black crane's lid covers only the eye, so its white eye ring stays visible.
 * - ≤ 24 px (micro): the head-and-neck close-up of the same picture, filling the box, so 丹顶 + beak read at 16 px.
 * - Dark theme: the black crane gets a soft light outer glow so it does not sink into the page.
 * Breath, thinking wobble, hop and the status dot come from the shared engine / wrapper like every shape.
 */
import React from "react";
import type { AvatarExpression } from "../lib/bot-appearance.ts";
import { CRANE_FIGURE } from "./plushAssets.ts";
import { CraneLayerImages } from "./craneRig.tsx";

export type CraneVariant = keyof typeof CRANE_FIGURE;
type CraneLod = "full" | "micro";
export const craneLod = (size: number): CraneLod => (size <= 24 ? "micro" : "full");

/** The full figure (585 × 798 px crop) in the 100-box before the shared fit: 92 units tall, centred, top at 4. */
export const CRANE_FIGURE_BOX = { x: 16.28, y: 4, w: 67.44, h: 92, perPx: 92 / 798 } as const;
/** The head close-up crop (240² px), offset in the full crop. */
const HEAD_CROP = { x: 262, y: 0, side: 240 } as const;

/** Painted eye per colour, in the full-crop pixels (measured by gen-crane-figure.py's clean-up of each picture). */
const EYE_PX: Record<CraneVariant, { x: number; y: number; rx: number; ry: number }> = {
  white: { x: 356.5, y: 80.2, rx: 14.5, ry: 17 },
  black: { x: 366.3, y: 79.9, rx: 13.5, ry: 12 },
};
/** The lid reaches this many px past the painted eye (the black crane's white ring is wider than that, so it shows). */
const LID_PAD_PX = 1.5;

interface CraneEyeBox { cx: number; cy: number; rx: number; ry: number }

/** Where the painted eye is drawn (100-box, before the fit) at a detail level; `fit` is the shared body fit. */
export function craneEye(variant: CraneVariant, lod: CraneLod, fit: number): CraneEyeBox {
  const e = EYE_PX[variant];
  if (lod === "full") {
    const k = CRANE_FIGURE_BOX.perPx;
    return { cx: CRANE_FIGURE_BOX.x + e.x * k, cy: CRANE_FIGURE_BOX.y + e.y * k, rx: e.rx * k, ry: e.ry * k };
  }
  const box = craneHeadBox(fit);
  const k = box.w / HEAD_CROP.side;
  return { cx: box.x + (e.x - HEAD_CROP.x) * k, cy: box.y + (e.y - HEAD_CROP.y) * k, rx: e.rx * k, ry: e.ry * k };
}

/** The head close-up fills the whole avatar box after the fit. */
export function craneHeadBox(fit: number) {
  const w = 100 / fit;
  return { x: 50 - w / 2, y: 50 - w / 2, w, h: w };
}

/** Silhouette of the figure (outer contour of its alpha, gen-crane-figure.py) = AVATAR_GEOMETRY.crane; eyes = the white crane's eye. */
const WHITE_EYE = craneEye("white", "full", 1);
export const CRANE_GEOMETRY = {
  parts: [{ kind: "path" as const, d: "M79.4 4.2L80.4 6.2L80.1 14.2L80.8 14.2L82.2 11.4L82.9 12.1L82.9 15.9L80.4 22.2L80.8 22.5L82.9 20.1L83.5 20.4L83.2 23.2L81.5 27L78.7 29.8L79.1 30.5L82.2 28.7L82.2 30.5L81.1 32.5L77 36L79.7 36.3L79.7 37L77.3 39.8L74.2 41.2L77 42.2L75.6 43.9L72.5 45L73.9 46L73.9 47.1L71.8 48.4L70.8 55L67.6 60.9L62.1 65.7L56.6 67.8L50 73L50.3 74.7L61.4 79.2L64.5 83.4L64.9 84.8L64.2 86.5L63.5 87.5L62.8 87.5L62.1 85.8L61.1 86.5L60.4 86.1L59.7 82.3L58.3 80.3L52.4 77.5L50 76.8L49.7 77.2L49.3 80.3L51.7 90.6L54.2 92.4L58.3 92.7L59.3 93.4L59.3 94.1L57.3 95.5L53.5 94.8L52.4 95.8L49.7 94.4L49.3 87.9L46.5 78.2L46.9 75.8L45.8 75.4L44.8 73.7L46.5 70.9L45.5 68.2L40.3 66.4L35.1 61.9L33.7 63.3L33.1 70.9L31.3 71.3L29.2 69.9L27.2 65.4L24.8 68.2L24.1 68.2L22.3 66.1L22.3 63.3L20.9 62.3L20.6 59.5L23 54.3L24.8 52.6L28.6 50.9L29.6 49.8L27.2 48.4L26.1 47.1L29.6 46.4L30.3 45.7L24.1 43.9L21.6 41.9L20.9 40.5L21.6 39.8L24.4 40.5L26.1 40.5L26.5 39.8L20.9 37.4L18.2 34.3L17.5 32.5L17.8 31.8L19.2 31.8L22 33.2L23.4 32.9L18.5 28.4L16.5 23.5L16.5 22.5L17.8 22.2L20.9 24.9L22 24.9L18.2 18L18.2 13.5L19.2 12.8L21.6 16.3L23 17.7L23.7 17.3L22 14.5L20.9 11.1L21.3 5.6L22.3 4.9L23.4 5.9L25.1 9.4L30.3 15.6L32 15.9L36.5 20.4L42 24.2L46.2 28.4L48.3 33.2L48.6 37.7L49.7 40.8L50.3 41.5L56.2 41.9L56.9 40.5L56.2 36.7L50.7 28.7L47.9 22.2L47.6 17.3L49.3 11.4L52.4 8L55.5 6.2L58.6 5.9L62.1 6.9L64.9 9.7L65.9 16.3L71.1 21.1L74.9 16.3L77 12.1Z" }],
  eyes: { cx: WHITE_EYE.cx, cy: WHITE_EYE.cy, gap: 0, w: WHITE_EYE.rx * 2, h: WHITE_EYE.ry * 2 },
};

/** The figure already has its 丹顶, wings and tail, and the picked overlays do not fit the felt figure: none is drawn (the selection is kept). */
export const craneHidesAccessories = true;

/** 黑 → the black crane; every other colour → the white one (tinted unless 白). */
export const craneVariantFor = (colorId: string): CraneVariant => (colorId === "black" ? "black" : "white");
/** Share of the multiply tint mixed into the white figure for colours other than 白 / 黑. */
export const TINT_MIX = 0.3;

export function craneFigureHref(variant: CraneVariant, size: number): string {
  if (craneLod(size) === "micro") return CRANE_FIGURE[variant].head[size <= 16 ? 1 : 0];
  return CRANE_FIGURE[variant].figure[size <= 40 ? 2 : size <= 80 ? 1 : 0];
}

/** The figure raster, in the body group (inside the shared fit). `tint`: the Bot colour, or null for 白 / 黑. */
export function CraneFigure({ variant, size, fit, tint, glow, gid, onError, layered = false }: {
  variant: CraneVariant; size: number; fit: number; tint: string | null; glow: boolean; gid: string; onError: () => void;
  /** 动画迭代: draw the five moving layers (craneRig.tsx) instead of the single raster (full motion, full LOD only). */
  layered?: boolean;
}) {
  const lod = craneLod(size);
  const box = lod === "micro" ? craneHeadBox(fit) : CRANE_FIGURE_BOX;
  const filter = glow ? `${gid}-crane-glow` : tint ? `${gid}-crane-tint` : null;
  return <g data-crane-figure={variant} data-crane-tint={tint ?? undefined} data-crane-glow={glow ? "true" : undefined}>
    {tint && <filter id={`${gid}-crane-tint`} colorInterpolationFilters="sRGB">
      <feFlood floodColor={tint} result="c" />
      <feBlend in="c" in2="SourceGraphic" mode="multiply" result="m" />
      <feComposite in="m" in2="SourceGraphic" operator="in" result="mi" />
      <feComposite in="mi" in2="SourceGraphic" operator="arithmetic" k2={TINT_MIX} k3={1 - TINT_MIX} />
    </filter>}
    {glow && <filter id={`${gid}-crane-glow`} x="-15%" y="-15%" width="130%" height="130%" colorInterpolationFilters="sRGB">
      {/* about 1 px dilate + 1.5 px blur on screen at any size (the box is 100 units across `size` px) */}
      <feMorphology in="SourceAlpha" operator="dilate" radius={Math.max(0.4, 55 / size)} result="d" />
      <feGaussianBlur in="d" stdDeviation={Math.max(0.9, 130 / size)} result="b" />
      <feFlood floodColor="white" floodOpacity="0.42" result="w" />
      <feComposite in="w" in2="b" operator="in" result="halo" />
      <feMerge><feMergeNode in="halo" /><feMergeNode in="SourceGraphic" /></feMerge>
    </filter>}
    {layered && lod === "full" ? <g data-crane-lod={lod} filter={filter ? `url(#${filter})` : undefined}><CraneLayerImages variant={variant} size={size} onError={onError} /></g>
      : <image data-avatar-bitmap="body" data-crane-lod={lod} href={craneFigureHref(variant, size)} x={box.x} y={box.y} width={box.w} height={box.h}
        preserveAspectRatio="xMidYMid meet" filter={filter ? `url(#${filter})` : undefined} onError={onError} />}
  </g>;
}

/** The part of an ellipse above (`upper`) or below a horizontal line at `y`, closed along a lid edge bowing by `bow`; and that edge alone. */
function lidPath(e: CraneEyeBox, y: number, upper: boolean, bow: number): { area: string; edge: string } {
  const dy = Math.max(-e.ry, Math.min(e.ry, y - e.cy));
  const half = e.rx * Math.sqrt(1 - (dy / e.ry) ** 2);
  const f = (v: number) => v.toFixed(2);
  const [l, r, q] = [`${f(e.cx - half)} ${f(y)}`, `${f(e.cx + half)} ${f(y)}`, `${f(e.cx)} ${f(y + bow)}`];
  // arc from the left end over the top (upper) or under the bottom (lower) to the right end, back along the lid edge
  return { area: `M${l}A${f(e.rx)} ${f(e.ry)} 0 ${upper === dy > 0 ? 1 : 0} ${upper ? 1 : 0} ${r}Q${q} ${l}Z`, edge: `M${l}Q${q} ${r}` };
}

/** The eyelid rig over the painted eye: blink (engine) + the expression's static lid. In the front rig, inside the fit. */
export function CraneEye({ variant, lod, fit, expression, gid }: { variant: CraneVariant; lod: CraneLod; fit: number; expression: AvatarExpression; gid: string }) {
  const eye = craneEye(variant, lod, fit);
  const pad = LID_PAD_PX * (lod === "micro" ? craneHeadBox(fit).w / HEAD_CROP.side : CRANE_FIGURE_BOX.perPx);
  const lid = { ...eye, rx: eye.rx + pad, ry: eye.ry + pad };
  const tone = variant === "black" ? "ink" : "felt";
  const id = `${gid}-crane-lid`;
  const fill = { fill: `url(#${id}-tone)` };
  const line = { stroke: tone === "ink" ? "var(--crane-lid-felt-shade)" : "var(--crane-lid-line)", strokeWidth: lid.ry * 0.16, strokeLinecap: "round" as const, fill: "none" };
  const happy = lidPath(lid, lid.cy + lid.ry * 0.05, false, -lid.ry * 0.55);
  const shape = expression === "sleepy" ? lidPath(lid, lid.cy + lid.ry * 0.12, true, lid.ry * 0.18)
    : expression === "cheery" ? happy
      : expression === "curious" ? lidPath(lid, lid.cy + lid.ry * 0.5, false, -lid.ry * 0.08) : null;
  const wink = `M${lid.cx - lid.rx * 0.8} ${lid.cy}q${lid.rx * 0.8} ${lid.ry * 0.45} ${lid.rx * 1.6} 0`;
  return <g data-avatar-eye data-side="1" data-crane-eye={variant} data-cx={eye.cx} data-cy={eye.cy}>
    <defs>
      <linearGradient id={`${id}-tone`} gradientUnits="userSpaceOnUse" x1="0" y1={lid.cy - lid.ry} x2="0" y2={lid.cy + lid.ry}>
        <stop offset="0" style={{ stopColor: `var(--crane-lid-${tone})` }} /><stop offset="1" style={{ stopColor: `var(--crane-lid-${tone}-shade)` }} />
      </linearGradient>
      <filter id={`${id}-soft`} x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation={lid.rx * 0.11} /></filter>
    </defs>
    <mask id={id} maskUnits="userSpaceOnUse" x={lid.cx - lid.rx * 2} y={lid.cy - lid.ry * 2} width={lid.rx * 4} height={lid.ry * 4}>
      <rect x={lid.cx - lid.rx * 2} y={lid.cy - lid.ry * 2} width={lid.rx * 4} height={lid.ry * 4} fill="white" />
      {/* the opening the engine squashes on a blink; slightly larger than the lid so an open eye shows no seam */}
      <g className="crane-avatar-lid"><ellipse cx={lid.cx} cy={lid.cy} rx={lid.rx + pad} ry={lid.ry + pad} fill="black" /></g>
    </mask>
    <g className="crane-avatar-pupil" />
    <g filter={`url(#${id}-soft)`}>
      <ellipse data-crane-eyelid cx={lid.cx} cy={lid.cy} rx={lid.rx} ry={lid.ry} style={fill} mask={expression === "wink" ? undefined : `url(#${id})`} />
      {shape && <g data-crane-lid-shape={expression}><path d={shape.area} style={fill} /><path d={shape.edge} style={line} /></g>}
      {expression === "wink" && <path data-crane-lid-shape="wink" d={wink} style={line} />}
      {expression !== "cheery" && expression !== "wink" && <g className="crane-avatar-happy"><path d={happy.area} style={fill} /><path d={happy.edge} style={line} /></g>}
    </g>
  </g>;
}
