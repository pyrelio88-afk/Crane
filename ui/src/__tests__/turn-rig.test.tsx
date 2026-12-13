import React, { StrictMode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Gesture, Phase } from "../avatar/turnPose.ts";
import { setAppReduceMotion } from "../avatar/motionPrefs.ts";
import { avatarPointerSubscribers, CraneBotAvatar } from "../components/CraneBotAvatar.tsx";

// jsdom supplies neither a viewport nor WAAPI. Record each real joint's call, cancellation
// and inline hold here; browser interpolation and visible keyboard focus require Web replay.
const calls: { node: Element; frames: Keyframe[]; timing: KeyframeAnimationOptions; cancel: ReturnType<typeof vi.fn> }[] = [];
const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
const current = () => calls.filter(call => !call.cancel.mock.calls.length);
const flush = async () => { await act(async () => { await Promise.resolve(); }); };
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const face = (gesture: Gesture, size = 28, still = false, shape = "crane") =>
  <StrictMode><CraneBotAvatar seed="felt" color="white" shape={shape} size={size} gesture={gesture} still={still} /></StrictMode>;
const accepted = (): Gesture => ({ phase: "waiting", cue: "takeoff", rev: 1 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(3, 4, 28, 28));
  Object.defineProperty(Element.prototype, "animate", { configurable: true,
    value(this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
      const call = { node: this, frames, timing, cancel: vi.fn() };
      calls.push(call);
      return call;
    },
  });
});
afterEach(() => {
  cleanup();
  setAppReduceMotion(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (original) Object.defineProperty(Element.prototype, "animate", original);
  else Reflect.deleteProperty(Element.prototype, "animate");
  calls.length = 0;
});

describe("foreground Crane", () => {
  it("skips fast turns, prepares once, and keeps eyelid and painted eye in lockstep", async () => {
    const before = avatarPointerSubscribers();
    const { container, rerender, unmount } = render(face(accepted()));
    await flush();
    const host = container.querySelector<HTMLElement>(".crane-avatar")!;
    expect(host.dataset.motion).toBe("once");
    expect(host.querySelectorAll("[data-crane-layer]")).toHaveLength(5);
    expect(avatarPointerSubscribers()).toBe(before);
    advance(144);
    expect(calls).toHaveLength(0);
    rerender(face({ phase: "replying", cue: "write", rev: 2 }));
    await flush();
    advance(1000);
    expect(calls).toHaveLength(2);
    expect(calls.map(call => call.node.getAttribute("data-crane-pivot"))).toEqual(["head", "head"]);
    expect(calls[0].frames).toEqual(calls[1].frames);
    expect(calls[0].timing.duration).toBe(240);
    rerender(face({ phase: "end", cue: "settle", rev: 3 }));
    await flush();
    expect(current()).toHaveLength(2);
    for (const { timing, frames } of current()) {
      expect(timing.duration).toBe(225);
      expect(frames).toHaveLength(2);
      expect(frames[0].transform).not.toBe("none");
      expect(frames[1].transform).toBe("none");
    }

    const wait = accepted();
    rerender(face(wait));
    await flush();
    advance(145);
    expect(current()).toHaveLength(5);
    expect(current().some(call => call.node.matches(".crane-layer-leg"))).toBe(false);
    for (const { frames, timing } of current()) {
      expect(timing).toMatchObject({ duration: 570, iterations: 1 });
      expect(frames.at(-1)?.transform).toBe("none");
    }
    const count = calls.length;
    rerender(face({ ...wait }));
    await flush();
    advance(60_000);
    expect(calls).toHaveLength(count);
    unmount();
    expect(current()).toHaveLength(0);
    render(face(wait));
    await flush();
    advance(1000);
    expect(calls).toHaveLength(count);
  });

  it("a new attempt can reuse the same row and revision after a quiet boundary", async () => {
    const { rerender } = render(face(accepted()));
    await flush();
    advance(150);
    expect(current()).toHaveLength(5);
    rerender(face({ phase: "failed", cue: "none", rev: 2 }));
    expect(current()).toHaveLength(0);
    rerender(face({ phase: "sending", cue: "none", rev: 0 }));
    rerender(face(accepted()));
    await flush();
    advance(150);
    expect(current()).toHaveLength(5);
    expect(calls).toHaveLength(10);
  });

  it("parks immediately on approval and never lifts a wing on ambiguous or terminal phases", async () => {
    const { container, rerender } = render(face(accepted()));
    await flush();
    advance(350);
    expect(current().length).toBeGreaterThan(0);
    const phases: Phase[] = ["decision", "resuming", "denied", "stopping", "stopped", "failed", "uncertain", "limit", "sending", "end"];
    for (const [index, phase] of phases.entries()) {
      rerender(face({ phase, cue: "takeoff", rev: index + 2 })); // Even an inconsistent cue must stay quiet.
      await flush();
      expect(current()).toHaveLength(0);
      expect(container.querySelector(".crane-avatar")).toHaveAttribute("data-beat", "none");
      expect(container.querySelector('[style*="transform:"]')).toBeNull();
    }
    rerender(face({ phase: "end", cue: "settle", rev: 20 }));
    await flush();
    advance(1000);
    expect(calls).toHaveLength(5); // no artificial settle from rest
  });

  it("does not repay hidden, cancelled or reduced beats", async () => {
    const { rerender, container } = render(face(accepted()));
    await flush();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    advance(1000);
    expect(calls).toHaveLength(0);
    rerender(face({ phase: "tool", cue: "focus", rev: 2 }));
    await flush();
    expect(current()).toHaveLength(2);
    act(() => setAppReduceMotion(true));
    expect(current()).toHaveLength(0);
    expect(container.querySelector("[data-crane-layer]")).toBeNull();
    expect(container.querySelector(".crane-avatar")).toHaveAttribute("data-beat", "none");
    const next = { ...accepted(), rev: 3 };
    rerender(face(next));
    await flush();
    act(() => setAppReduceMotion(false));
    await flush();
    advance(1000);
    expect(calls).toHaveLength(2);
    expect(current()).toHaveLength(0);
  });

  it("keeps 20px, custom reply shapes, unsupported sizes and explicit still static", async () => {
    const { container } = render(<>{face(accepted(), 20)}{face(accepted(), 36)}{face(accepted(), 28, true)}
      {face(accepted(), 28, false, "star")}{face({ phase: "idle", cue: "attention", rev: 1 }, 112, true)}</>);
    await flush();
    advance(60_000);
    expect(container.querySelectorAll('.crane-avatar[data-motion="none"]')).toHaveLength(5);
    expect(container.querySelector("[data-crane-layer]")).toBeNull();
    expect(container.querySelector(".crane-avatar")).toHaveAttribute("data-beat", "none");
    expect(calls).toHaveLength(0);
  });

  it("cycles all seven welcome moves across visits, never twice in one long idle", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 7; i++) {
      const { container, unmount } = render(face({ phase: "idle", cue: "none", rev: 0 }, 112));
      await flush();
      const host = container.querySelector<HTMLElement>(".crane-avatar")!;
      const count = calls.length;
      advance(5999);
      expect(calls).toHaveLength(count);
      act(() => { vi.advanceTimersToNextTimer(); });
      expect(current().length).toBeGreaterThan(0);
      seen.add(host.dataset.idleAct!);
      const started = calls.length;
      advance(600_000);
      expect(calls).toHaveLength(started);
      expect(current()).toHaveLength(0);
      expect(host.dataset.idleAct).toBeUndefined();
      unmount();
    }
    expect([...seen].sort()).toEqual(["flap", "nod", "peer", "preen", "rest", "ruffle", "tuck"]);
  });
});
