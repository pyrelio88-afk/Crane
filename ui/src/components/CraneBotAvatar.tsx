import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { fnv1a, parseBotAvatarSpec, resolveBotColor, resolveBotFillHex, resolveBotShape, type AvatarAccessory as Accessory, type AvatarStyle, type BotShapeId } from "../lib/bot-appearance.ts";
import { parseSealSpec } from "../lib/avatar-theme.ts";
import { useAppStore } from "../store/app-store.ts";
import { AvatarInstance, attachAvatar, motionMode, resetRig, type AvatarRig } from "../avatar/idleEngine.ts";
import { plushTier, type PlushTier } from "../avatar/plushGeometry.ts";
import { ensurePlushTint, plushBodyHref, plushFilterId, plushFrameScale } from "../avatar/plushMaterial.ts";
import { BehindAccessory, CrownPatch, PlushSizeCtx } from "../avatar/plushAccessories.tsx";
import { accessoryLod, crownScale, lensHeight, strokeFloor, visibleAccessories, type AccessoryLod } from "../avatar/accessoryLod.ts";
import { CRANE_GEOMETRY, CraneEye, CraneFigure, craneFigureHref, craneHidesAccessories, craneLod, craneVariantFor } from "../avatar/craneFigure.tsx";
import { CranePivot } from "../avatar/craneRig.tsx";
import { gazeToward, prefersReducedMotion, subscribePointer } from "../avatar/pointer.ts";
import { ensureIdleMotionCss, idleActionsFor } from "../avatar/idleActions.ts";
import { startIdleActions } from "../avatar/idleScheduler.ts";
import { useAppReduceMotion } from "../avatar/motionPrefs.ts";
import "./crane-avatar.css";

export type CraneBotStatus = "online" | "busy" | "attention" | "offline" | "error";

export const CRANE_STATUS_LABEL: Record<CraneBotStatus, string> = {
  online: "在线",
  busy: "运行中",
  attention: "需要处理",
  offline: "离线",
  error: "出错",
};

/* ------------------------------------------------------------------ geometry (100 × 100 box) */

type Pt = readonly [number, number];

/** Closed polygon whose corners are rounded with quadratic curves of radius `r` (clamped per edge). */
export function roundedPolygon(points: readonly Pt[], r: number): string {
  const n = points.length;
  let d = "";
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const cur = points[i];
    const next = points[(i + 1) % n];
    const inLen = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
    const outLen = Math.hypot(next[0] - cur[0], next[1] - cur[1]);
    const rr = Math.min(r, inLen / 2, outLen / 2);
    const a: Pt = [cur[0] + ((prev[0] - cur[0]) / inLen) * rr, cur[1] + ((prev[1] - cur[1]) / inLen) * rr];
    const b: Pt = [cur[0] + ((next[0] - cur[0]) / outLen) * rr, cur[1] + ((next[1] - cur[1]) / outLen) * rr];
    d += `${i === 0 ? "M" : "L"}${a[0].toFixed(2)} ${a[1].toFixed(2)}Q${cur[0].toFixed(2)} ${cur[1].toFixed(2)} ${b[0].toFixed(2)} ${b[1].toFixed(2)}`;
  }
  return `${d}Z`;
}

function regular(sides: number, radius: number, rotationDeg: number, cx = 50, cy = 50): Pt[] {
  return Array.from({ length: sides }, (_, i) => {
    const a = ((rotationDeg + (360 / sides) * i) * Math.PI) / 180;
    return [cx + radius * Math.cos(a), cy + radius * Math.sin(a)] as const;
  });
}

function starPoints(tips: number, outer: number, inner: number, rotationDeg = -90): Pt[] {
  return Array.from({ length: tips * 2 }, (_, i) => {
    const a = ((rotationDeg + (180 / tips) * i) * Math.PI) / 180;
    const rad = i % 2 === 0 ? outer : inner;
    return [50 + rad * Math.cos(a), 50 + rad * Math.sin(a)] as const;
  });
}

/** R18 sparkle: tip circles of radius `rt` at `outer`, joined by concave cubic waists (tangent angle `phi`, handle `pull`). */
export function plumpSparkle(outer: number, rt: number, phi: number, pull: number): string {
  const cx = outer - rt;
  const rot = (x: number, y: number, k: number): Pt => {
    const a = (k * Math.PI) / 2 - Math.PI / 2;
    return [50 + x * Math.cos(a) - y * Math.sin(a), 50 + x * Math.sin(a) + y * Math.cos(a)] as const;
  };
  const f = (p: Pt) => `${p[0].toFixed(2)} ${p[1].toFixed(2)}`;
  let d = "";
  for (let k = 0; k < 4; k++) {
    const a0 = rot(cx + rt * Math.cos(-phi), rt * Math.sin(-phi), k);
    const a1 = rot(cx + rt * Math.cos(phi), rt * Math.sin(phi), k);
    d += `${k === 0 ? "M" : "L"}${f(a0)}A${rt} ${rt} 0 0 1 ${f(a1)}`;
    const p0x = cx + rt * Math.cos(phi);
    const p0y = rt * Math.sin(phi);
    const p3x = rt * Math.sin(phi);
    const p3y = cx + rt * Math.cos(phi);
    d += `C${f(rot(p0x - pull * Math.sin(phi), p0y + pull * Math.cos(phi), k))} ${f(rot(p3x + pull * Math.cos(phi), p3y - pull * Math.sin(phi), k))} ${f(rot(p3x, p3y, k))}`;
  }
  return `${d}Z`;
}

