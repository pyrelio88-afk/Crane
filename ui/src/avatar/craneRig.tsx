/**
 * 动画迭代 (iter-1203): the 「鹤」 as moving parts. In full motion at > 24 px the figure is drawn as its five layers
 * (craneLayers.ts, cut by scripts/assets/gen-crane-layers.py) instead of the single raster; each moving part sits in a
 * pivot group so the CSS keyframes (idleActions.ts) turn it about its own joint: wings at the shoulder, head + neck at
 * the neck base, the raised leg at the hip. The eyelid rig (front SVG) is wrapped in the same head pivot, so it moves
 * with the painted eye. At rest the layers composite back to the figure; still / reduced motion keep the single raster.
 */
import React from "react";
import { CRANE_LAYER_ORDER, CRANE_LAYERS, type CraneLayerId } from "./craneLayers.ts";

type MovingPart = Exclude<CraneLayerId, "body">;

/** `translate(pivot) · [CSS transform of .crane-layer-<part>] · translate(−pivot)`; `part` null = no wrapper. */
export function CranePivot({ part, children }: { part: MovingPart | null; children: React.ReactNode }) {
  if (!part) return <>{children}</>;
  const [px, py] = CRANE_LAYERS[part].pivot;
  return <g transform={`translate(${px} ${py})`}>
    <g className={`crane-layer-${part}`} data-crane-pivot={part}><g transform={`translate(${-px} ${-py})`}>{children}</g></g>
  </g>;
}

/** The five layers, back to front, at the raster size for `size` (512 / 256 / 128 like the single figure). */
export function CraneLayerImages({ variant, size, onError }: { variant: "white" | "black"; size: number; onError: () => void }) {
  const i = size <= 40 ? 2 : size <= 80 ? 1 : 0;
  return <>{CRANE_LAYER_ORDER.map((id) => {
    const l = CRANE_LAYERS[id];
    const img = <image key={id} data-crane-layer={id} data-avatar-bitmap={id === "body" ? "body" : undefined} href={l.href[variant][i]}
      x={l.x} y={l.y} width={l.w} height={l.h} preserveAspectRatio="none" onError={onError} />;
    return id === "body" ? img : <CranePivot key={id} part={id}>{img}</CranePivot>;
  })}</>;
}
