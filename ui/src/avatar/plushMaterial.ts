/**
 * av6 photoreal plush material.
 *
 * Bodies are neutral greyscale bitmaps (luminance + alpha, mid-body ≈ 0.78), tinted per bot colour with one
 * shared SVG filter per (colour, variant) injected ONCE into a hidden <svg> on <body>:
 *   base   = colour × L / 0.78          (feColorMatrix multiply, scaled so 0.78 → the colour)
 *   hi     = clamp((L − 0.8) / 0.2) × .45 (feColorMatrix on the source)
 *   out    = screen(base, hi)            (feBlend screen) — reproduces ops/assets/plush/contact.png
 * The "rim" variant (inky bodies on dark) adds a faint light edge from alpha − eroded alpha.
 */
import { PLUSH_ACCESSORY, PLUSH_BODY } from "./plushAssets.ts";
import type { BotShapeId } from "../lib/bot-appearance.ts";

/** 128 px raster for avatars ≤ 48 px (incl. the 30 px sidebar at 2× DPR), 256 above. */
export const plushRes = (size: number): 0 | 1 => (size <= 48 ? 1 : 0);
export const plushBodyHref = (shape: BotShapeId, size: number): string => (PLUSH_BODY[shape] ?? PLUSH_BODY.blob)[plushRes(size)];
export const plushAccessoryHref = (name: keyof typeof PLUSH_ACCESSORY, size: number): string => PLUSH_ACCESSORY[name][plushRes(size)];

/** Frame of the body bitmaps: centred, scaled by 0.93 × the shape's fit (see geometry.json). */
export const plushFrameScale = (shapeFit: number | undefined) => 0.93 * (shapeFit ?? 1);

export const PLUSH_DEFS_ID = "crane-plush-defs";
const SVG_NS = "http://www.w3.org/2000/svg";
export const PLUSH_MID = 0.78;

function rgb(hex: string): [number, number, number] {
  const n = Number.parseInt((/^#?([0-9a-f]{6})$/i.exec(hex.trim())?.[1]) ?? "999999", 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** plain: coloured bodies; velvet: charcoal/black (softer highlight so the pile reads dark, not hazy); rim: velvet + faint light edge (dark mode). */
export type PlushVariant = "plain" | "velvet" | "rim";
export const plushFilterId = (hex: string, variant: PlushVariant = "plain") =>
  `crane-plush-${hex.replace(/[^0-9a-z]/gi, "").toLowerCase()}${variant === "plain" ? "" : `-${variant}`}`;

/** Multiply matrix (colour × L / 0.78; alpha kept). Exported for tests. */
export function plushTintMatrix(hex: string): string {
  const [r, g, b] = rgb(hex).map((c) => c / PLUSH_MID);
  const f = (v: number) => Number(v.toFixed(4));
  return `${f(r)} 0 0 0 0  0 ${f(g)} 0 0 0  0 0 ${f(b)} 0 0  0 0 0 1 0`;
}
/** Highlight screen amount: (L − .8)/.2 × k = 5k·L − 4k, clamped by the filter to [0, k]; k = .45 (contact.png), .16 velvet. */
export function plushHighlightMatrix(k = 0.45): string {
  const a = Number((5 * k).toFixed(4)), b = Number((-4 * k).toFixed(4));
  return `${a} 0 0 0 ${b}  ${a} 0 0 0 ${b}  ${a} 0 0 0 ${b}  0 0 0 1 0`;
}

function ensureRoot(doc: Document): Element | null {
  let svg: Element | null = doc.getElementById(PLUSH_DEFS_ID);
  if (!svg) {
    if (!doc.body) return null;
    svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("id", PLUSH_DEFS_ID);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.setAttribute("style", "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none");
    svg.appendChild(doc.createElementNS(SVG_NS, "defs"));
    doc.body.appendChild(svg);
  }
  return svg.querySelector("defs");
}

function el(doc: Document, name: string, attrs: Record<string, string>): Element {
  const e = doc.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

/** Inject the tint filter for a colour once (idempotent, no-op without a DOM). Returns its id. */
export function ensurePlushTint(hex: string, variant: PlushVariant = "plain",
  doc: Document | undefined = typeof document === "undefined" ? undefined : document): string {
  const id = plushFilterId(hex, variant);
  if (!doc || doc.getElementById(id)) return id;
  const defs = ensureRoot(doc);
  if (!defs) return id;
  const f = el(doc, "filter", { id, "color-interpolation-filters": "sRGB", x: "-5%", y: "-5%", width: "110%", height: "110%" });
  f.appendChild(el(doc, "feColorMatrix", { in: "SourceGraphic", type: "matrix", values: plushTintMatrix(hex), result: "base" }));
  f.appendChild(el(doc, "feColorMatrix", { in: "SourceGraphic", type: "matrix", values: plushHighlightMatrix(variant === "plain" ? 0.45 : 0.16), result: "hi" }));
  f.appendChild(el(doc, "feBlend", { in: "hi", in2: "base", mode: "screen", result: variant === "rim" ? "tinted" : "out" }));
  if (variant === "rim") {
    // Light velvet rim on dark: (alpha − eroded alpha) flooded white at low opacity, over the tinted body.
    f.appendChild(el(doc, "feMorphology", { in: "SourceAlpha", operator: "erode", radius: "1.4", result: "er" }));
    f.appendChild(el(doc, "feComposite", { in: "SourceAlpha", in2: "er", operator: "out", result: "edge" }));
    f.appendChild(el(doc, "feGaussianBlur", { in: "edge", stdDeviation: ".6", result: "edgeb" }));
    f.appendChild(el(doc, "feFlood", { "flood-color": "#ffffff", "flood-opacity": ".22", result: "white" }));
    f.appendChild(el(doc, "feComposite", { in: "white", in2: "edgeb", operator: "in", result: "rim" }));
    f.appendChild(el(doc, "feComposite", { in: "rim", in2: "SourceAlpha", operator: "in", result: "rimc" }));
    const m = el(doc, "feMerge", {});
    m.appendChild(el(doc, "feMergeNode", { in: "tinted" }));
    m.appendChild(el(doc, "feMergeNode", { in: "rimc" }));
    f.appendChild(m);
  }
  defs.appendChild(f);
  return id;
}
