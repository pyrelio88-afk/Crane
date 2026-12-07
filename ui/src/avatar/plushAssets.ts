/** av6: photoreal plush bitmaps (generated in ops/assets/plush; static imports so Vite hashes/bundles them). */
import type { BotShapeId } from "../lib/bot-appearance.ts";
import blob256 from "./assets/plush/body-blob-256.webp";
import blob128 from "./assets/plush/body-blob-128.webp";
import pebble256 from "./assets/plush/body-pebble-256.webp";
import pebble128 from "./assets/plush/body-pebble-128.webp";
import square256 from "./assets/plush/body-square-256.webp";
import square128 from "./assets/plush/body-square-128.webp";
import sparkle256 from "./assets/plush/body-sparkle-256.webp";
import sparkle128 from "./assets/plush/body-sparkle-128.webp";
import clover256 from "./assets/plush/body-clover-256.webp";
import clover128 from "./assets/plush/body-clover-128.webp";
import heart256 from "./assets/plush/body-heart-256.webp";
import heart128 from "./assets/plush/body-heart-128.webp";
import flower256 from "./assets/plush/body-flower-256.webp";
import flower128 from "./assets/plush/body-flower-128.webp";
import drop256 from "./assets/plush/body-drop-256.webp";
import drop128 from "./assets/plush/body-drop-128.webp";
import capsule256 from "./assets/plush/body-capsule-256.webp";
import capsule128 from "./assets/plush/body-capsule-128.webp";
import triangle256 from "./assets/plush/body-triangle-256.webp";
import triangle128 from "./assets/plush/body-triangle-128.webp";
import house256 from "./assets/plush/body-house-256.webp";
import house128 from "./assets/plush/body-house-128.webp";
import star256 from "./assets/plush/body-star-256.webp";
import star128 from "./assets/plush/body-star-128.webp";
import hexagon256 from "./assets/plush/body-hexagon-256.webp";
import hexagon128 from "./assets/plush/body-hexagon-128.webp";
import roundedDiamond256 from "./assets/plush/body-rounded-diamond-256.webp";
import roundedDiamond128 from "./assets/plush/body-rounded-diamond-128.webp";
import sprout256 from "./assets/plush/body-sprout-256.webp";
import sprout128 from "./assets/plush/body-sprout-128.webp";
import sail256 from "./assets/plush/body-sail-256.webp";
import sail128 from "./assets/plush/body-sail-128.webp";
import mitten256 from "./assets/plush/body-mitten-256.webp";
import mitten128 from "./assets/plush/body-mitten-128.webp";
import tidePod256 from "./assets/plush/body-tide-pod-256.webp";
import tidePod128 from "./assets/plush/body-tide-pod-128.webp";
import wingRight256 from "./assets/plush/wing-right-256.webp";
import wingRight128 from "./assets/plush/wing-right-128.webp";
import wingLeft256 from "./assets/plush/wing-left-256.webp";
import wingLeft128 from "./assets/plush/wing-left-128.webp";
import tail256 from "./assets/plush/tail-256.webp";
import tail128 from "./assets/plush/tail-128.webp";
import crown256 from "./assets/plush/crown-256.webp";
import crown128 from "./assets/plush/crown-128.webp";
// iter-1203 v2 (2026-12-03, user pick 「全身」): the 「鹤」 is the user's felt crane figure, white and black, cut out and
// cleaned by scripts/assets/gen-crane-figure.py — full figure 512/256/128 (longest side) and a head close-up for ≤ 24 px.
import craneWhite512 from "./assets/plush/crane-figure-white-512.webp";
import craneWhite256 from "./assets/plush/crane-figure-white-256.webp";
import craneWhite128 from "./assets/plush/crane-figure-white-128.webp";
import craneBlack512 from "./assets/plush/crane-figure-black-512.webp";
import craneBlack256 from "./assets/plush/crane-figure-black-256.webp";
import craneBlack128 from "./assets/plush/crane-figure-black-128.webp";
import craneHeadWhite128 from "./assets/plush/crane-head-white-128.webp";
import craneHeadWhite64 from "./assets/plush/crane-head-white-64.webp";
import craneHeadBlack128 from "./assets/plush/crane-head-black-128.webp";
import craneHeadBlack64 from "./assets/plush/crane-head-black-64.webp";

/** Body bitmaps per shape: [256 px, 128 px]. Neutral greyscale luminance + alpha, mid-body ≈ 0.78. */
export const PLUSH_BODY: Record<BotShapeId, readonly [string, string]> = {
  crane: [craneWhite256, craneWhite128], // the white figure; see CRANE_FIGURE for the black one and the head close-up
  blob: [blob256, blob128],
  pebble: [pebble256, pebble128],
  square: [square256, square128],
  sparkle: [sparkle256, sparkle128],
  clover: [clover256, clover128],
  heart: [heart256, heart128],
  flower: [flower256, flower128],
  drop: [drop256, drop128],
  capsule: [capsule256, capsule128],
  triangle: [triangle256, triangle128],
  house: [house256, house128],
  star: [star256, star128],
  hexagon: [hexagon256, hexagon128],
  "rounded-diamond": [roundedDiamond256, roundedDiamond128],
  sprout: [sprout256, sprout128],
  sail: [sail256, sail128],
  mitten: [mitten256, mitten128],
  "tide-pod": [tidePod256, tidePod128],
};
export const PLUSH_ACCESSORY = {
  wingRight: [wingRight256, wingRight128] as const,
  wingLeft: [wingLeft256, wingLeft128] as const,
  tail: [tail256, tail128] as const,
  crown: [crown256, crown128] as const,
};

/** The 「鹤」 figure rasters (final colour, not tinted by the plush filter): full figure [512, 256, 128], head [128, 64]. */
export const CRANE_FIGURE = {
  white: { figure: [craneWhite512, craneWhite256, craneWhite128], head: [craneHeadWhite128, craneHeadWhite64] },
  black: { figure: [craneBlack512, craneBlack256, craneBlack128], head: [craneHeadBlack128, craneHeadBlack64] },
} as const;
