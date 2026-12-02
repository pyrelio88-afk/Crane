import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { CraneBotAvatar, avatarPointerSubscribers } from "../components/CraneBotAvatar.tsx";
import { AvatarInstance, type AvatarRig } from "../avatar/idleEngine.ts";
import { wrapRotation } from "./avatar-svg-geometry.ts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

// R1-13: these used to assert the Canvas BotMotionAvatar (avatarLean / avatarTiltRange / sharedPointerSubscriberCount).
// The SVG avatar leans through the idle engine (hover lean, clamped) and shares one pointer listener the same way.
function leanAfterHover(lean: number, size: number): number {
  const wrap = { style: { transform: "" } } as unknown as HTMLElement;
  const rig: AvatarRig = { wrap, eyes: [], wings: [], crest: null, crown: null, tail: null };
  const inst = new AvatarInstance("lean", rig, { size, mode: "full", thinking: false, streaming: false, hovered: true, gaze: null, lean });
  for (let i = 0; i < 120; i++) inst.step(1 / 60);
  return wrapRotation(wrap.style.transform);
}

describe("R14 avatar: dimensional tilt, one pointer listener", () => {
  it("list-sized avatars lean toward the pointer on hover; the lean is clamped", () => {
    expect(leanAfterHover(0.5, 30)).toBeCloseTo(2, 1);
    expect(leanAfterHover(-0.5, 30)).toBeCloseTo(-2, 1);
    expect(leanAfterHover(1, 30)).toBeCloseTo(4, 1);
    expect(leanAfterHover(40, 30)).toBe(leanAfterHover(1, 30));
    expect(leanAfterHover(50, 96)).toBe(leanAfterHover(1, 96));
    // The SVG engine's lean does not depend on size (idleEngine: clamp(lean)·4°), unlike the Canvas mark's
    // size-scaled tilt range; that Canvas contract is listed as replaced in PROGRESS R1d. Pin the size independence.
    expect(leanAfterHover(0.5, 96)).toBe(leanAfterHover(0.5, 30));
  });

  it("many mounted avatars share a single window pointermove listener", () => {
    const add = vi.spyOn(window, "addEventListener");
    render(<>{[1, 2, 3, 4, 5].map((i) => <CraneBotAvatar key={i} seed={`b${i}`} size={96} follow="global" />)}</>);
    const pointerAdds = add.mock.calls.filter(([type]) => type === "pointermove").length;
    expect(pointerAdds).toBeLessThanOrEqual(1);
    expect(avatarPointerSubscribers()).toBe(5);
    cleanup();
    expect(avatarPointerSubscribers()).toBe(0);
  });
});