type Primitive = { kind: "path"; d: string } | { kind: "circle"; cx: number; cy: number; r: number };

export interface AvatarGeometry {
  parts: Primitive[];
  /** Where the two eyes sit (centre point between them). */
  eyes: { cx: number; cy: number; gap: number; w: number; h: number };
  /**
   * R18 r2: uniform scale about the box centre (default 1) so the body never comes
   * within 2% of the 100×100 box during the breathe / thinking-wobble keyframes.
   */
  fit?: number;
}

export const AVATAR_BODY_SCALE = 0.93;

export const AVATAR_GEOMETRY: Record<BotShapeId, AvatarGeometry> = {
  crane: CRANE_GEOMETRY, // iter-1203 v2 「鹤」: the felt crane figure; silhouette, eyelid rig and rasters in avatar/craneFigure.tsx
  blob: {
    parts: [{ kind: "path", d: "M49 8C73 6 93 25 94 49C96 74 77 92 54 93C29 96 8 79 7 54C6 30 23 10 49 8Z" }],
    eyes: { cx: 50, cy: 52, gap: 19, w: 10, h: 17 },
  },
  pebble: {
    // A soft cloud: three overlapping lobes on a wide base.
    parts: [
      { kind: "circle", cx: 33, cy: 56, r: 27 },
      { kind: "circle", cx: 67, cy: 56, r: 27 },
      { kind: "circle", cx: 52, cy: 38, r: 28 },
      { kind: "path", d: roundedPolygon([[12, 60], [88, 60], [88, 82], [12, 82]], 14) },
    ],
    eyes: { cx: 51, cy: 54, gap: 17, w: 10, h: 18 },
  },
  square: { parts: [{ kind: "path", d: roundedPolygon([[8, 8], [92, 8], [92, 92], [8, 92]], 28) }], eyes: { cx: 50, cy: 50, gap: 17, w: 10, h: 19 } },
  // R18: round-tipped arms with soft concave waists (was a thin spiky 菱形, waist 22/47);
  // r2: crisper tips (r 11.5 → 7.2) so it still reads as a 4-point sparkle at 24–32px.
  sparkle: { parts: [{ kind: "path", d: plumpSparkle(47, 7.2, 1.1, 26.4) }], eyes: { cx: 50, cy: 48, gap: 14, w: 8, h: 15 }, fit: 0.92 },
  clover: {
    parts: [
      { kind: "circle", cx: 50, cy: 28, r: 23 },
      { kind: "circle", cx: 72, cy: 50, r: 23 },
      { kind: "circle", cx: 50, cy: 72, r: 23 },
      { kind: "circle", cx: 28, cy: 50, r: 23 },
      { kind: "circle", cx: 50, cy: 50, r: 22 },
    ],
    eyes: { cx: 50, cy: 50, gap: 16, w: 9, h: 17 },
    fit: 0.975,
  },
  heart: {
    // R18: ≈1:1 with round full lobes and a soft tip (was 84×78, pinched bottom).
    parts: [{ kind: "path", d: "M50 93C42 90 6 65 6 40C6 19 18 8 32 8C41 8 48 14 51 23C54 13 63 7 72 8C86 9 95 21 94 40C93 65 61 89 50 93Z" }],
    eyes: { cx: 51, cy: 46, gap: 19, w: 9, h: 16 },
    fit: 0.98,
  },
  flower: {
    parts: [
      ...regular(6, 27, -90).map(([cx, cy]) => ({ kind: "circle" as const, cx, cy, r: 19 })),
      { kind: "circle", cx: 50, cy: 50, r: 28 },
    ],
    eyes: { cx: 50, cy: 50, gap: 15, w: 9, h: 16 },
  },
  drop: {
    parts: [{ kind: "path", d: "M50 6C62 24 88 44 88 63C88 81 71 94 50 94C29 94 12 81 12 63C12 44 38 24 50 6Z" }],
    eyes: { cx: 50, cy: 62, gap: 16, w: 9, h: 17 },
  },
  capsule: { parts: [{ kind: "path", d: roundedPolygon([[6, 24], [94, 24], [94, 78], [6, 78]], 27) }], eyes: { cx: 50, cy: 51, gap: 17, w: 10, h: 18 } },
  triangle: { parts: [{ kind: "path", d: roundedPolygon([[50, 8], [94, 88], [6, 88]], 16) }], eyes: { cx: 50, cy: 62, gap: 14, w: 8, h: 15 } },
  house: { parts: [{ kind: "path", d: roundedPolygon([[50, 6], [92, 40], [92, 92], [8, 92], [8, 40]], 14) }], eyes: { cx: 50, cy: 60, gap: 17, w: 9, h: 17 } },
  star: { parts: [{ kind: "path", d: roundedPolygon(starPoints(5, 49, 26), 9) }], eyes: { cx: 50, cy: 54, gap: 13, w: 8, h: 14 } },
  hexagon: { parts: [{ kind: "path", d: roundedPolygon(regular(6, 46, -90), 12) }], eyes: { cx: 50, cy: 50, gap: 17, w: 10, h: 18 } },
  "rounded-diamond": {
    parts: [{ kind: "path", d: "M40 9Q50 2 60 9L91 40Q99 50 91 60L60 91Q50 98 40 91L9 60Q1 50 9 40Z" }],
    eyes: { cx: 50, cy: 50, gap: 18, w: 9, h: 16 }, fit: 0.94,
  },
  sprout: {
    parts: [{ kind: "path", d: "M55 92C27 92 9 76 9 55C9 35 23 23 41 26C39 15 45 7 56 8C69 9 80 20 78 33C86 39 92 48 92 62C92 81 75 92 55 92Z" }],
    eyes: { cx: 50, cy: 55, gap: 18, w: 10, h: 16 },
  },
  sail: {
    parts: [{ kind: "path", d: "M13 64C21 38 44 12 69 8C81 6 88 12 86 24C84 39 88 52 92 66C97 87 83 92 58 92H32C13 92 7 81 13 64Z" }],
    eyes: { cx: 56, cy: 55, gap: 18, w: 10, h: 17 },
  },
  mitten: {
    parts: [{ kind: "path", d: "M45 90C26 89 14 78 13 62C5 55 5 46 11 40C17 34 24 36 29 42C26 21 36 9 52 8C74 7 91 25 92 51C94 76 79 90 58 91Z" }],
    eyes: { cx: 55, cy: 51, gap: 19, w: 10, h: 17 },
  },
  "tide-pod": {
    parts: [{ kind: "path", d: "M14 65C10 52 12 36 23 24C30 17 41 14 52 16C64 18 67 12 75 10C82 8 87 13 85 22C83 33 81 38 86 46C91 52 94 62 90 72C84 87 68 93 50 91C33 89 20 82 14 65Z" }],
    eyes: { cx: 51, cy: 55, gap: 19, w: 9, h: 16 },
  },
};

