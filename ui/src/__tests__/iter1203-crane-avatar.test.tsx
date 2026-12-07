/**
 * iter-1203 — the 「鹤」 Bot shape and the colour palette.
 *
 * v1 (12-03 morning): a round SVG crane after the app icon. v2 (12-03, the user found v1 ugly and picked concept B
 * 「全身」): the shape is the user's felt crane figure — one leg, wings spread — in white and black
 * (avatar/craneFigure.tsx, rasters from scripts/assets/gen-crane-figure.py). 黑 uses the black crane, 白 the white one,
 * every other colour the white one lightly tinted. Eyes are painted in the art, so blinks and expressions are an
 * eyelid over the painted eye; ≤ 24 px shows the head close-up; the black crane gets a soft light glow in the dark theme.
 * It keeps breath / thinking wobble / status dot from the shared engine and a still frame under reduced motion.
 */
import React from "react";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { AVATAR_GEOMETRY, CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import {
  AVATAR_EXPRESSIONS, AVATAR_SHAPES, AVATAR_SHAPE_LABELS, BOT_COLORS, getBotColorHex, newBotAppearance, parseBotAvatarSpec, resolveBotColor, resolveBotShape,
  type AvatarExpression,
} from "../lib/bot-appearance.ts";
import { CRANE_FIGURE_BOX, craneEye, craneFigureHref, craneHeadBox, craneLod, craneVariantFor, TINT_MIX } from "../avatar/craneFigure.tsx";
import { CRANE_FIGURE, PLUSH_BODY } from "../avatar/plushAssets.ts";
import { useAppStore } from "../store/app-store.ts";
import { craneEyelid, ellipseSamples, insideShape, stepAvatars } from "./avatar-svg-geometry.ts";

afterEach(() => { cleanup(); act(() => useAppStore.setState({ resolvedTheme: "light" })); });

const ASSETS = resolve(__dirname, "../avatar/assets/plush");
const crane = (props: Partial<React.ComponentProps<typeof CraneBotAvatar>> = {}) =>
  render(<CraneBotAvatar seed="crane-test" shape="crane" color="white" size={72} still {...props} />);
const FIT = 0.86;

/** Width × height of a lossy/lossless WebP with alpha (RIFF … VP8X: 24-bit width − 1, height − 1). */
function webpSize(file: string): [number, number] {
  const b = readFileSync(resolve(ASSETS, file));
  expect(b.toString("ascii", 0, 4)).toBe("RIFF");
  expect(b.toString("ascii", 8, 12)).toBe("WEBP");
  expect(b.toString("ascii", 12, 16)).toBe("VP8X");
  expect(b[20] & 0x10, `${file} has alpha`).toBe(0x10);
  return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
}

describe("iter-1203 crane shape: catalogue and defaults", () => {
  it("is the first shape in the picker, labelled 鹤, and the shape (white) a new Bot starts with", () => {
    expect(AVATAR_SHAPES[0]).toBe("crane");
    expect(AVATAR_SHAPE_LABELS.crane).toBe("鹤");
    for (const seed of ["a", "b", "new-bot-123", ""]) expect(newBotAppearance(seed)).toEqual({ shape: "crane", color: "white" });
    expect(parseBotAvatarSpec("crane:crane:black")).toEqual({ shape: "crane", color: "black" });
    expect(resolveBotShape("x", "crane")).toBe("crane");
  });

  it("keeps the old crane-part ids readable (they still resolve to 潮芽, data compat)", () => {
    for (const legacy of ["crane-head", "crane-neck", "folded-wing"]) expect(resolveBotShape("x", legacy)).toBe("tide-pod");
  });
});

describe("iter-1203 v2 crane rasters (the user's felt crane, concept B 「全身」)", () => {
  it("ships the white and the black figure at 512 / 256 / 128 and a head close-up at 128 / 64, all with alpha", () => {
    for (const color of ["white", "black"] as const) {
      for (const side of [512, 256, 128]) {
        const [w, h] = webpSize(`crane-figure-${color}-${side}.webp`);
        expect(h, `${color} ${side}`).toBe(side); // longest side
        expect(w / h, `${color} ${side} keeps the 585 × 798 subject box`).toBeCloseTo(585 / 798, 2);
      }
      for (const side of [128, 64]) expect(webpSize(`crane-head-${color}-${side}.webp`)).toEqual([side, side]);
      expect(CRANE_FIGURE[color].figure).toHaveLength(3);
      expect(CRANE_FIGURE[color].head).toHaveLength(2);
    }
    expect(PLUSH_BODY.crane).toEqual([CRANE_FIGURE.white.figure[1], CRANE_FIGURE.white.figure[2]]);
  });

  it("the round v1 crane parts are gone (craneParts.tsx, body-crane / crane-wing / crane-tail rasters, their generator)", () => {
    expect(existsSync(resolve(__dirname, "../avatar/craneParts.tsx"))).toBe(false);
    for (const f of ["body-crane-128.webp", "body-crane-256.webp", "crane-wing-left-256.webp", "crane-wing-right-256.webp", "crane-tail-256.webp"]) {
      expect(existsSync(resolve(ASSETS, f)), f).toBe(false);
    }
    expect(existsSync(resolve(__dirname, "../../../scripts/assets/gen-crane-plush.py"))).toBe(false);
    expect(existsSync(resolve(__dirname, "../../../scripts/assets/gen-crane-figure.py"))).toBe(true);
  });

  it("picks the raster by colour and size: 黑 → black, any other colour → white; ≤ 24 px → head close-up", () => {
    expect(craneVariantFor("black")).toBe("black");
    for (const id of ["white", "blue", "red", "gray"]) expect(craneVariantFor(id)).toBe("white");
    expect(craneFigureHref("white", 112)).toBe(CRANE_FIGURE.white.figure[0]);
    expect(craneFigureHref("white", 72)).toBe(CRANE_FIGURE.white.figure[1]);
    expect(craneFigureHref("black", 36)).toBe(CRANE_FIGURE.black.figure[2]);
    expect(craneFigureHref("black", 24)).toBe(CRANE_FIGURE.black.head[0]);
    expect(craneFigureHref("white", 16)).toBe(CRANE_FIGURE.white.head[1]);
    for (const size of [14, 16, 20, 24]) expect(craneLod(size)).toBe("micro");
    for (const size of [25, 30, 56, 112]) expect(craneLod(size)).toBe("full");
  });
});

describe("iter-1203 palette: black first, white added, stored ids unchanged", () => {
  it("black is the first swatch and white the second; every pre-1203 id still resolves to itself", () => {
    expect(BOT_COLORS[0].id).toBe("black");
    expect(BOT_COLORS[1].id).toBe("white");
    for (const id of ["black", "brown", "red", "orange", "yellow", "green", "cyan", "blue", "violet", "magenta", "gray"]) {
      expect(resolveBotColor("seed", id)).toBe(id);
    }
    expect(resolveBotColor("seed", "purple")).toBe("violet");
    expect(resolveBotColor("seed", "#000")).toBe("black");
  });

  it("an unknown colour id still falls back to 琥珀 (yellow), as before white was inserted", () => {
    expect(getBotColorHex("no-such-colour", false)).toBe(getBotColorHex("yellow", false));
  });
});

describe("iter-1203 v2 crane avatar rendering", () => {
  it("full size: the figure raster in the body group, one eyelid on the painted eye, no round-crane parts", () => {
    const { container } = crane();
    const root = container.querySelector(".crane-avatar")!;
    expect(root.getAttribute("data-shape")).toBe("crane");
    expect(root.getAttribute("data-crane-lod")).toBe("full");
    const img = container.querySelector(".crane-avatar-body [data-crane-figure='white'] [data-avatar-bitmap='body']")!;
    expect(img.getAttribute("href")).toBe(CRANE_FIGURE.white.figure[1]);
    expect([img.getAttribute("x"), img.getAttribute("y"), img.getAttribute("width"), img.getAttribute("height")].map(Number))
      .toEqual([CRANE_FIGURE_BOX.x, CRANE_FIGURE_BOX.y, CRANE_FIGURE_BOX.w, CRANE_FIGURE_BOX.h]);
    expect(img.getAttribute("filter")).toBeNull(); // 白: the art as it is
    expect(container.querySelector("[data-crane-part]")).toBeNull();
    expect(container.querySelector(".crane-avatar-rig-back")).toBeNull();
    const lid = craneEyelid(container)!;
    expect(lid.eyes).toBe(1);
    const painted = craneEye("white", "full", FIT);
    expect([lid.cx, lid.cy]).toEqual([painted.cx, painted.cy]);
    expect(container.querySelectorAll(".crane-avatar-rig-front [data-avatar-eye] .crane-avatar-lid")).toHaveLength(1);
  });

  it("the figure (wings included) stays inside the 100-box after the fit, and the eye anchor is the painted eye", () => {
    const { container } = crane();
    const fit = container.querySelector(".crane-avatar-body")!.getAttribute("transform")!;
    expect(Number(/scale\(([\d.]+)\)/.exec(fit)![1])).toBe(FIT);
    const { x, y, w, h } = CRANE_FIGURE_BOX;
    for (const [px, py] of [[x, y], [x + w, y + h]]) {
      const fx = 50 + (px - 50) * FIT, fy = 50 + (py - 50) * FIT;
      expect(fx).toBeGreaterThanOrEqual(2); expect(fx).toBeLessThanOrEqual(98);
      expect(fy).toBeGreaterThanOrEqual(2); expect(fy).toBeLessThanOrEqual(98);
    }
    const eyes = AVATAR_GEOMETRY.crane.eyes;
    expect([eyes.cx, eyes.cy]).toEqual([craneEye("white", "full", 1).cx, craneEye("white", "full", 1).cy]);
    expect(insideShape("crane", eyes.cx, eyes.cy)).toBe(true);
    // the eye is on the head, near the top of the figure (the head is the top ~ 15% of its height)
    expect(eyes.cy).toBeLessThan(y + h * 0.15);
  });

  it("黑 uses the black crane; other colours tint the white one lightly; 白 is untinted", () => {
    const black = crane({ color: "black" });
    expect(black.container.querySelector("[data-crane-figure]")!.getAttribute("data-crane-figure")).toBe("black");
    expect(black.container.querySelector("[data-avatar-bitmap='body']")!.getAttribute("href")).toBe(CRANE_FIGURE.black.figure[1]);
    expect(black.container.querySelector("[data-crane-tint]")).toBeNull();
    black.unmount();
    const blue = crane({ color: "blue" });
    const fig = blue.container.querySelector("[data-crane-figure]")!;
    expect(fig.getAttribute("data-crane-figure")).toBe("white");
    expect(fig.getAttribute("data-crane-tint")).toBe(blue.container.querySelector(".crane-avatar")!.getAttribute("data-fill"));
    const mix = fig.querySelector("feComposite[operator='arithmetic']")!;
    expect(Number(mix.getAttribute("k2"))).toBe(TINT_MIX);
    expect(TINT_MIX).toBeLessThanOrEqual(0.35); // a light tint: the white felt takes the colour, the crown and wing tips stay
    expect(fig.querySelector("[data-avatar-bitmap='body']")!.getAttribute("filter")).toMatch(/crane-tint/);
  });

  it("≤ 24 px: the head close-up fills the box (丹顶 + beak readable at 16 px), with its eyelid on the head's eye", () => {
    for (const size of [14, 16, 20, 24]) {
      for (const color of ["white", "black"] as const) {
        const { container, unmount } = crane({ size, color });
        expect(container.querySelector(".crane-avatar")!.getAttribute("data-crane-lod"), String(size)).toBe("micro");
        const img = container.querySelector("[data-avatar-bitmap='body']")!;
        expect(img.getAttribute("href")).toBe(CRANE_FIGURE[color].head[size <= 16 ? 1 : 0]);
        const box = craneHeadBox(FIT);
        expect(Number(img.getAttribute("width"))).toBeCloseTo(box.w, 9);
        // after the fit the close-up covers exactly the 100-box
        expect(50 + (box.x - 50) * FIT).toBeCloseTo(0, 9);
        expect(50 + (box.x + box.w - 50) * FIT).toBeCloseTo(100, 9);
        const lid = craneEyelid(container)!;
        const painted = craneEye(color, "micro", FIT);
        expect([lid.cx, lid.cy]).toEqual([painted.cx, painted.cy]);
        // the close-up draws the head (and its eye, crown, beak) over 4× larger than the full figure would at that size
        expect(painted.rx / craneEye(color, "full", FIT).rx, `${color} ${size}`).toBeGreaterThan(4);
        unmount();
      }
    }
  });

  it("draws no accessory overlay on the felt figure, but keeps the stored selection", () => {
    const { container } = crane({ avatarAccessories: ["crown", "crane-wings", "tail", "glasses", "bow"] });
    expect(container.querySelector("[data-avatar-accessory]")).toBeNull();
    expect(container.querySelector(".crane-avatar")!.getAttribute("data-accessories")).toBe("crown crane-wings tail glasses bow");
  });
});

describe("iter-1203 v2 crane eyelids: blink and expressions", () => {
  it("each expression is a lid shape over the painted eye; the happy reaction lid waits hidden", () => {
    const expected: Record<AvatarExpression, string | null> = { calm: null, curious: "curious", cheery: "cheery", sleepy: "sleepy", surprised: null, wink: "wink" };
    for (const expression of Object.keys(AVATAR_EXPRESSIONS) as AvatarExpression[]) {
      const { container, unmount } = crane({ avatarExpression: expression });
      const lid = craneEyelid(container)!;
      expect(lid.shape, expression).toBe(expected[expression]);
      const eyelid = container.querySelector("[data-crane-eyelid]")!;
      // wink: the lid is shut (no opening mask); otherwise the blink mask hides it while the eye is open
      expect(eyelid.getAttribute("mask") === null, expression).toBe(expression === "wink");
      expect(container.querySelectorAll(".crane-avatar-happy").length, expression).toBe(expression === "cheery" || expression === "wink" ? 0 : 1);
      unmount();
    }
  });

  it("the blink squashes the lid's opening (the engine's lid group lives in the mask); the painted eye never moves", () => {
    const { container } = render(<CraneBotAvatar seed="crane-blink" shape="crane" color="white" size={72} />);
    const opening = container.querySelector("[data-avatar-eye] mask .crane-avatar-lid")!;
    expect(opening).not.toBeNull();
    const eye = container.querySelector("[data-avatar-eye]")!;
    expect(Number(eye.getAttribute("data-cy"))).toBe(craneEye("white", "full", FIT).cy);
    let minScale = 1;
    for (let k = 0; k < 120; k++) {
      act(() => stepAvatars(container, 0.1));
      const m = /scale\(1 ([\d.]+)\)/.exec(opening.getAttribute("transform") ?? "");
      if (m) minScale = Math.min(minScale, Number(m[1]));
    }
    expect(minScale).toBeLessThan(0.2); // a blink happened within 12 s and closed the lid nearly shut
    expect(container.querySelector("[data-avatar-eye] .crane-avatar-pupil")!.childElementCount).toBe(0);
  });

  it("the black crane's lid covers only the eye, so its white eye ring stays visible", () => {
    const { container } = crane({ color: "black" });
    const lid = craneEyelid(container)!;
    const eye = craneEye("black", "full", FIT);
    // the ring is ~ 20 px around the 13.5 px eye in the art; the lid reaches 1.5 px past the eye
    expect(lid.rx).toBeLessThan(eye.rx + 2 * CRANE_FIGURE_BOX.perPx);
    expect(lid.rx).toBeLessThan(18 * CRANE_FIGURE_BOX.perPx);
    for (const [x, y] of ellipseSamples(lid.cx, lid.cy, lid.rx, lid.ry, 0, 16)) expect(insideShape("crane", x, y)).toBe(true);
  });
});

describe("iter-1203 v2 crane motion and theme", () => {
  it("breathes and wobbles like every shape (wrapper transform), shows the status dot; reduced motion = still frame", () => {
    const { container } = render(<CraneBotAvatar seed="crane-live" shape="crane" color="white" size={72} thinking status="online" />);
    const root = container.querySelector(".crane-avatar")!;
    expect(root.getAttribute("data-motion")).toBe("full");
    expect(root.getAttribute("data-thinking")).toBe("true");
    expect(container.querySelector('.crane-avatar-status[data-state="online"]')).not.toBeNull();
    act(() => stepAvatars(container, 6));
    const wrap = container.querySelector<HTMLElement>(".crane-avatar-wrap")!;
    expect(wrap.style.transform).toMatch(/scale\(/);
    expect(wrap.style.transform).toMatch(/rotate\(/);
    cleanup();
    const still = crane({ still: true });
    const s = still.container.querySelector(".crane-avatar")!;
    expect(s.getAttribute("data-static")).toBe("true");
    expect(s.getAttribute("data-motion")).toBe("none");
    expect((still.container.querySelector(".crane-avatar-wrap") as HTMLElement).style.transform).toBe("");
    expect(still.container.querySelector("[data-avatar-eye] mask .crane-avatar-lid")!.getAttribute("transform")).toBeNull();
  });

  it("dark theme: only the black crane gets the soft light outer glow", () => {
    for (const theme of ["light", "dark"] as const) {
      act(() => useAppStore.setState({ resolvedTheme: theme }));
      for (const color of ["black", "white", "blue"]) {
        const { container, unmount } = crane({ color });
        const glow = container.querySelector("[data-crane-glow='true']");
        expect(Boolean(glow), `${theme} ${color}`).toBe(theme === "dark" && color === "black");
        if (glow) {
          expect(glow.querySelector("feGaussianBlur")).not.toBeNull();
          expect(glow.querySelector("feFlood")!.getAttribute("flood-color")).toBe("white");
          expect(glow.querySelector("[data-avatar-bitmap='body']")!.getAttribute("filter")).toMatch(/crane-glow/);
        }
        unmount();
      }
    }
  });
});
