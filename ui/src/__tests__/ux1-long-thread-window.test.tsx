import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentThreadView, type SessionEventRecord } from "../modes/agent/AgentThreadView.tsx";
import { THREAD_WINDOW, windowStart } from "../modes/agent/thread-window.ts";

// UX batch 1 · 长对话流畅度：长线程只挂载最新 THREAD_WINDOW 行，更早的按页加载；定位到旧消息时自动放宽窗口。
const thread = (key: string) => ({ key, roleId: "coder", sessionId: key, title: "长线程", updated: 1, running: false }) as never;
const many = (n: number): SessionEventRecord[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, type: "user", turn: i + 1, text: `第 ${i + 1} 条` }));
const bubbles = () => document.querySelectorAll(".crane-user-bubble").length;

beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => Response.json({ checkpoints: [] }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("windowStart", () => {
  it("keeps the newest rows", () => {
    expect(windowStart(10, 150)).toBe(0);
    expect(windowStart(400, 150)).toBe(250);
  });
});

describe("AgentThreadView long-thread window", () => {
  it("mounts only the newest rows and pages older ones in", () => {
    render(<AgentThreadView thread={thread("coder/a")} events={many(400)} running={false} />);
    expect(THREAD_WINDOW).toBe(150);
    expect(bubbles()).toBe(150);
    expect(screen.getByText("第 400 条")).toBeInTheDocument();
    expect(screen.queryByText("第 250 条")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "显示更早的 250 条" }));
    expect(bubbles()).toBe(300);
    fireEvent.click(screen.getByRole("button", { name: "显示更早的 100 条" }));
    expect(bubbles()).toBe(400);
    expect(screen.queryByRole("button", { name: /显示更早的/ })).toBeNull();
  });

  it("a short thread has no paging button", () => {
    render(<AgentThreadView thread={thread("coder/b")} events={many(20)} running={false} />);
    expect(bubbles()).toBe(20);
    expect(screen.queryByRole("button", { name: /显示更早的/ })).toBeNull();
  });

  it("locating an old event draws it, and it stays drawn after the locate is done", () => {
    const events = many(400);
    const { rerender } = render(<AgentThreadView thread={thread("coder/c")} events={events} running={false} locateEventId={10} />);
    expect(document.querySelector('[data-event-id="10"]')).not.toBeNull();
    rerender(<AgentThreadView thread={thread("coder/c")} events={events} running={false} locateEventId={null} />);
    expect(document.querySelector('[data-event-id="10"]')).not.toBeNull();
  });

  it("another thread starts from the default window again", () => {
    const { rerender } = render(<AgentThreadView thread={thread("coder/d")} events={many(400)} running={false} />);
    fireEvent.click(screen.getByRole("button", { name: "显示更早的 250 条" }));
    expect(bubbles()).toBe(300);
    rerender(<AgentThreadView thread={thread("coder/e")} events={many(400)} running={false} />);
    expect(bubbles()).toBe(150);
  });

  // Found in the real browser (e2e): the timeline arrives in pages of 150 while the box still sits at scrollTop 0
  // (before the first scroll-to-bottom). That is not the user reading up, so the window must not pin at row 0.
  it("pages arriving at load do not pin the window open (no user scroll yet)", () => {
    const box = mockScrollBox({ scrollHeight: 6000, clientHeight: 800, scrollTop: 0 });
    try {
      const { rerender } = render(<AgentThreadView thread={thread("coder/f")} events={many(150)} running={false} />);
      // Crane's own scroll (scroll memory / first paint) moves the box away from the bottom without any user input.
      box.set({ scrollTop: 2000 });
      fireEvent.scroll(document.querySelector(".crane-thread-scroll")!);
      rerender(<AgentThreadView thread={thread("coder/f")} events={many(300)} running={false} />);
      rerender(<AgentThreadView thread={thread("coder/f")} events={many(420)} running={false} />);
      expect(bubbles()).toBe(150);
      expect(screen.getByRole("button", { name: "显示更早的 270 条" })).toBeInTheDocument();
    } finally { box.restore(); }
  });

  it("after the user scrolls up to read, new rows at the bottom keep the top row drawn", () => {
    const box = mockScrollBox({ scrollHeight: 6000, clientHeight: 800, scrollTop: 5200 });
    try {
      const { rerender } = render(<AgentThreadView thread={thread("coder/g")} events={many(400)} running={false} />);
      expect(bubbles()).toBe(150);
      fireEvent.wheel(document.querySelector(".crane-thread-scroll")!, { deltaY: -400 });
      box.set({ scrollTop: 1000 });
      fireEvent.scroll(document.querySelector(".crane-thread-scroll")!);
      rerender(<AgentThreadView thread={thread("coder/g")} events={many(410)} running={false} />);
      expect(document.querySelector('[data-event-id="251"]')).not.toBeNull();
    } finally { box.restore(); }
  });

  // Found in the real browser (e2e): rows added above draw at their placeholder height first (content-visibility),
  // so restoring "distance from the bottom" left the row the user was looking at 510px off. Keep that row in place.
  it("「显示更早」 keeps the first visible row where it was, whatever height the new rows above take", () => {
    const box = mockScrollBox({ scrollHeight: 6000, clientHeight: 800, scrollTop: 0 });
    const realRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const scrollBox = document.querySelector(".crane-thread-scroll") as HTMLElement | null;
      const above = document.querySelector('[data-event-id="101"]') ? 517 : 0; // older rows now drawn above
      const top = this === scrollBox ? 0 : this.getAttribute("data-event-id") === "251" ? 100 + above - (scrollBox?.scrollTop ?? 0) : 0;
      return { top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    try {
      render(<AgentThreadView thread={thread("coder/h")} events={many(400)} running={false} />);
      const row = () => document.querySelector('[data-event-id="251"]')!;
      expect(row().getBoundingClientRect().top).toBe(100);
      fireEvent.click(screen.getByRole("button", { name: "显示更早的 250 条" }));
      expect(bubbles()).toBe(300);
      expect(row().getBoundingClientRect().top).toBe(100);
    } finally { Element.prototype.getBoundingClientRect = realRect; box.restore(); }
  });
});

/** jsdom has no layout: give `.crane-thread-scroll` fixed scroll metrics for a test. */
function mockScrollBox(init: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  const values = { ...init };
  const isBox = (el: Element) => el.classList?.contains("crane-thread-scroll");
  const proto = HTMLElement.prototype;
  const saved = (["scrollHeight", "clientHeight", "scrollTop"] as const).map((k) => [k, Object.getOwnPropertyDescriptor(Element.prototype, k) ?? Object.getOwnPropertyDescriptor(proto, k)] as const);
  for (const [k, desc] of saved) {
    Object.defineProperty(proto, k, {
      configurable: true,
      get(this: HTMLElement) { return isBox(this) ? values[k] : desc?.get?.call(this) ?? 0; },
      set(this: HTMLElement, v: number) { if (isBox(this)) { if (k === "scrollTop") values.scrollTop = v; } else desc?.set?.call(this, v); },
    });
  }
  return {
    set: (patch: Partial<typeof values>) => Object.assign(values, patch),
    restore: () => { for (const [k] of saved) delete (proto as unknown as Record<string, unknown>)[k]; },
  };
}