const CROWN_ANCHORS: Record<BotShapeId, Pt> = {
  crane: [50, 9], blob: [52, 14], pebble: [51, 16], square: [52, 14], sparkle: [51, 16], clover: [50, 13],
  heart: [69, 15], flower: [50, 13], drop: [53, 17], capsule: [51, 28], triangle: [52, 18],
  house: [50, 17], star: [51, 15], hexagon: [50, 15], "rounded-diamond": [52, 13],
  sprout: [57, 16], sail: [66, 16], mitten: [56, 16], "tide-pod": [42, 24],
};

/** Eye scale vs the R18 geometry: bigger, simple, glossy eyes (v0.10.1 soft material). */
export const AVATAR_EYE_SCALE = 1.22;
export const AVATAR_PUPIL = "#1f1d26";

function AvatarEyes({ eyes, expression, pupil = AVATAR_PUPIL }: { eyes: AvatarGeometry["eyes"]; expression: AvatarStyle["avatarExpression"]; pupil?: string }) {
  const width = eyes.w * 0.81 * AVATAR_EYE_SCALE;
  const height = eyes.h * 0.72 * AVATAR_EYE_SCALE;
  const gap = eyes.gap * 1.08;
  // av4: each eye = lid group (engine scales it for blinks, 4% floor) > pupil group (engine moves it for
  // saccades / gaze) + a catchlight that stays put while the pupil moves; plus a hidden happy arc (click / done).
  return <>{[-1, 1].map((side) => {
    const x = eyes.cx + side * gap / 2;
    const winkClosed = expression === "wink" && side === 1;
    const happyArc = <path className="crane-avatar-happy" d={`M${x - width / 2} ${eyes.cy + 2}q${width / 2} ${-height * 0.6} ${width} 0`}
      fill="none" stroke={pupil} strokeWidth={Math.max(3, width * 0.36)} strokeLinecap="round" />;
    if (expression === "cheery" || expression === "sleepy" || winkClosed) {
      const happy = expression === "cheery" || winkClosed;
      const curve = happy ? -height * 0.6 : height * 0.22;
      const y = eyes.cy + (happy ? 2 : -1);
      return <g key={side} data-avatar-eye data-side={side}><g className="crane-avatar-lid"><g className="crane-avatar-pupil">
        <path d={`M${x - width / 2} ${y}q${width / 2} ${curve} ${width} 0`} fill="none" stroke={pupil} strokeWidth={Math.max(3, width * 0.36)} strokeLinecap="round" />
      </g></g></g>;
    }
    const curious = expression === "curious";
    const surprised = expression === "surprised";
    const rx = width * (surprised ? 0.66 : curious ? 0.56 : 0.5);
    const ry = (surprised ? width * 1.32 : curious ? width * 1.12 : height) / 2;
    const cy = eyes.cy - (surprised ? 1.5 : 0);
    return <g key={side} data-avatar-eye data-side={side}>
      <g className="crane-avatar-lid">
        <g className="crane-avatar-eye-open">
          <g className="crane-avatar-pupil"><ellipse cx={x} cy={cy} rx={rx} ry={ry} fill={pupil} /></g>
          <circle data-avatar-catchlight cx={x - rx * 0.32} cy={cy - ry * 0.42} r={Math.max(1.1, rx * 0.34)} fill={pupil === AVATAR_PUPIL ? "#ffffff" : "#3a3a42"} />
        </g>
        {happyArc}
      </g>
    </g>;
  })}</>;
}

