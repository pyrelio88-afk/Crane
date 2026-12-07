/**
 * Bitmap (plush) accessories of CraneBotAvatar: wings and tail behind the body, the 丹顶 crown patch in front.
 * Moved out of components/CraneBotAvatar.tsx (2026-12-03 avatar track) unchanged apart from the crown scale.
 */
import React from "react";
import { wingSides, type AvatarAccessory, type BotShapeId } from "../lib/bot-appearance.ts";
import { plushAccessoryHref } from "./plushMaterial.ts";

/** av6: avatar px size for the behind/front rigs (picks the 128 / 256 px accessory raster). */
export const PlushSizeCtx = React.createContext<number>(126);

/** rv-fix: an accessory bitmap that fails to load is hidden (no broken-image box); the body keeps its own vector fallback. */
const hideFailedBitmap = (event: React.SyntheticEvent<SVGImageElement>) => { event.currentTarget.setAttribute("visibility", "hidden"); };

/** Wing roots per shape: [left x, right x, y] in the 100-box (before fit); roots hide behind the body edge. */
export const WING_ANCHORS: Record<BotShapeId, readonly [number, number, number]> = {
  crane: [16, 84, 60],
  blob: [15, 85, 44], pebble: [15, 85, 46], square: [15, 85, 40], sparkle: [34, 66, 36], clover: [16, 84, 42],
  heart: [16, 84, 38], flower: [16, 84, 42], drop: [22, 78, 54], capsule: [14, 86, 40], triangle: [27, 73, 60],
  house: [15, 85, 48], star: [24, 76, 46], hexagon: [17, 83, 46], "rounded-diamond": [21, 79, 40],
  sprout: [16, 85, 52], sail: [25, 85, 52], mitten: [17, 87, 50], "tide-pod": [18, 85, 52],
};

/** Wing bitmap (root = lower-left knuckle at ≈ (12%, 72%) of the square crop); rendered so the root sits at (0,0). */
const WING_ROOT = [0.12, 0.72] as const;
/** Wing raster side in the fitted 100-box: ≈ 50% of the body height (tiny ≤32 px: a small peek). */
const wingSide = (tiny: boolean) => (tiny ? 26 : 47);
/** Plump plush crane wing pointing up-and-out from a root at (0,0); the engine rotates the flap group about the root. */
function CraneWing({ x, y, mirrored = false, tiny = false }: { x: number; y: number; mirrored?: boolean; tiny?: boolean }) {
  const px = React.useContext(PlushSizeCtx);
  const S = wingSide(tiny);
  const ix = mirrored ? -(1 - WING_ROOT[0]) * S : -WING_ROOT[0] * S;
  return <g data-avatar-wing={mirrored ? "left" : "right"} transform={`translate(${x} ${y})`}>
    <g className="crane-avatar-wing-flap">
      <image key={plushAccessoryHref(mirrored ? "wingLeft" : "wingRight", px)} data-avatar-bitmap="wing" onError={hideFailedBitmap} href={plushAccessoryHref(mirrored ? "wingLeft" : "wingRight", px)} x={ix} y={-WING_ROOT[1] * S} width={S} height={S}
        preserveAspectRatio="xMidYMid meet" transform={`rotate(${mirrored ? 6 : -6})`} />
    </g>
  </g>;
}

function CraneTail({ x, y }: { x: number; y: number }) {
  // 尾羽: the plush feather-fan bitmap (root at bottom-centre), kept small and tipped outward behind the body.
  const px = React.useContext(PlushSizeCtx);
  const S = 30;
  return <g data-avatar-tail transform={`translate(${x} ${y}) rotate(58)`}>
    <g className="crane-avatar-idle-trim">
      <image key={plushAccessoryHref("tail", px)} data-avatar-bitmap="tail" onError={hideFailedBitmap} href={plushAccessoryHref("tail", px)} x={-S / 2} y={-S * 0.9} width={S} height={S} preserveAspectRatio="xMidYMid meet" />
    </g>
  </g>;
}

/** Wings / tail behind the body. The caller passes only accessories visible at this size (see accessoryLod.ts). */
export function BehindAccessory({ shape, accessory, tiny }: { shape: BotShapeId; accessory: AvatarAccessory; tiny: boolean }) {
  if (accessory === "tail") return <g data-avatar-accessory={accessory}><CraneTail x={shape === "triangle" ? 74 : 76} y={78} /></g>;
  const sides = wingSides([accessory]);
  const [lx, rx, y] = WING_ANCHORS[shape] ?? WING_ANCHORS.blob;
  return <g data-avatar-accessory={accessory}>
    {sides.left && <CraneWing x={lx} y={y} mirrored tiny={tiny} />}
    {sides.right && <CraneWing x={rx} y={y} tiny={tiny} />}
  </g>;
}

/** av6 丹顶 felt patch: the crown bitmap, ~17 box units wide (× `scale` at small sizes), slightly flattened so it hugs the head. */
const CROWN_SIDE = 17;
export function CrownPatch({ scale = 1 }: { scale?: number }) {
  const px = React.useContext(PlushSizeCtx);
  const side = CROWN_SIDE * scale;
  return <image key={plushAccessoryHref("crown", px)} data-avatar-bitmap="crown" onError={hideFailedBitmap} href={plushAccessoryHref("crown", px)} x={-side / 2} y={-side * 0.62} width={side} height={side * 0.86} preserveAspectRatio="none" />;
}
