/**
 * Size-adaptive accessory rendering (2026-12-03 avatar track).
 *
 * The accessories are drawn in a 100-unit box, so at sidebar sizes they shrink to a few device pixels: a 丹顶
 * becomes a single red dot, glasses turn into a grey smear and wings into clutter next to a 20 px face.
 * Three detail levels keep every size readable:
 *   full  (> 40 px)   everything the user picked, at its designed size;
 *   small (25–40 px)  everything except the tail at ≤ 32 px (as before), with a larger 丹顶 and glasses strokes
 *                     floored at ≈ 0.75 CSS px;
 *   micro (≤ 24 px)   ONE head mark only — the 丹顶 if picked (the crane's identity mark), otherwise the cap —
 *                     drawn larger; wings, tail, crest, feather, bow and glasses are left out.
 * Only rendering changes; the stored accessories (and data-accessories on the avatar) are untouched.
 */
import type { AvatarAccessory } from "../lib/bot-appearance.ts";

export type AccessoryLod = "full" | "small" | "micro";

/** ≤ 24 px: sidebar row leads (20) and faces (14), @-mention menu (18), workbench role chips (22), brand mark (24). */
export const AVATAR_MICRO_MAX = 24;
/** ≤ 40 px: roster rows (28–36), stacks and room clusters (26–30), appearance pickers (26–32). */
export const AVATAR_SMALL_MAX = 40;
/** The tail fan is a 2–3 px smudge at ≤ 32 px (unchanged threshold from av6). */
export const TAIL_MIN_SIZE = 33;
/** Micro keeps at most one head mark, in this order. */
export const MICRO_HEAD_MARKS: readonly AvatarAccessory[] = ["crown", "cap"];

export function accessoryLod(size: number): AccessoryLod {
  return size <= AVATAR_MICRO_MAX ? "micro" : size <= AVATAR_SMALL_MAX ? "small" : "full";
}

/** The accessories actually drawn at `size` (order preserved). */
export function visibleAccessories(selected: readonly AvatarAccessory[], size: number): AvatarAccessory[] {
  if (accessoryLod(size) === "micro") {
    const mark = MICRO_HEAD_MARKS.find((item) => selected.includes(item));
    return mark ? [mark] : [];
  }
  return selected.filter((item) => item !== "tail" || size >= TAIL_MIN_SIZE);
}

/** 丹顶 scale per level: ≈ 4 px wide at 30 px before, ≈ 5 px now; ≈ 5 px at 20 px (was ≈ 3). */
export function crownScale(lod: AccessoryLod): number {
  return lod === "micro" ? 1.6 : lod === "small" ? 1.3 : 1;
}

/** A stroke of `designed` box units, floored so it is at least `cssPx` CSS px on screen at this size and body fit. */
export function strokeFloor(designed: number, cssPx: number, size: number, fit: number): number {
  return Math.max(designed, (cssPx * 100) / Math.max(1, size * fit));
}

/** Glasses lens height in box units: taller than the eyes below full detail so the thicker rim clears them. */
export function lensHeight(lod: AccessoryLod): number {
  return lod === "full" ? 15 : 20;
}