/* ------------------------------------------------------------------ soft single-hue material */

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt((/^#?([0-9a-f]{6})$/i.exec(hex.trim())?.[1]) ?? "999999", 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function scaleHex(hex: string, k: number): string {
  return `#${hexToRgb(hex).map((c) => Math.round(c * k).toString(16).padStart(2, "0")).join("")}`;
}
/** Same-hue tone: t > 0 mixes toward a warm white, t < 0 toward a deep shade of the same hue. */
export function toneOf(hex: string, t: number): string {
  const [r, g, b] = hexToRgb(hex);
  const target = t >= 0 ? [255, 250, 244] : [r * 0.42, g * 0.38, b * 0.48];
  const k = Math.abs(t);
  const mix = (c: number, d: number) => Math.round(c + (d - c) * k).toString(16).padStart(2, "0");
  return `#${mix(r, target[0])}${mix(g, target[1])}${mix(b, target[2])}`;
}

const ACCESSORY_PAINT_ORDER: Accessory[] = ["crown", "crest", "feather", "cap", "bow", "glasses"];
/** av2: wings and tail sit BEHIND the body silhouette, only their tips peek out. */
const BEHIND_ORDER: Accessory[] = ["tail", "crane-wing-left", "crane-wing", "crane-wings"];

/** rv-fix: per-instance id prefix for the accessory gradients (no duplicate document-global ids). */
const GradIdCtx = React.createContext<string>("crane");

function AvatarAccessory({ shape, eyes, accessory, withCap, lod, glassesWidth, haloWidth, ink, rim }: {
  shape: BotShapeId;
  eyes: AvatarGeometry["eyes"];
  accessory: Accessory;
  withCap: boolean;
  /** Detail level for this avatar size (accessoryLod.ts). */
  lod: AccessoryLod;
  glassesWidth: number;
  haloWidth: number;
  /** Near-black body: the grey crest and the deep cap / bow would vanish into it. */
  ink: boolean;
  /** Opacity of the light outline on the cap / bow (0 = none): ink bodies and the dark theme, where they meet a dark page. */
  rim: number;
}) {
  const gid = React.useContext(GradIdCtx);
  const halo = rim > 0 ? { stroke: "white", strokeOpacity: rim, strokeWidth: haloWidth, paintOrder: "stroke" } : {};
  if (accessory === "glasses") {
    const { cx, cy, gap } = eyes;
    const lens = gap * 0.44;
    const lh = lensHeight(lod);
    return <g data-avatar-accessory={accessory} fill="none" stroke="currentColor" strokeWidth={glassesWidth} strokeLinecap="round" opacity=".9">
      {[-1, 1].map((side) => <rect key={side} x={cx + (side * gap) / 2 - lens} y={cy - lh / 2 + 0.1} width={lens * 2} height={lh} rx={6.5} fill="#ffffff" fillOpacity=".12" />)}
      <path d={`M${cx - gap / 2 + lens} ${cy - 1}q${gap / 2 - lens} -2.5 ${gap - 2 * lens} 0`} />
    </g>;
  }
  const [x, y] = CROWN_ANCHORS[shape];
  if (accessory === "crown") {
    // 丹顶: a small red felt patch (≈ 18% of the body width) sitting on top of the head.
    return <g data-avatar-accessory={accessory} transform={`translate(${x} ${y + 3})`}>
      <g className="crane-avatar-crown-inner">
        <CrownPatch scale={crownScale(lod)} />
      </g>
    </g>;
  }
  if (accessory === "crest") {
    // 冠羽: three soft rounded plumes in a muted warm grey (cream on a near-black body, where grey disappears).
    const plume = `url(#${gid}-${ink ? "wing" : "plume"}-tone)`;
    const cx = x - (withCap ? 15 : 6);
    return <g data-avatar-accessory={accessory} transform={`translate(${Math.max(24, cx)} ${y + 5}) rotate(-12)`}>
      <g className="crane-avatar-idle-trim">
        <path d="M-1 2C-7 0-10-6-8-10C-5-9-2-5 0 1Z" fill={plume} />
        <path d="M2 2C6-1 11-3 13-1C12 2 7 4 2 3Z" fill={plume} />
        <path d="M0 2C-3-4-2-11 2-15C5-11 4-4 1 2Z" fill={plume} />
      </g>
    </g>;
  }
  if (accessory === "feather") return (
    <g data-avatar-accessory={accessory} transform={`translate(${Math.min(x + (withCap ? 13 : 5), 73)} ${y + (withCap ? 2 : 8)})`}>
      <g className="crane-avatar-idle-trim">
        <path d="M-4 4C-6-3-2-8 4-13C9-17 15-18 21-18C19-11 15-3 9 1C5 4 0 5-4 4Z" fill={`url(#${gid}-wing-tone)`} />
        <path d="M-5 6C-4 1 0-6 7-9C7-4 3 1-2 5Z" fill="#5b5662" />
        <path d="M-5 6Q2-3 13-12" fill="none" stroke="#a89e94" strokeWidth="1" strokeLinecap="round" />
      </g>
    </g>
  );
  if (accessory === "cap") return <g data-avatar-accessory={accessory} transform={`translate(${x} ${y + 1}) rotate(-9)`}>
    <path d="M-16 2C-16-5-10-11-3-11C5-11 10-6 12 0L19 2C24 4 20 7 15 7L-16 5Q-19 4-16 2Z" fill={`url(#${gid}-deep-tone)`} {...halo} />
    <path d="M-12-3C-10-7-6-9-2-9" fill="none" stroke="#fff" strokeOpacity=".35" strokeWidth="1.6" strokeLinecap="round" />
    <path d="M-14 3Q-3 4 12 1" fill="none" stroke="#000" strokeOpacity=".25" strokeWidth="1" />
  </g>;
  // 蝴蝶结 stays top-left; with a cap it drops below the brim instead of sitting on it.
  return <g data-avatar-accessory={accessory} transform={`translate(${Math.max(30, eyes.cx - 17) - (withCap ? 3 : 0)} ${Math.max(22, y + 8) + (withCap ? 7 : 0)}) rotate(-16) scale(.88)`}>
    <path d="M0 0C-4-4-8-7-12-6C-15-5-14 6-11 7C-7 7-3 4 0 1ZM0 0C5-4 10-6 13-4C15-2 13 6 10 6C6 6 3 3 0 1Z" fill={`url(#${gid}-deep-tone)`} {...halo} />
    <path d="M-10-3.5C-8-4-6-3-4-1.5M8-3.5C9-3.5 10-3 11-2" fill="none" stroke="#fff" strokeOpacity=".4" strokeWidth="1.1" strokeLinecap="round" />
    <rect x="-3" y="-3.5" width="6" height="7" rx="2.5" fill={`url(#${gid}-deep-tone)`} />
  </g>;
}

/* ------------------------------------------------------------------ colour helpers */

function luminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 0.5;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

export function eyeColorFor(body: string): string {
  const value = luminance(body);
  return 1.05 / (value + 0.05) > (value + 0.05) / (luminance("#121212") + 0.05) ? "#ffffff" : "#121212";
}

export { avatarPointerSubscribers, gazeToward, prefersReducedMotion } from "../avatar/pointer.ts";

/* ------------------------------------------------------------------ component */

export interface CraneBotAvatarProps extends AvatarStyle {
  seed: string;
  name?: string;
  shape?: string | null;
  color?: string | null;
  /** Uploaded photo (data:image/…) or an avatar spec ("crane:star:blue"). */
  avatar?: string | null;
  size?: number;
  status?: CraneBotStatus | null;
  thinking?: boolean;
  /** av4 (optional): reply is streaming — talk bob; a happy hop plays when it ends. */
  streaming?: boolean;
  /** "global": eyes track the pointer anywhere; "near": only within ~3 avatar widths; false: never. */
  follow?: "global" | "near" | false;
  /** Increment to play the poke (click) reaction. */
  poke?: number;
  greetOnMount?: boolean;
  /** Force the static frame (also automatic under prefers-reduced-motion). */
  still?: boolean;
  /** Colour behind the avatar; the status dot ring uses it. */
  ring?: string;
  className?: string;
  /** When set, the avatar is announced with this label instead of being decorative. */
  label?: string;
}

export function CraneBotAvatar({
  seed, name, shape, color, avatar, avatarExpression = "calm", avatarAccessory, avatarAccessories, size = 36, status = null, thinking = false, streaming = false, follow = "near", poke = 0, still = false,
  greetOnMount = false, ring = "var(--crane-avatar-ring, var(--surface))", className = "", label,
}: CraneBotAvatarProps) {
  const isDark = useAppStore((state) => state.resolvedTheme) === "dark";
  const host = useRef<HTMLSpanElement>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const inst = useRef<AvatarInstance | null>(null);
  const uid = useId().replace(/:/g, "");
  const [reduced, setReduced] = useState(prefersReducedMotion);
  // 动画迭代: the system's reduced motion and the app's 「减少动态」 both mean a still frame (no blink either)
  const appReduce = useAppReduceMotion();
  const isStatic = still || reduced || appReduce;
  const mode = motionMode(false, isStatic);
  const photo = avatar && avatar.startsWith("data:image/") ? avatar : null;
  const seal = parseSealSpec(avatar);
  const hasCustomArtwork = Boolean(photo || seal);
  const spec = parseBotAvatarSpec(avatar ?? null);
  const shapeId = resolveBotShape(seed, shape ?? spec?.shape, { name, avatar });
  const body = resolveBotFillHex(seed, color ?? spec?.color, shapeId, isDark);
  const eyeColor = eyeColorFor(body);
  const geo = AVATAR_GEOMETRY[shapeId] ?? AVATAR_GEOMETRY.blob;
  const selectedAccessories = avatarAccessories ?? (avatarAccessory ? [avatarAccessory] : []);
  const accKey = selectedAccessories.join(" ");
  // Size-adaptive accessories: what is drawn at this size (the selection itself is unchanged).
  const lod = accessoryLod(size);
  const isCrane = shapeId === "crane"; // the felt figure: no accessory overlays (selection kept), its own eyelid rig
  const craneLayered = isCrane && !hasCustomArtwork && mode === "full" && craneLod(size) === "full"; // 动画迭代: moving parts
  const shown = isCrane && craneHidesAccessories ? [] : visibleAccessories(selectedAccessories, size);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(query.matches);
    query.addEventListener?.("change", sync);
    return () => query.removeEventListener?.("change", sync);
  }, []);

  // av4: one shared rAF engine for every avatar (blink, saccades, breath, fidgets, doze, springs).
  useEffect(() => {
    const el = host.current;
    if (mode === "none" || hasCustomArtwork || !el) return;
    const q = <T extends Element>(sel: string) => el.querySelector<T>(sel);
    const rig: AvatarRig = {
      wrap: wrap.current,
      eyes: [...el.querySelectorAll<SVGGElement>("[data-avatar-eye]")].map((eye) => ({
        lid: eye.querySelector<SVGGElement>(".crane-avatar-lid")!,
        pupil: eye.querySelector<SVGGElement>(".crane-avatar-pupil")!,
        cx: geo.eyes.cx, cy: Number(eye.getAttribute("data-cy") ?? geo.eyes.cy),
      })).filter((e) => e.lid && e.pupil),
      wings: [...el.querySelectorAll<SVGGElement>(".crane-avatar-wing-flap")],
      crest: q<SVGGElement>('[data-avatar-accessory="crest"] .crane-avatar-idle-trim'),
      crown: q<SVGGElement>(".crane-avatar-crown-inner"),
      tail: size <= 32 ? null : q<SVGGElement>("[data-avatar-tail] .crane-avatar-idle-trim"),
    };
    const instance = new AvatarInstance(seed, rig, { size, mode, thinking, streaming, hovered: false, gaze: null, lean: 0 });
    instance.onBlink = (on) => { if (on) el.setAttribute("data-blink", "true"); else el.removeAttribute("data-blink"); };
    instance.onHappy = (on) => { if (on) el.setAttribute("data-happy", "true"); else el.removeAttribute("data-happy"); };
    inst.current = instance;
    const detach = attachAvatar(instance, el);
    return () => {
      detach();
      inst.current = null;
      el.removeAttribute("data-blink");
      el.removeAttribute("data-happy");
      resetRig(rig);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, hasCustomArtwork, seed, size, shapeId, avatarExpression, accKey]);

  useEffect(() => {
    const i = inst.current;
    if (!i) return;
    i.inputs.thinking = thinking;
    i.inputs.streaming = streaming;
    if (thinking || streaming) i.activity();
    else i.wake();
  }, [thinking, streaming]);

  // 动画迭代: idle actions every 6–14 s (CSS keyframes; one shared timer for every avatar, seeded by the bot id)
  const idleKind = photo ? "photo" : seal ? null : shapeId === "crane" && craneLod(size) === "micro" ? "crane-micro" : shapeId;
  useEffect(() => {
    const el = host.current;
    if (mode !== "full" || !idleKind || !el) return;
    ensureIdleMotionCss();
    return startIdleActions(el, seed, idleActionsFor(idleKind));
  }, [mode, idleKind, seed]);

  // Pointer tracking: one shared window listener; the engine springs the pupils toward the target.
  useEffect(() => {
    if (isStatic || hasCustomArtwork || !follow || thinking) {
      if (inst.current) inst.current.inputs.gaze = null;
      return;
    }
    const unsubscribe = subscribePointer((x, y, inside) => {
      const el = host.current;
      const i = inst.current;
      if (!el || !i) return;
      const rect = el.getBoundingClientRect();
      const near = follow === "global" || (inside && Math.hypot(x - (rect.left + rect.width / 2), y - (rect.top + rect.height / 2)) < Math.max(140, rect.width * 3.2));
      i.inputs.gaze = inside && near ? gazeToward(rect, x, y, Math.max(90, rect.width * 2.4)) : null;
      if (i.inputs.hovered) i.inputs.lean = gazeToward(rect, x, y, rect.width)[0];
      if (size > 32 && inside) i.activity();
    });
    return () => { unsubscribe(); if (inst.current) inst.current.inputs.gaze = null; };
  }, [isStatic, hasCustomArtwork, follow, thinking, size]);

  // Poke / greet: engine reaction; data-poke stays as a marker for the surface.
  useEffect(() => {
    if ((!poke && !greetOnMount) || isStatic) return;
    const el = host.current;
    if (!el) return;
    el.setAttribute("data-poke", String(poke));
    inst.current?.react(poke ? "poke" : "hop");
    const done = setTimeout(() => el.removeAttribute("data-poke"), 700);
    return () => { clearTimeout(done); el.removeAttribute("data-poke"); };
  }, [poke, isStatic, greetOnMount]);

  const onEnter = () => { const i = inst.current; if (!i || mode !== "full") return; i.inputs.hovered = true; i.activity(); i.maybeBlink(0.4); };
  const onLeave = () => { const i = inst.current; if (!i) return; i.inputs.hovered = false; i.inputs.lean = 0; if (follow !== "global") i.inputs.gaze = null; };
  const onMove = (event: React.PointerEvent) => {
    const i = inst.current, el = host.current;
    if (!i || !el || mode !== "full" || thinking) return;
    const rect = el.getBoundingClientRect();
    i.inputs.gaze = gazeToward(rect, event.clientX, event.clientY, Math.max(60, rect.width * 1.6));
    i.inputs.lean = gazeToward(rect, event.clientX, event.clientY, rect.width)[0];
  };
  const onClick = () => { if (follow !== false) inst.current?.react("poke"); };

  const dot = Math.max(6, Math.round(size * 0.24));
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true as const };
  const addsOuterSilhouette = shown.some((item) => item !== "glasses") || isCrane; // the figure's spread wings
  const fit = (geo.fit ?? 1) * (addsOuterSilhouette ? 0.86 : AVATAR_BODY_SCALE);
  const fitTransform = `translate(50 50) scale(${fit}) translate(-50 -50)`;
  const tier: PlushTier = plushTier(size);
  const inkyOnDark = isDark && luminance(body) < 0.06;
  const inky = luminance(body) < 0.06;
  const smallDark = inkyOnDark && size <= 48;
  const tone = inky ? toneOf(body, isDark ? (smallDark ? 0.15 : 0.24) : 0.2) : body;
  // av6: charcoal/black reads as dark velvet — lift the tint so the pile shows; on dark add a faint light rim (filter variant).
  // Very light bodies (white "black" in dark mode) are pulled down a touch so the ×1/.78 multiply doesn't clip to flat white.
  const plushTone = inky ? toneOf(body, isDark ? (smallDark ? 0.12 : 0.1) : 0.16) : luminance(body) > 0.7 ? scaleHex(body, 0.8) : body;
  const plushVariant = inkyOnDark ? "rim" : inky || luminance(body) > 0.7 ? "velvet" : "plain";
  const tintId = plushFilterId(plushTone, plushVariant);
  const colorId = resolveBotColor(seed, color ?? spec?.color, shapeId);
  const craneVariant = craneVariantFor(colorId), craneTint = colorId === "white" || colorId === "black" ? null : body; // 「鹤」: 黑 / 白 untinted
  const bodyHref = isCrane ? craneFigureHref(craneVariant, size) : plushBodyHref(shapeId, size);
  const frame = plushFrameScale(geo.fit);
  const [failedHref, setFailedHref] = useState<string | null>(null);
  const bitmapOk = failedHref !== bodyHref;
  useLayoutEffect(() => { ensurePlushTint(plushTone, plushVariant); }, [plushTone, plushVariant]);
  const shapeEls = () => geo.parts.map((part, index) => part.kind === "circle" ? <circle key={index} cx={part.cx} cy={part.cy} r={part.r} /> : <path key={index} d={part.d} />);
  const behind = BEHIND_ORDER.filter((item) => shown.includes(item) && (item !== "crane-wing" || !shown.includes("crane-wings")));

  return (
    <span
      ref={host}
      {...a11y}
      className={`crane-avatar ${className}`}
      data-shape={shapeId}
      data-color={colorId}
      data-fill={body}
      data-expression={hasCustomArtwork ? undefined : avatarExpression}
      data-accessory={hasCustomArtwork ? undefined : selectedAccessories[0]}
      data-accessories={!hasCustomArtwork && selectedAccessories.length ? selectedAccessories.join(" ") : undefined}
      data-accessory-lod={!hasCustomArtwork && selectedAccessories.length ? lod : undefined}
      data-crane-lod={!hasCustomArtwork && isCrane ? craneLod(size) : undefined}
      data-crane-rig={craneLayered ? "layers" : undefined}
      data-avatar-kind={photo ? "photo" : undefined}
      data-size-class={size <= 40 ? "sm" : undefined}
      data-static={isStatic ? "true" : "false"}
      data-motion={mode}
      data-thinking={thinking ? "true" : "false"}
      data-streaming={streaming ? "true" : undefined}
      data-status={status ?? undefined}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onPointerMove={onMove}
      onClick={onClick}
      style={{
        width: size,
        height: size,
        ["--avatar-size" as string]: `${size}px`,
        ["--avatar-ring" as string]: ring,
        ["--avatar-idle-delay" as string]: `-${fnv1a(seed) % 3200}ms`,
      }}
    >
      {photo ? (
        <span className="crane-avatar-act"><img className="crane-avatar-photo" src={photo} alt="" draggable={false} /></span>
      ) : seal ? (
        <span className="crane-avatar-seal" style={{ color: seal.color, fontSize: Math.max(9, Math.round(size * (seal.text.length > 1 ? 0.42 : 0.52))) }}>{seal.text}</span>
      ) : (<>
        {/* L-1 ground: static contact shadow, outside the moving wrapper. */}
        <svg className="crane-avatar-ground" viewBox="0 0 100 100" width={size} height={size} focusable="false" aria-hidden>
          <ellipse className="crane-avatar-contact" cx="50" cy="96.2" rx={30 * fit} ry="3.4" fill={`url(#${uid}-shadow)`} />
        </svg>
        {/* L0: the engine writes breath / squash / hop / tilt here (compositor transform; the SVGs below never re-rasterise). */}
        <PlushSizeCtx.Provider value={size}><GradIdCtx.Provider value={uid}>
        <span className="crane-avatar-act"><span ref={wrap} className="crane-avatar-wrap" style={{ width: size, height: size }}>
          {behind.length > 0 && <svg className="crane-avatar-rig crane-avatar-rig-back" viewBox="0 0 100 100" width={size} height={size} focusable="false" aria-hidden>
            <g transform={fitTransform}>
              {behind.map((item) => <BehindAccessory key={item} shape={shapeId} accessory={item} tiny={size <= 32} />)}
            </g>
          </svg>}
          <svg className="crane-avatar-svg" viewBox="0 0 100 100" width={size} height={size} focusable="false">
            <defs>
              <radialGradient id={`${uid}-tone`} gradientUnits="userSpaceOnUse" cx="36" cy="28" r="76" fx="32" fy="22">
                <stop offset="0" stopColor={toneOf(tone, inky ? (smallDark ? 0.3 : 0.48) : (tier === "a" || tier === "b") ? 0.3 : 0.42)} />
                <stop offset=".5" stopColor={tone} />
                <stop offset=".86" stopColor={toneOf(tone, -0.16)} />
                <stop offset="1" stopColor={toneOf(tone, -0.26)} />
              </radialGradient>
              {!bitmapOk && <><clipPath id={`${uid}-body`}>{shapeEls()}</clipPath>{/* clip + occlusion: the vector fallback only */}
                <radialGradient id={`${uid}-occl`} gradientUnits="userSpaceOnUse" cx="46" cy="40" r="58">
                  <stop offset=".42" stopColor="#000" stopOpacity="0" />
                  <stop offset=".78" stopColor="#000" stopOpacity={isDark ? ".14" : ".12"} />
                  <stop offset="1" stopColor="#000" stopOpacity={isDark ? ".36" : ".34"} />
                </radialGradient></>}
              <radialGradient id={`${uid}-shadow`}>
                <stop offset="0" stopColor="#000" stopOpacity={isDark ? ".5" : ".2"} />
                <stop offset="1" stopColor="#000" stopOpacity="0" />
              </radialGradient>
              {(shown.includes("feather") || (inky && shown.includes("crest"))) && <radialGradient id={`${uid}-wing-tone`} gradientUnits="userSpaceOnUse" cx="10" cy="-12" r="26">
                <stop offset="0" stopColor="#ffffff" /><stop offset=".6" stopColor="#f6f1e8" /><stop offset="1" stopColor="#ddd4c6" />
              </radialGradient>}
              {!inky && shown.includes("crest") && <linearGradient id={`${uid}-plume-tone`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="#8a8290" /><stop offset="1" stopColor="#4f4957" />
              </linearGradient>}
              {(shown.includes("cap") || shown.includes("bow")) /* accessory paints: only those drawn */ && <linearGradient id={`${uid}-deep-tone`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="#4a4560" /><stop offset="1" stopColor="#24222e" />
              </linearGradient>}
            </defs>
            <g className="crane-avatar-body" transform={fitTransform}>
              <g data-avatar-plush={tier} data-avatar-material={bitmapOk ? "plush" : "vector"}>
                {/* Vector silhouette: hidden while the plush bitmap is in use; the fallback if it fails to load. */}
                <g data-avatar-silhouette fill={`url(#${uid}-tone)`} data-base-fill={body} visibility={bitmapOk ? "hidden" : undefined}>{shapeEls()}</g>
                {isCrane && bitmapOk ? <CraneFigure variant={craneVariant} size={size} fit={fit} tint={craneTint} layered={craneLayered} glow={isDark && craneVariant === "black"} gid={uid} onError={() => setFailedHref(bodyHref)} /> : bitmapOk ? <image data-avatar-bitmap="body" href={bodyHref} x={50 - 50 / frame} y={50 - 50 / frame} width={100 / frame} height={100 / frame}
                  preserveAspectRatio="none" filter={`url(#${tintId})`} onError={() => setFailedHref(bodyHref)} />
                  : <>
                    <rect clipPath={`url(#${uid}-body)`} data-avatar-occlusion x="-5" y="-5" width="110" height="110" fill={`url(#${uid}-occl)`} />
                    {inkyOnDark && geo.parts.length === 1 && <g data-avatar-dark-rim fill="none" stroke="#ffffff" strokeOpacity={smallDark ? ".1" : ".16"} strokeWidth="1.2">{shapeEls()}</g>}
                  </>}
              </g>
            </g>
          </svg>
          <svg className="crane-avatar-rig crane-avatar-rig-front" viewBox="0 0 100 100" width={size} height={size} focusable="false" aria-hidden>
            <g transform={fitTransform} style={{ color: eyeColor }}>
              <g className="crane-avatar-eyes">
                <g className="crane-avatar-eyes-inner">
                  {isCrane ? <CranePivot part={craneLayered ? "head" : null}><CraneEye variant={craneVariant} lod={craneLod(size)} fit={fit} expression={avatarExpression} gid={uid} /></CranePivot> : <AvatarEyes eyes={geo.eyes} expression={avatarExpression} pupil={eyeColor === "#ffffff" && luminance(body) < 0.08 ? "#fbfaff" : AVATAR_PUPIL} />}
                </g>
              </g>
              {ACCESSORY_PAINT_ORDER.filter((item) => shown.includes(item)).map((item) => (
                <AvatarAccessory key={item} shape={shapeId} eyes={geo.eyes} accessory={item} withCap={shown.includes("cap")} lod={lod}
                  glassesWidth={strokeFloor(1.15, 0.75, size, fit)} haloWidth={strokeFloor(1.1, 1.2, size, fit)} ink={inky} rim={inky ? 0.6 : isDark ? 0.3 : 0} />
              ))}
            </g>
          </svg>
        </span></span>
        </GradIdCtx.Provider></PlushSizeCtx.Provider>
      </>)}
      {status && <span className="crane-avatar-status" data-state={status} style={{ width: dot, height: dot }}
        title={CRANE_STATUS_LABEL[status]} />}
    </span>
  );
}

/** Overlapping faces for a group chat (room). Bots use their own look; plain role ids get a seeded one. */
export function CraneAvatarStack({ members, resolve, size = 26, max = 3 }: {
  members: string[];
  resolve: (id: string) => (AvatarStyle & { name?: string; shape?: string | null; color?: string | null; avatar?: string | null }) | undefined;
  size?: number;
  max?: number;
}) {
  const shown = members.slice(0, max);
  const extra = members.length - shown.length;
  return (
    <span className="crane-avatar-stack" style={{ ["--stack-size" as string]: `${size}px` }} aria-hidden>
      {shown.map((id) => {
        const info = resolve(id);
        return <span key={id} className="crane-avatar-stack-face">
          <CraneBotAvatar seed={id} name={info?.name} shape={info?.shape} color={info?.color} avatar={info?.avatar}
            avatarExpression={info?.avatarExpression} avatarAccessory={info?.avatarAccessory} avatarAccessories={info?.avatarAccessories}
            size={size} follow={false} still />
        </span>;
      })}
      {extra > 0 && <span className="crane-avatar-stack-more">+{extra}</span>}
    </span>
  );
}
