/**
 * 0.10.1 avatar track: size-adaptive accessories, ink-body contrast, cap/bow collision, wing labels.
 * Every case renders the real CraneBotAvatar and reads the SVG it produces.
 */
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import {
  AVATAR_MICRO_MAX, AVATAR_SMALL_MAX, MICRO_HEAD_MARKS, TAIL_MIN_SIZE, accessoryLod, crownScale, lensHeight, strokeFloor, visibleAccessories,
  type AccessoryLod,
} from "../avatar/accessoryLod.ts";
import { WING_ANCHORS } from "../avatar/plushAccessories.tsx";
import { AVATAR_ACCESSORIES, AVATAR_SHAPES, type AvatarAccessory } from "../lib/bot-appearance.ts";
import { useAppStore } from "../store/app-store.ts";

afterEach(() => { cleanup(); act(() => useAppStore.getState().setTheme("light", { persist: false })); });

const ALL: AvatarAccessory[] = ["crown", "crest", "crane-wings", "tail", "feather", "cap", "glasses", "bow"];
const drawn = (root: Element) => [...root.querySelectorAll("[data-avatar-accessory]")].map((n) => n.getAttribute("data-avatar-accessory"));
const fitOf = (root: Element) => Number(/scale\(([\d.]+)\)/.exec(root.querySelector(".crane-avatar-body")!.getAttribute("transform")!)![1]);
const translateOf = (el: Element) => /translate\(([-\d.]+) ([-\d.]+)\)/.exec(el.getAttribute("transform")!)!.slice(1).map(Number);

describe("size-adaptive accessory level of detail", () => {
  it("levels: micro ≤ 24 px (sidebar rows, mentions), small ≤ 40 px, full above", () => {
    const levels: Array<[number, AccessoryLod]> = [[14, "micro"], [20, "micro"], [AVATAR_MICRO_MAX, "micro"], [AVATAR_MICRO_MAX + 1, "small"], [30, "small"], [AVATAR_SMALL_MAX, "small"], [AVATAR_SMALL_MAX + 1, "full"], [126, "full"]];
    for (const [size, lod] of levels) expect(accessoryLod(size), String(size)).toBe(lod);
  });

  it("micro keeps one head mark (丹顶 first, then the cap) and drops wings, tail, glasses, bow, crest and feather", () => {
    expect(MICRO_HEAD_MARKS).toEqual(["crown", "cap"]);
    expect(visibleAccessories(ALL, 20)).toEqual(["crown"]);
    expect(visibleAccessories(["glasses", "cap", "crane-wing"], 20)).toEqual(["cap"]);
    expect(visibleAccessories(["glasses", "crane-wings", "bow"], 18)).toEqual([]);
    expect(visibleAccessories(ALL, 30)).toEqual(ALL.filter((a) => a !== "tail"));
    expect(visibleAccessories(ALL, TAIL_MIN_SIZE)).toEqual(ALL);
    expect(visibleAccessories(ALL, 126)).toEqual(ALL);
  });

  it("a 20 px sidebar face with every accessory draws only the 丹顶, enlarged; the selection is still reported", () => {
    const { container } = render(<CraneBotAvatar seed="lod" shape="blob" color="red" size={20} avatarAccessories={ALL} still />);
    const root = container.querySelector(".crane-avatar")!;
    expect(drawn(root)).toEqual(["crown"]);
    expect(root.querySelectorAll("[data-avatar-wing], [data-avatar-tail]")).toHaveLength(0);
    expect(root.getAttribute("data-accessories")).toBe(ALL.join(" "));
    expect(root.getAttribute("data-accessory-lod")).toBe("micro");
    const crown = root.querySelector("image[data-avatar-bitmap=crown]")!;
    expect(Number(crown.getAttribute("width"))).toBeCloseTo(17 * crownScale("micro"), 5);
    expect(crownScale("micro")).toBeGreaterThan(crownScale("small"));
    expect(crownScale("small")).toBeGreaterThan(crownScale("full"));
  });

  it("when nothing is drawn at micro size the body keeps its full size (no shrink for hidden wings)", () => {
    const tiny = render(<CraneBotAvatar seed="lod" shape="blob" size={20} avatarAccessories={["crane-wings", "glasses"]} still />);
    const plain = render(<CraneBotAvatar seed="lod" shape="blob" size={20} still />);
    const big = render(<CraneBotAvatar seed="lod" shape="blob" size={126} avatarAccessories={["crane-wings"]} still />);
    expect(drawn(tiny.container)).toEqual([]);
    expect(fitOf(tiny.container)).toBe(fitOf(plain.container));
    expect(fitOf(big.container)).toBeLessThan(fitOf(plain.container));
    expect(big.container.querySelectorAll("[data-avatar-wing]")).toHaveLength(2);
  });

  it("small sizes keep the picker's accessories (wings, glasses) but floor the glasses rim at ≥ 0.75 CSS px and clear the eyes", () => {
    const { container } = render(<CraneBotAvatar seed="lod" shape="blob" size={28} avatarAccessories={["glasses", "crane-wing"]} still />);
    expect(drawn(container)).toEqual(["crane-wing", "glasses"]);
    const glasses = container.querySelector('[data-avatar-accessory="glasses"]')!;
    const width = Number(glasses.getAttribute("stroke-width"));
    expect((width * 28 * fitOf(container)) / 100).toBeGreaterThanOrEqual(0.75 - 1e-9);
    expect(Number(glasses.querySelector("rect")!.getAttribute("height"))).toBe(lensHeight("small"));
    expect(lensHeight("small")).toBeGreaterThan(lensHeight("full"));
    const big = render(<CraneBotAvatar seed="lod" shape="blob" size={126} avatarAccessories={["glasses"]} still />);
    expect(Number(big.container.querySelector('[data-avatar-accessory="glasses"]')!.getAttribute("stroke-width"))).toBe(1.15);
    expect(strokeFloor(1.15, 0.75, 126, 0.93)).toBe(1.15);
  });
});

