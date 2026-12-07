/**
 * 动画迭代 (iter-1203, 2026-12-03) — "Bot 形象要更动，并且有待机动作，所有 Bot 都要有".
 *
 * - every built-in shape has its own 2–3 idle actions (the crane: flap / nod / 伸颈张望 / 理羽 / 单脚站 on its own layers),
 *   uploaded photos float and tilt; thinking / talking / happy have their own state motions;
 * - one shared scheduler, at most one pending timer for any number of avatars, 6–14 s between actions, seeded per bot
 *   (staggered), paused in a hidden tab, skipped while off screen or busy;
 * - motion is CSS keyframes on transform only, scoped to [data-motion="full"]: still / prefers-reduced-motion /
 *   the in-app 「减少动态」 render a still frame (no blink, no idle action);
 * - the crane is cut into five layers (scripts/assets/gen-crane-layers.py) with pivot groups; the eyelid moves with the head.
 */
import React from "react";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { AVATAR_GEOMETRY, CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { ACTIONS, KIND_IDLE_ACTIONS, SHAPE_IDLE_ACTIONS, STATE_MOTIONS, idleActionsFor, idleMotionCss, type IdleActionId } from "../avatar/idleActions.ts";
import { IDLE_GAP_S, IdleScheduler, type IdleClock } from "../avatar/idleScheduler.ts";
import { CRANE_LAYERS, CRANE_LAYER_ORDER } from "../avatar/craneLayers.ts";
import { CRANE_FIGURE_BOX } from "../avatar/craneFigure.tsx";
import { setAppReduceMotion } from "../avatar/motionPrefs.ts";
import { AVATAR_SHAPES } from "../lib/bot-appearance.ts";
import { reducedMotionMatchMedia } from "./avatar-svg-geometry.ts";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); setAppReduceMotion(false); });

/** A manual clock: timers fire only when the test advances time. */
function manualClock() {
  let now = 0, seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: IdleClock = {
    now: () => now,
    set: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clear: (id) => { timers.delete(id as number); },
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const t of timers) if (t[1].at <= end && (!next || t[1].at < next[1].at)) next = t;
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };
  return { clock, advance, pending: () => timers.size };
}

