import { describe, expect, it, vi } from "vitest";
import {
  AvatarInstance, AvatarScheduler, BLINK, DOUBLE_BLINK_P, FIDGETS, SACCADE_P, blinkClosure, breathAmplitude, breathPeriod,
  frameInterval, hashSeed, motionMode, mulberry32, pickFidget, sampleBlinkInterval, sampleSaccadeInterval, type AvatarRig,
} from "../avatar/idleEngine.ts";
import { ensurePlushTint, plushBodyHref, plushFilterId, plushTintMatrix, PLUSH_DEFS_ID } from "../avatar/plushMaterial.ts";
import { fireEvent } from "@testing-library/react";
import { render } from "@testing-library/react";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";

const N = 20000;
const rig = (): AvatarRig => ({ wrap: null, eyes: [], wings: [], crest: null, crown: null, tail: null });

describe("av4 idle engine: seeded distributions", () => {
  it("mulberry32 is deterministic per seed and differs between bots", () => {
    const a = mulberry32(hashSeed("bot-a")), a2 = mulberry32(hashSeed("bot-a")), b = mulberry32(hashSeed("bot-b"));
    const sa = [a(), a(), a()], sb = [b(), b(), b()];
    expect([a2(), a2(), a2()]).toEqual(sa);
    expect(sb).not.toEqual(sa);
  });

  it("blink intervals follow 70 / 20 / 10 % buckets", () => {
    const rng = mulberry32(1);
    let mid = 0, long = 0, short = 0;
    for (let i = 0; i < N; i++) { const v = sampleBlinkInterval(rng); if (v < 2.5) short++; else if (v < 5.5) mid++; else long++; expect(v).toBeGreaterThanOrEqual(0.8); expect(v).toBeLessThanOrEqual(9); }
    expect(mid / N).toBeCloseTo(0.7, 1); expect(long / N).toBeCloseTo(0.2, 1); expect(short / N).toBeCloseTo(0.1, 1);
    expect(DOUBLE_BLINK_P).toBe(0.12);
  });

  it("blink shape: 70 ms close, 30 ms hold, 120 ms open, never below the 4% floor", () => {
    expect(blinkClosure(0.035)).toBeGreaterThan(0);
    expect(blinkClosure(0.08)).toBeCloseTo(1 - BLINK.floor, 5);
    expect(blinkClosure(0.23)).toBe(0);
    for (let t = 0; t < 0.3; t += 0.005) expect(blinkClosure(t)).toBeLessThanOrEqual(0.96 + 1e-9);
    expect(blinkClosure(0.15, 2)).toBeCloseTo(0.96, 5); // drowsy blink is twice as slow
  });

  it("saccade intervals use the airi table (0.8 s steps of 0.4 s)", () => {
    const rng = mulberry32(7);
    const counts = new Array(SACCADE_P.length + 1).fill(0);
    for (let i = 0; i < N; i++) { const v = sampleSaccadeInterval(rng); counts[Math.min(SACCADE_P.length, Math.floor((v - 0.8) / 0.4))]++; }
    expect(counts[3] / N).toBeCloseTo(0.14, 1);
    expect(counts[0] / N).toBeCloseTo(0.075, 1);
  });

  it("fidget menu honours the spec probabilities, never repeats when a re-roll differs, gates stretch on 30 s idle", () => {
    expect(FIDGETS.reduce((a, f) => a + f.p, 0)).toBeCloseTo(1, 6);
    const rng = mulberry32(3);
    const tally: Record<string, number> = {};
    for (let i = 0; i < N; i++) { const f = pickFidget(rng, null, 60); tally[f] = (tally[f] ?? 0) + 1; }
    expect(tally.tilt / N).toBeGreaterThan(0.2);
    expect(tally.hop / N).toBeCloseTo(0.12, 1);
    for (let i = 0; i < 2000; i++) expect(pickFidget(rng, null, 5)).not.toBe("stretch");
    let repeats = 0;
    for (let i = 0; i < 2000; i++) if (pickFidget(rng, "tilt", 60) === "tilt") repeats++;
    expect(repeats / 2000).toBeLessThan(0.1); // only when the single re-roll lands on it again
  });

  it("breath period is 3.6 s ±15% and amplitude follows the size tier", () => {
    const rng = mulberry32(9);
    for (let i = 0; i < 1000; i++) { const T = breathPeriod(rng); expect(T).toBeGreaterThanOrEqual(3.06); expect(T).toBeLessThanOrEqual(4.14); }
    expect([30, 40, 64, 126].map(breathAmplitude)).toEqual([0.045, 0.035, 0.03, 0.025]);
    expect(frameInterval(30)).toBeCloseTo(1 / 30); expect(frameInterval(40)).toBe(0);
  });
});