describe("contrast and placement", () => {
  it("near-black body: the crest turns cream and the cap / bow get a light outline", () => {
    const { container } = render(<CraneBotAvatar seed="ink" shape="tide-pod" color="black" size={126} avatarAccessories={["crest", "cap", "bow"]} still />);
    expect(container.querySelector('[data-avatar-accessory="crest"] path')!.getAttribute("fill")).toMatch(/-wing-tone\)$/);
    for (const item of ["cap", "bow"]) {
      const shape = container.querySelector(`[data-avatar-accessory="${item}"] path`)!;
      expect(shape.getAttribute("stroke"), item).toBe("white");
      expect(Number(shape.getAttribute("stroke-opacity")), item).toBeGreaterThan(0.4);
    }
    const plain = render(<CraneBotAvatar seed="ink" shape="tide-pod" color="red" size={126} avatarAccessories={["crest", "cap"]} still />);
    expect(plain.container.querySelector('[data-avatar-accessory="crest"] path')!.getAttribute("fill")).toMatch(/-plume-tone\)$/);
    expect(plain.container.querySelector('[data-avatar-accessory="cap"] path')!.getAttribute("stroke")).toBeNull();
  });

  it("dark theme: the cap gets a faint light rim where it meets the dark page (black still renders white)", () => {
    act(() => useAppStore.getState().setTheme("dark", { persist: false }));
    const { container } = render(<CraneBotAvatar seed="dk" shape="blob" color="black" size={56} avatarAccessories={["cap"]} still />);
    expect(container.querySelector(".crane-avatar")!.getAttribute("data-fill")).toBe("#FFFFFF");
    const cap = container.querySelector('[data-avatar-accessory="cap"] path')!;
    expect(cap.getAttribute("stroke")).toBe("white");
    expect(Number(cap.getAttribute("stroke-opacity"))).toBeGreaterThan(0);
  });

  it("the bow stays top-left but drops below the cap brim instead of sitting on it", () => {
    const alone = render(<CraneBotAvatar seed="b" shape="blob" size={126} avatarAccessories={["bow"]} still />);
    const withCap = render(<CraneBotAvatar seed="b" shape="blob" size={126} avatarAccessories={["cap", "bow"]} still />);
    const [ax, ay] = translateOf(alone.container.querySelector('[data-avatar-accessory="bow"]')!);
    const [bx, by] = translateOf(withCap.container.querySelector('[data-avatar-accessory="bow"]')!);
    expect(by).toBeGreaterThan(ay);
    expect(bx).toBeLessThanOrEqual(ax);
    expect(bx).toBeLessThan(50);
  });

  it("wing labels are symmetric and every shape roots the left wing left of the right one", () => {
    expect([AVATAR_ACCESSORIES["crane-wing-left"], AVATAR_ACCESSORIES["crane-wing"], AVATAR_ACCESSORIES["crane-wings"]]).toEqual(["左单翼", "右单翼", "双翼"]);
    for (const shape of AVATAR_SHAPES) {
      const [l, r] = WING_ANCHORS[shape];
      expect(l, shape).toBeLessThan(50);
      expect(r, shape).toBeGreaterThan(50);
    }
  });
});
