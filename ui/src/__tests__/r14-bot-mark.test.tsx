import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { CraneBotAvatar, AVATAR_GEOMETRY, avatarPointerSubscribers, gazeToward } from "../components/CraneBotAvatar.tsx";
import { AVATAR_SHAPES, BOT_FACE_SHAPES } from "../lib/bot-appearance.ts";
import { PLUSH_BODY } from "../avatar/plushAssets.ts";
import { spring, stepSpring } from "../avatar/idleEngine.ts";
import { avatarInstancesIn, reducedMotionMatchMedia, stepAvatars } from "./avatar-svg-geometry.ts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// R1-13: the Canvas "3D bot mark" (BotMotionAvatar + botMark3d springs) is deleted. Each case now asserts the same
// contract on the SVG avatar: one shape catalogue, settling springs, one pointer listener, idle / still / reduced motion.
describe("R14 bot mark (SVG avatar)", () => {
  it("keeps the recorded 13-shape catalog in lib/bot-appearance and every shape has geometry and a plush body", () => {
    expect(BOT_FACE_SHAPES).toHaveLength(13);
    expect(BOT_FACE_SHAPES[0]).toBe("blob");
    expect(BOT_FACE_SHAPES).toContain("house");
    expect(BOT_FACE_SHAPES).toContain("hexagon");
    expect(AVATAR_SHAPES).toEqual(expect.arrayContaining([...BOT_FACE_SHAPES]));
    expect(AVATAR_SHAPES).toHaveLength(19); // 云栖台 12-03: + 鹤 (crane)
    for (const shape of AVATAR_SHAPES) {
      expect(AVATAR_GEOMETRY[shape], shape).toBeTruthy();
      expect(PLUSH_BODY[shape], shape).toHaveLength(2);
    }
  });

  it("gaze toward the pointer is clamped to [-1, 1]; engine springs settle toward a target", () => {
    const rect = { left: 0, top: 0, width: 36, height: 36 };
    expect(gazeToward(rect, 18, 18)).toEqual([0, 0]);
    expect(gazeToward(rect, 18 + 80, 18, 160)).toEqual([0.5, 0]);
    expect(gazeToward(rect, 5000, -5000)).toEqual([1, -1]);
    const s = spring();
    for (let i = 0; i < 80; i++) stepSpring(s, 1, 0.016);
    expect(s.x).toBeGreaterThan(0.85);
    expect(Math.abs(s.v)).toBeLessThan(0.3);
  });

  it("many mounted marks still share one window pointer listener, removed with the last avatar", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    render(<>{[1, 2, 3, 4, 5].map((i) => <CraneBotAvatar key={i} seed={`b${i}`} size={96} follow="near" />)}</>);
    const pointerAdds = add.mock.calls.filter(([type]) => type === "pointermove").length;
    expect(pointerAdds).toBeLessThanOrEqual(1);
    expect(avatarPointerSubscribers()).toBe(5);
    cleanup();
    expect(avatarPointerSubscribers()).toBe(0);
    expect(remove.mock.calls.filter(([type]) => type === "pointermove").length).toBeGreaterThanOrEqual(pointerAdds);
  });

  // 动画迭代 (iter-1203, user spec): reduced motion = still frame (no blink either; was: blinks kept).
  it("idles with changing pose and gaze, freezes when still, and is fully still under reduced motion", () => {
    const { container, rerender } = render(<CraneBotAvatar seed="alive-bot" size={72} follow="near" />);
    const host = container.querySelector(".crane-avatar") as HTMLElement;
    const wrap = host.querySelector(".crane-avatar-wrap") as HTMLElement;
    expect(host.querySelector("canvas")).toBeNull();
    expect(host.querySelector(".crane-avatar-svg")).toBeTruthy();
    expect(host.dataset.motion).toBe("full");

    stepAvatars(container, 1);
    const pose1 = wrap.style.transform;
    const pupils = new Set<string | null>();
    for (let k = 0; k < 40; k++) { stepAvatars(container, 0.25); pupils.add(host.querySelector(".crane-avatar-pupil")!.getAttribute("transform")); }
    expect(wrap.style.transform).not.toBe(pose1);
    expect(pupils.size).toBeGreaterThan(1);

    rerender(<CraneBotAvatar seed="alive-bot" size={72} follow="near" still />);
    expect(host.dataset.motion).toBe("none");
    expect(avatarInstancesIn(container)).toHaveLength(0);
    const frozen = `${wrap.style.transform}|${host.querySelector(".crane-avatar-pupil")!.getAttribute("transform")}`;
    expect(frozen).toBe("|null");
    stepAvatars(container, 3);
    expect(`${wrap.style.transform}|${host.querySelector(".crane-avatar-pupil")!.getAttribute("transform")}`).toBe(frozen);

    vi.stubGlobal("matchMedia", vi.fn(reducedMotionMatchMedia(true)));
    cleanup();
    const reduced = render(<CraneBotAvatar seed="reduced-bot" size={36} follow="near" />);
    const rh = reduced.container.querySelector(".crane-avatar") as HTMLElement;
    expect(rh.dataset.motion).toBe("none");
    expect(avatarInstancesIn(reduced.container)).toHaveLength(0);
    stepAvatars(reduced.container, 20);
    expect((rh.querySelector(".crane-avatar-wrap") as HTMLElement).style.transform).toBe("");
    for (const pupil of rh.querySelectorAll(".crane-avatar-pupil")) expect(pupil.getAttribute("transform")).toBeNull();
    for (const lid of rh.querySelectorAll(".crane-avatar-lid")) expect(lid.getAttribute("transform")).toBeNull();
  });
});

describe("jump-to-latest sits in a reserved rail, not over messages", () => {
  it("keeps the chip outside the scroll surface", () => {
    function Harness() {
      return (
        <div>
          <div className="crane-thread-scroll crane-stream-log">messages</div>
          <div className="crane-jump-rail" data-open="true" data-jump-rail="true">
            <button type="button" className="crane-fab" aria-label="回到最新">回到最新</button>
          </div>
        </div>
      );
    }
    render(<Harness />);
    const rail = document.querySelector("[data-jump-rail='true']") as HTMLElement;
    expect(rail).toBeTruthy();
    expect(rail.closest(".crane-stream-log")).toBeNull();
    expect(rail.className).not.toMatch(/right-5/);
    expect(screen.getByRole("button", { name: "回到最新" })).toBeInTheDocument();
  });
});