function host(attrs: Record<string, string> = {}) {
  const el = document.createElement("span");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

describe("idle action tables", () => {
  it("every built-in shape (crane included) has 2–3 idle actions of its own; the crane has its five part actions", () => {
    expect(Object.keys(SHAPE_IDLE_ACTIONS).sort()).toEqual(Object.keys(AVATAR_GEOMETRY).sort());
    expect(AVATAR_SHAPES.every((s) => s in SHAPE_IDLE_ACTIONS)).toBe(true);
    for (const [shape, list] of Object.entries(SHAPE_IDLE_ACTIONS)) {
      if (shape === "crane") continue;
      expect(list.length, shape).toBeGreaterThanOrEqual(2);
      expect(list.length, shape).toBeLessThanOrEqual(3);
      expect(new Set(list).size, `${shape} has no duplicate action`).toBe(list.length);
      for (const id of list) expect(ACTIONS[id].tracks.every((t) => t.part === "body" || t.part === "eyes"), `${shape}:${id} moves the body / eyes`).toBe(true);
    }
    expect(SHAPE_IDLE_ACTIONS.crane).toEqual(["flap", "nod", "peer", "preen", "tuck"]);
    const parts = (id: IdleActionId) => ACTIONS[id].tracks.map((t) => t.part);
    expect(parts("flap")).toEqual(expect.arrayContaining(["wingl", "wingr"]));
    expect(parts("nod")).toEqual(["head"]);
    expect(parts("peer")).toEqual(["head"]);
    expect(parts("preen")).toEqual(expect.arrayContaining(["head", "wingl"]));
    expect(parts("tuck")).toEqual(expect.arrayContaining(["leg"]));
    // the shapes do not all share one table: their signature actions differ
    const signatures = new Set(Object.entries(SHAPE_IDLE_ACTIONS).map(([, l]) => l[0]));
    expect(signatures.size).toBeGreaterThanOrEqual(10);
    expect(idleActionsFor("photo")).toEqual(KIND_IDLE_ACTIONS.photo);
    expect(idleActionsFor("crane-micro")).toEqual(["nod-micro"]);
    expect(ACTIONS["nod-micro"].tracks.map((t) => t.part)).toEqual(["body"]);
  });

  it("each action is short (≤ 2.6 s), starts and ends at rest, and every frame is a transform", () => {
    for (const a of Object.values(ACTIONS)) {
      expect(a.ms, a.id).toBeLessThanOrEqual(2600);
      expect(a.label.length, a.id).toBeGreaterThan(0);
      for (const t of a.tracks) {
        expect(t.frames[0], `${a.id} starts at rest`).toEqual([0, "none"]);
        const last = t.frames[t.frames.length - 1];
        expect(last[0]).toBe(100);
        expect(["none", "rotate(360deg)"], `${a.id} ends at rest`).toContain(last[1]);
        for (const [, tr] of t.frames) expect(tr).toMatch(/^(none|((translate|rotate|scale|skewX)\([^)]*\)\s?)+)$/);
      }
    }
  });

  it("the stylesheet: one rule + keyframes per action track, all scoped to full motion, transform-only, state motions last", () => {
    const css = idleMotionCss();
    for (const a of Object.values(ACTIONS)) for (const t of a.tracks) {
      expect(css).toContain(`[data-idle-act="${a.id}"]`);
      expect(css).toContain(`@keyframes crane-idle-${a.id}-${t.part}{`);
    }
    const rules = css.split("\n").filter((l) => !l.startsWith("@keyframes"));
    for (const r of rules.filter((l) => l.includes("animation:"))) expect(r.startsWith('.crane-avatar[data-motion="full"]'), r).toBe(true);
    for (const kf of css.split("\n").filter((l) => l.startsWith("@keyframes"))) {
      const props = [...kf.matchAll(/\{([a-z-]+):/g)].map((m) => m[1]);
      for (const p of props) expect(["transform", "opacity"], kf.slice(0, 40)).toContain(p);
    }
    for (const state of ["thinking", "streaming", "happy"] as const) for (const kind of ["shape", "crane"] as const)
      expect(STATE_MOTIONS.some((s) => s.state === state && s.kind === kind), `${state}/${kind}`).toBe(true);
    const firstState = rules.findIndex((l) => l.includes("crane-state-"));
    const lastIdle = rules.map((l) => l.includes("crane-idle-")).lastIndexOf(true);
    expect(firstState).toBeGreaterThan(lastIdle); // a state motion overrides an idle action that is still playing
    expect(css).toMatch(/\[data-avatar-kind="photo"\] \.crane-avatar-act\{animation:crane-photo-float/);
  });
});

describe("the shared idle scheduler", () => {
  it("plays an action every 6–14 s per avatar (never the same twice running) and clears it when its time is up", () => {
    const { clock, advance } = manualClock();
    const sch = new IdleScheduler(clock);
    const el = host();
    const starts: Array<{ t: number; id: string }> = [];
    let was: string | null = null;
    sch.add(el, "bot-a", SHAPE_IDLE_ACTIONS.heart);
    for (let t = 0; t < 200_000; t += 50) {
      advance(50);
      const now = el.getAttribute("data-idle-act");
      if (now && now !== was) starts.push({ t: clock.now(), id: now });
      was = now;
    }
    expect(starts.length).toBeGreaterThan(10);
    expect(starts[0].t).toBeLessThanOrEqual(14_050);
    for (let i = 1; i < starts.length; i++) {
      const gap = starts[i].t - starts[i - 1].t - ACTIONS[starts[i - 1].id as IdleActionId].ms;
      expect(gap).toBeGreaterThanOrEqual(IDLE_GAP_S[0] * 1000);
      expect(gap).toBeLessThanOrEqual(IDLE_GAP_S[1] * 1000 + 200);
      expect(starts[i].id).not.toBe(starts[i - 1].id);
    }
    expect(new Set(starts.map((s) => s.id))).toEqual(new Set(SHAPE_IDLE_ACTIONS.heart));
  });

  it("holds at most one timer for 50 avatars, staggers them by bot id, and stops cleanly", () => {
    const { clock, advance, pending } = manualClock();
    const sch = new IdleScheduler(clock);
    const els = Array.from({ length: 50 }, () => host());
    const stops = els.map((el, i) => sch.add(el, `bot-${i}`, SHAPE_IDLE_ACTIONS.blob));
    expect(pending()).toBe(1);
    expect(sch.pendingTimers).toBe(1);
    const firstAt = new Map<number, number>();
    let maxTogether = 0;
    for (let t = 0; t < 30_000; t += 100) {
      advance(100);
      expect(pending()).toBeLessThanOrEqual(1);
      let together = 0;
      els.forEach((el, i) => { if (el.hasAttribute("data-idle-act")) { together++; if (!firstAt.has(i)) firstAt.set(i, clock.now()); } });
      maxTogether = Math.max(maxTogether, together);
    }
    expect(firstAt.size).toBe(50);                         // every avatar moved within 30 s
    expect(new Set(firstAt.values()).size).toBeGreaterThan(35); // …at different moments (random phase per bot)
    expect(maxTogether).toBeLessThan(25);                  // never the whole list at once
    stops.forEach((s) => s());
    expect(pending()).toBe(0);
    expect(els.some((el) => el.hasAttribute("data-idle-act"))).toBe(false);
  });

  it("a hidden tab parks it (no timer, nothing plays) and shifts the due times; busy / off-screen avatars skip their turn", () => {
    const { clock, advance, pending } = manualClock();
    const sch = new IdleScheduler(clock);
    const a = host(), busy = host({ "data-thinking": "true" }), off = host();
    sch.add(a, "a", ["hop", "sway"]); sch.add(busy, "b", ["hop", "sway"]); sch.add(off, "c", ["hop", "sway"]);
    sch.setVisible(off, false);
    sch.setHidden(true);
    expect(pending()).toBe(0);
    advance(60_000);
    expect(a.hasAttribute("data-idle-act")).toBe(false);
    sch.setHidden(false);
    expect(pending()).toBe(1);
    let played = 0;
    for (let t = 0; t < 40_000; t += 50) { advance(50); if (a.hasAttribute("data-idle-act")) played++; }
    expect(played).toBeGreaterThan(0);
    expect(busy.hasAttribute("data-idle-act")).toBe(false);
    expect(off.hasAttribute("data-idle-act")).toBe(false);
  });
});

describe("CraneBotAvatar idle motion", () => {
  it("renders 50 animated avatars without a timer or listener per avatar (timer count does not grow with the list)", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const base = vi.getTimerCount();
    const shapes = Object.keys(AVATAR_GEOMETRY);
    const few = render(<>{shapes.slice(0, 5).map((s, i) => <CraneBotAvatar key={i} seed={`few-${i}`} shape={s} size={30} />)}</>);
    const withFew = vi.getTimerCount() - base;
    few.unmount();
    const { container } = render(<>{Array.from({ length: 50 }, (_, i) =>
      <CraneBotAvatar key={i} seed={`many-${i}`} shape={shapes[i % shapes.length]} size={i % 3 ? 30 : 56} status="online" />)}</>);
    const withMany = vi.getTimerCount() - base;
    expect(withMany).toBeLessThanOrEqual(3);
    expect(withMany).toBe(withFew);
    const hosts = [...container.querySelectorAll<HTMLElement>(".crane-avatar")];
    expect(hosts).toHaveLength(50);
    const moved = new Set<number>();
    let maxTogether = 0;
    for (let t = 0; t < 20_000; t += 250) {
      act(() => { vi.advanceTimersByTime(250); });
      const now = hosts.filter((h) => h.hasAttribute("data-idle-act"));
      maxTogether = Math.max(maxTogether, now.length);
      now.forEach((h) => moved.add(hosts.indexOf(h)));
      expect(vi.getTimerCount() - base).toBeLessThanOrEqual(3);
    }
    expect(moved.size).toBeGreaterThan(40);
    expect(maxTogether).toBeLessThan(25);
    for (const h of hosts) {
      const id = h.getAttribute("data-idle-act");
      if (id) expect(SHAPE_IDLE_ACTIONS[h.dataset.shape as keyof typeof SHAPE_IDLE_ACTIONS]).toContain(id);
    }
    expect(document.querySelectorAll("style[data-crane-idle-motion]")).toHaveLength(1);
  });

  it("prefers-reduced-motion, the in-app 「减少动态」 and `still` render a still frame: no idle action, no blink, no motion layer", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.stubGlobal("matchMedia", vi.fn(reducedMotionMatchMedia(true)));
    const os = render(<CraneBotAvatar seed="rm-os" shape="star" size={40} thinking />);
    const h1 = os.container.querySelector<HTMLElement>(".crane-avatar")!;
    expect(h1.dataset.motion).toBe("none");
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(h1.hasAttribute("data-idle-act")).toBe(false);
    expect(h1.hasAttribute("data-blink")).toBe(false);
    cleanup();
    vi.unstubAllGlobals();

    const app = render(<><CraneBotAvatar seed="rm-app" shape="heart" size={40} /><CraneBotAvatar seed="rm-crane" shape="crane" color="white" size={72} /></>);
    const [h2, crane] = [...app.container.querySelectorAll<HTMLElement>(".crane-avatar")];
    expect(h2.dataset.motion).toBe("full");
    expect(crane.dataset.craneRig).toBe("layers");
    act(() => setAppReduceMotion(true));
    expect(document.documentElement.getAttribute("data-reduce-motion")).toBe("true");
    expect(h2.dataset.motion).toBe("none");
    expect(crane.dataset.motion).toBe("none");
    expect(crane.hasAttribute("data-crane-rig")).toBe(false); // back to the single figure raster
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(h2.hasAttribute("data-idle-act") || crane.hasAttribute("data-idle-act")).toBe(false);
    act(() => setAppReduceMotion(false));
    expect(h2.dataset.motion).toBe("full");
    expect(localStorage.getItem("crane.reduceMotion")).toBeNull();
    cleanup();

    const still = render(<CraneBotAvatar seed="still" shape="blob" size={40} still />);
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(still.container.querySelector(".crane-avatar")!.hasAttribute("data-idle-act")).toBe(false);
  });

  it("an uploaded photo floats (motion layer around the image) and tilts now and then", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { container } = render(<CraneBotAvatar seed="photo-bot" avatar="data:image/png;base64,iVBORw0KGgo=" size={40} />);
    const h = container.querySelector<HTMLElement>(".crane-avatar")!;
    expect(h.dataset.avatarKind).toBe("photo");
    expect(container.querySelector(".crane-avatar-act > img.crane-avatar-photo")).not.toBeNull();
    let tilted = false;
    for (let t = 0; t < 30_000; t += 200) { act(() => { vi.advanceTimersByTime(200); }); if (h.getAttribute("data-idle-act") === "tilt") tilted = true; }
    expect(tilted).toBe(true);
  });

  it("shapes play their own actions; thinking / talking avatars do not start idle actions", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { container } = render(<><CraneBotAvatar seed="s1" shape="mitten" size={56} /><CraneBotAvatar seed="s2" shape="mitten" size={56} thinking />
      <CraneBotAvatar seed="s3" shape="mitten" size={56} streaming /></>);
    const [idle, thinking, talking] = [...container.querySelectorAll<HTMLElement>(".crane-avatar")];
    const seen = new Set<string>();
    for (let t = 0; t < 60_000; t += 200) {
      act(() => { vi.advanceTimersByTime(200); });
      const id = idle.getAttribute("data-idle-act"); if (id) seen.add(id);
      expect(thinking.hasAttribute("data-idle-act")).toBe(false);
      expect(talking.hasAttribute("data-idle-act")).toBe(false);
    }
    expect([...seen].every((id) => SHAPE_IDLE_ACTIONS.mitten.includes(id as IdleActionId))).toBe(true);
    expect(seen.size).toBeGreaterThanOrEqual(2);
    expect(thinking.dataset.thinking).toBe("true");
    expect(talking.dataset.streaming).toBe("true");
  });
});