describe("av4 idle engine: reduced motion and pause/resume", () => {
  it("prefers-reduced-motion keeps blinks only; still freezes everything", () => {
    expect(motionMode(true, false)).toBe("blink");
    expect(motionMode(false, true)).toBe("none");
    expect(motionMode(false, false)).toBe("full");
    const wrap = { style: { transform: "" } } as unknown as HTMLElement;
    const inst = new AvatarInstance("r", { ...rig(), wrap }, { size: 30, mode: "blink", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 });
    let blinks = 0;
    inst.onBlink = (on) => { if (on) blinks++; };
    inst.react("poke");
    for (let i = 0; i < 60 * 30; i++) inst.step(1 / 60);
    expect(blinks).toBeGreaterThan(2);
    expect(wrap.style.transform).toBe(""); // no breath / hop / tilt
  });

  it("full mode writes the wrapper transform and two avatars desync", () => {
    const mk = (id: string) => { const wrap = { style: { transform: "" } } as unknown as HTMLElement; return { wrap, inst: new AvatarInstance(id, { ...rig(), wrap }, { size: 30, mode: "full", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 }) }; };
    const a = mk("alpha"), b = mk("beta");
    for (let i = 0; i < 40; i++) { a.inst.step(1 / 60); b.inst.step(1 / 60); }
    expect(a.wrap.style.transform).toMatch(/scale\(/);
    expect(a.wrap.style.transform).not.toBe(b.wrap.style.transform);
    expect(a.inst.breathT).not.toBe(b.inst.breathT);
  });

  it("dozes after 45 s at sidebar size and wakes on activity", () => {
    const inst = new AvatarInstance("doze", rig(), { size: 30, mode: "full", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 });
    for (let i = 0; i < 46 * 20; i++) inst.step(0.05);
    expect(inst.doze).toBe("drowsy");
    for (let i = 0; i < 13 * 20; i++) inst.step(0.05);
    expect(inst.doze).toBe("asleep");
    inst.activity();
    expect(inst.doze).toBe("awake");
  });

  it("scheduler runs one rAF loop, pauses when hidden / offscreen / empty, resumes after", () => {
    const queue: Array<(t: number) => void> = [];
    let cancelled = 0;
    const sch = new AvatarScheduler({ raf: (cb) => { queue.push(cb); return queue.length; }, caf: () => { cancelled++; } });
    const a = new AvatarInstance("a", rig(), { size: 30, mode: "full", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 });
    const b = new AvatarInstance("b", rig(), { size: 30, mode: "full", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 });
    sch.register(a); sch.register(b);
    expect(sch.running).toBe(true);
    expect(queue).toHaveLength(1); // one loop for all avatars
    queue.shift()!(0); queue.shift()!(16);
    expect(a.t).toBeGreaterThan(0); expect(b.t).toBeGreaterThan(0);
    sch.setDocumentHidden(true);
    expect(sch.running).toBe(false); expect(cancelled).toBe(1);
    sch.setDocumentHidden(false);
    expect(sch.running).toBe(true);
    sch.setVisible(a, false); sch.setVisible(b, false);
    expect(sch.running).toBe(false);
    sch.setVisible(a, true);
    const before = b.t;
    queue.splice(0).forEach((cb) => cb(1000)); queue.splice(0).forEach((cb) => cb(5000)); // dt clamped to 50 ms
    expect(b.t).toBe(before);
    expect(a.t).toBeLessThan(0.2);
    sch.unregister(a); sch.unregister(b);
    expect(sch.running).toBe(false);
  });

  it("idle eye micro-drift is sampled at ≤10 Hz, so the pupils are not rewritten every frame", () => {
    let writes = 0;
    const g = () => ({ setAttribute: () => { writes++; }, removeAttribute: () => {} }) as unknown as SVGGElement;
    const eyeRig: AvatarRig = { ...rig(), eyes: [{ lid: g(), pupil: g(), cx: 50, cy: 50 }] };
    const inst = new AvatarInstance("drift", eyeRig, { size: 56, mode: "full", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 });
    for (let i = 0; i < 600; i++) inst.step(1 / 60); // 10 s at 60 fps
    const pupilWrites = writes / 2; // each eye write sets lid + pupil
    expect(pupilWrites).toBeGreaterThan(50);
    expect(pupilWrites).toBeLessThan(300); // a per-frame drift would write ~600
  });

  it("reduced motion: the loop sleeps on a timer between blinks instead of running rAF at 60 fps", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let frames = 0;
      const sch = new AvatarScheduler({ raf: (cb) => setTimeout(() => { frames++; cb(Date.now()); }, 16) as unknown as number, caf: (id) => clearTimeout(id) });
      const inst = new AvatarInstance("rm", rig(), { size: 30, mode: "blink", thinking: false, streaming: false, hovered: false, gaze: null, lean: 0 });
      let blinks = 0;
      inst.onBlink = (on) => { if (on) blinks++; };
      sch.register(inst);
      vi.advanceTimersByTime(30_000);
      expect(blinks).toBeGreaterThan(2);           // still blinks every 4–8 s
      expect(frames).toBeLessThan(30_000 / 16 / 4); // far fewer frames than a 60 fps loop (~1875)
      expect(inst.t).toBeGreaterThan(20);           // slept time is credited to the clock (it may be mid-sleep at 30 s)
      expect(sch.running).toBe(true);
      sch.unregister(inst);
      expect(sch.running).toBe(false);
      expect(sch.sleeping).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

describe("av6 plush bitmap material (replaces av5 minky)", () => {
  it("tint = multiply scaled so .78 maps to the colour; one shared filter per colour; 128 px raster at ≤48 px", () => {
    expect(plushTintMatrix("#c76b4b").split(/\s+/).map(Number).slice(0, 1)[0]).toBeCloseTo(0xc7 / 255 / 0.78, 3);
    ensurePlushTint("#c76b4b"); ensurePlushTint("#c76b4b"); ensurePlushTint("#c76b4b", "rim");
    expect(document.querySelectorAll(`#${PLUSH_DEFS_ID}`)).toHaveLength(1);
    expect(document.querySelectorAll(`#${PLUSH_DEFS_ID} filter`)).toHaveLength(2);
    expect(document.querySelector(`#${plushFilterId("#c76b4b")} feBlend`)?.getAttribute("mode")).toBe("screen");
    expect(plushBodyHref("heart", 30)).toContain("body-heart-128");
    expect(plushBodyHref("heart", 126)).toContain("body-heart-256");
  });
  it("renders the tinted body bitmap, bitmap wings and crown; falls back to the vector silhouette if the image fails", () => {
    const { container } = render(<CraneBotAvatar seed="m" shape="clover" size={126} avatarAccessories={["crane-wings", "crown"]} still />);
    const img = container.querySelector('[data-avatar-material="plush"] image[data-avatar-bitmap="body"]')!;
    expect(img.getAttribute("filter")).toMatch(/^url\(#crane-plush-/);
    expect(container.querySelectorAll("[data-avatar-strands], [data-avatar-fringe], [data-avatar-tufts], [data-avatar-minky]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-avatar-wing] image[data-avatar-bitmap=wing]").length).toBe(2);
    expect(container.querySelectorAll("image[data-avatar-bitmap=crown]").length).toBe(1);
    expect(container.querySelector("[data-avatar-silhouette]")?.getAttribute("visibility")).toBe("hidden");
    fireEvent.error(img);
    expect(container.querySelector('[data-avatar-material="vector"] [data-avatar-silhouette]')?.getAttribute("visibility")).toBeNull();
    expect(container.querySelector("image[data-avatar-bitmap=body]")).toBeNull();
  });

  it("hides a wing, tail or crown bitmap that fails to load", () => {
    const { container } = render(<CraneBotAvatar seed="m" shape="clover" size={126} avatarAccessories={["crane-wings", "crown", "tail"]} still />);
    const imgs = [...container.querySelectorAll("image[data-avatar-bitmap=wing], image[data-avatar-bitmap=tail], image[data-avatar-bitmap=crown]")];
    expect(imgs).toHaveLength(4);
    for (const img of imgs) { expect(img.getAttribute("visibility")).toBeNull(); fireEvent.error(img); expect(img.getAttribute("visibility")).toBe("hidden"); }
  });
});