describe("the layered crane", () => {
  const ASSETS = resolve(__dirname, "../avatar/assets/plush");
  it("ships five layers per colour at 512 / 256 / 128 (WebP with alpha), boxes inside the figure box, pivots inside their layer", () => {
    expect(CRANE_LAYER_ORDER).toEqual(["wingr", "leg", "head", "body", "wingl"]);
    for (const id of CRANE_LAYER_ORDER) {
      for (const color of ["white", "black"]) for (const side of [512, 256, 128]) {
        const f = resolve(ASSETS, `crane-layer-${color}-${id}-${side}.webp`);
        expect(existsSync(f), f).toBe(true);
        const b = readFileSync(f);
        expect(b.toString("ascii", 12, 16)).toBe("VP8X");
        expect(b[20] & 0x10, `${f} has alpha`).toBe(0x10);
      }
      const l = CRANE_LAYERS[id];
      const F = CRANE_FIGURE_BOX;
      expect(l.x).toBeGreaterThanOrEqual(F.x - 0.01); expect(l.y).toBeGreaterThanOrEqual(F.y - 0.01);
      expect(l.x + l.w).toBeLessThanOrEqual(F.x + F.w + 0.01); expect(l.y + l.h).toBeLessThanOrEqual(F.y + F.h + 0.01);
      if (id !== "body") {
        expect(l.pivot[0]).toBeGreaterThanOrEqual(l.x - 2); expect(l.pivot[0]).toBeLessThanOrEqual(l.x + l.w + 2);
        expect(l.pivot[1]).toBeGreaterThanOrEqual(l.y - 2); expect(l.pivot[1]).toBeLessThanOrEqual(l.y + l.h + 2);
      }
    }
    expect(existsSync(resolve(__dirname, "../../../scripts/assets/gen-crane-layers.py"))).toBe(true);
  });

  it("full motion: five layer images back to front, the moving parts in pivot groups, the eyelid inside the head pivot", () => {
    for (const color of ["white", "black"] as const) {
      const { container, unmount } = render(<CraneBotAvatar seed={`layer-${color}`} shape="crane" color={color} size={72} />);
      const h = container.querySelector<HTMLElement>(".crane-avatar")!;
      expect(h.dataset.craneRig).toBe("layers");
      const imgs = [...container.querySelectorAll(".crane-avatar-body [data-crane-layer]")];
      expect(imgs.map((i) => i.getAttribute("data-crane-layer"))).toEqual(CRANE_LAYER_ORDER);
      for (const img of imgs) expect(img.getAttribute("href")).toBe(CRANE_LAYERS[img.getAttribute("data-crane-layer") as "head"].href[color][1]);
      for (const part of ["head", "wingl", "wingr", "leg"]) {
        const g = container.querySelector(`.crane-avatar-body .crane-layer-${part}`)!;
        expect(g, part).not.toBeNull();
        expect(g.querySelector(`[data-crane-layer="${part}"]`)).not.toBeNull();
        const [px, py] = CRANE_LAYERS[part as "head"].pivot;
        expect(g.parentElement!.getAttribute("transform")).toBe(`translate(${px} ${py})`);
      }
      expect(container.querySelector(".crane-avatar-rig-front .crane-layer-head [data-avatar-eye] .crane-avatar-lid")).not.toBeNull();
      unmount();
    }
  });

  it("still frames and the ≤ 24 px head close-up keep the single raster; the close-up only nods", () => {
    const still = render(<CraneBotAvatar seed="c-still" shape="crane" color="white" size={72} still />);
    expect(still.container.querySelector("[data-crane-layer]")).toBeNull();
    expect(still.container.querySelector(".crane-layer-head")).toBeNull();
    cleanup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const micro = render(<CraneBotAvatar seed="c-micro" shape="crane" color="black" size={24} />);
    const h = micro.container.querySelector<HTMLElement>(".crane-avatar")!;
    expect(h.dataset.craneLod).toBe("micro");
    expect(h.hasAttribute("data-crane-rig")).toBe(false);
    const seen = new Set<string>();
    for (let t = 0; t < 40_000; t += 200) { act(() => { vi.advanceTimersByTime(200); }); const id = h.getAttribute("data-idle-act"); if (id) seen.add(id); }
    expect([...seen]).toEqual(["nod-micro"]);
  });
});
