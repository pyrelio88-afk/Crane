import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ResizablePane } from "../components/ResizablePane.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { useAppStore } from "../store/app-store.ts";
import { applyLayoutVars, LAYOUT_DEFAULTS, LAYOUT_KEY, PANE_LIMITS, loadLayout, saveLayout } from "../lib/layout.ts";

const root = document.documentElement;
const width = () => root.style.getPropertyValue("--side-w");

function drag(sep: HTMLElement, from: number, to: number, opts: { button?: number; cancel?: boolean } = {}) {
  fireEvent(sep, new MouseEvent("pointerdown", { bubbles: true, clientX: from, button: opts.button ?? 0 }));
  fireEvent(window, new MouseEvent("pointermove", { bubbles: true, clientX: to }));
  if (opts.cancel) fireEvent.keyDown(window, { key: "Escape" });
  fireEvent(window, new MouseEvent("pointerup", { bubbles: true, clientX: to }));
}

beforeEach(() => {
  localStorage.clear();
  root.style.setProperty("--side-w", "268px");
  root.style.setProperty("--bench-w", "386px");
});
afterEach(() => cleanup());

describe("R5 layout persistence (crane_layout_v1)", () => {
  it("starts the shared column at 252px for either selection without persisting a preference", () => {
    for (const mode of ["code", "bot"] as const) {
      applyLayoutVars(mode);
      expect(width()).toBe("252px");
    }
    expect(PANE_LIMITS.code.side.default).toBe(252);
    expect(localStorage.getItem(LAYOUT_KEY)).toBeNull();
  });

  it.each([280, 336])("keeps a saved %ipx column, even when it matches the old default", (side) => {
    const saved = JSON.stringify({ code: { side }, bot: { side: 230 } });
    localStorage.setItem(LAYOUT_KEY, saved);
    applyLayoutVars("code");
    expect(width()).toBe(`${side}px`);
    applyLayoutVars("bot");
    expect(width()).toBe(`${side}px`);
    expect(localStorage.getItem(LAYOUT_KEY)).toBe(saved);
  });

  it("falls back to defaults on missing or corrupt storage and clamps bad numbers", () => {
    expect(loadLayout()).toEqual(LAYOUT_DEFAULTS);
    localStorage.setItem(LAYOUT_KEY, "{not json");
    expect(loadLayout()).toEqual(LAYOUT_DEFAULTS);
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ code: { side: 99999, bench: "x", sideOpen: "no" } }));
    const code = loadLayout().code;
    expect(code.side).toBe(900);
    expect(code.bench).toBe(LAYOUT_DEFAULTS.code.bench);
    expect(code.sideOpen).toBe(true);
  });

  it("remembers Code and Bot widths independently", () => {
    saveLayout("code", { side: 300 });
    saveLayout("bot", { side: 222, bench: 410 });
    const all = loadLayout();
    expect(all.code.side).toBe(300);
    expect(all.bot).toMatchObject({ side: 222, bench: 410 });
  });

  it("a drag persists the final width for its mode; Esc restores the start width and saves nothing", () => {
    render(<div className="crane-workspace"><ResizablePane cssVar="--side-w" defaultWidth={268} minWidth={200} maxWidth={390} persistMode="bot" /></div>);
    const sep = screen.getByRole("separator");
    drag(sep, 268, 320);
    expect(width()).toBe("320px");
    expect(loadLayout().bot.side).toBe(320);
    expect(sep.getAttribute("aria-valuenow")).toBe("320");

    drag(sep, 320, 380, { cancel: true });
    expect(width()).toBe("320px");
    expect(loadLayout().bot.side).toBe(320);
  });

  it("ignores non-primary buttons (right-click never starts a drag)", () => {
    render(<div className="crane-workspace"><ResizablePane cssVar="--side-w" defaultWidth={268} persistMode="code" /></div>);
    drag(screen.getByRole("separator"), 268, 360, { button: 2 });
    expect(width()).toBe("268px");
    expect(root.dataset.resizing).toBeUndefined();
  });

  it("cancels a cancelled pointer without committing its coordinates or a pending frame", () => {
    render(<ResizablePane cssVar="--side-w" defaultWidth={268} persistMode="code" />);
    const separator = screen.getByRole("separator");
    fireEvent(separator, new MouseEvent("pointerdown", { bubbles: true, clientX: 268 }));
    fireEvent(window, new MouseEvent("pointermove", { bubbles: true, clientX: 370 }));
    fireEvent(window, new MouseEvent("pointercancel", { bubbles: true, clientX: 450 }));
    expect(root.dataset.resizing).toBeUndefined();
    expect(width()).toBe("268px");
    expect(localStorage.getItem(LAYOUT_KEY)).toBeNull();
  });

  it("commits the last drag position when changing windows and lets the next drag begin normally", () => {
    render(<ResizablePane cssVar="--side-w" defaultWidth={268} persistMode="code" />);
    const separator = screen.getByRole("separator");
    fireEvent(separator, new MouseEvent("pointerdown", { bubbles: true, clientX: 268 }));
    fireEvent(window, new MouseEvent("pointermove", { bubbles: true, clientX: 326 }));
    fireEvent(window, new Event("blur"));
    expect(root.dataset.resizing).toBeUndefined();
    expect(loadLayout().code.side).toBe(326);
    drag(separator, 326, 340);
    expect(loadLayout().code.side).toBe(340);
  });

  it("exposes separator value semantics and keyboard End/Home", () => {
    render(<div className="crane-workspace"><ResizablePane cssVar="--side-w" defaultWidth={268} minWidth={200} maxWidth={390} persistMode="code" /></div>);
    const sep = screen.getByRole("separator");
    expect(sep.getAttribute("aria-valuemin")).toBe("200");
    expect(sep.getAttribute("aria-valuemax")).toBe("390");
    fireEvent.keyDown(sep, { key: "End" });
    expect(width()).toBe("390px");
    expect(loadLayout().code.side).toBe(390);
    fireEvent.keyDown(sep, { key: "Home" });
    expect(width()).toBe("268px");
  });

  it("dragging the left pane far past its minimum collapses it", () => {
    let collapsed = false;
    render(<div className="crane-workspace"><ResizablePane cssVar="--side-w" defaultWidth={268} minWidth={200} onCollapse={() => { collapsed = true; }} /></div>);
    drag(screen.getByRole("separator"), 268, 100);
    expect(collapsed).toBe(true);
  });
});

describe("R5 desktop left pane collapse", () => {
  // RB2 (replaces "toggleSidebar collapses the desktop column per mode … restores on mode switch"):
  // one column, so the collapsed state persists and holds across selected objects.
  it("toggleSidebar collapses the one desktop column, persists it, and holds it across selected objects", () => {
    useAppStore.setState({ mode: "code", sideOpen: true, sides: { code: true, bot: true } });
    useAppStore.getState().toggleSidebar();
    expect(useAppStore.getState().sideOpen).toBe(false);
    expect(loadLayout().code.sideOpen).toBe(false);

    useAppStore.getState().openConversation({ kind: "bot", botId: "b1" });
    expect(useAppStore.getState().sideOpen).toBe(false);
    useAppStore.getState().openConversation({ kind: "code", roleId: "c", sessionId: "s" });
    expect(useAppStore.getState().sideOpen).toBe(false);
  });

  // RB2 (replaces "mode switch applies that mode's saved widths"): the right panel takes the selected
  // object's saved width; the one left column keeps its own width.
  it("selecting a Bot applies the Bot panel width and keeps the column width", () => {
    saveLayout("code", { side: 300 });
    saveLayout("bot", { side: 230, bench: 420 });
    useAppStore.setState({ mode: "code" });
    useAppStore.getState().openConversation({ kind: "bot", botId: "b1" });
    expect(root.style.getPropertyValue("--side-w")).toBe("300px");
    expect(root.style.getPropertyValue("--bench-w")).toBe("420px");
  });

  it("the top-bar toggle is present on desktop and reflects state", () => {
    useAppStore.setState({ mode: "code", sideOpen: true, sides: { code: true, bot: true } });
    render(<TopBar />);
    const btn = document.getElementById("crane-nav-trigger")!;
    expect(btn).toHaveClass("crane-nav-toggle-below");
    expect(screen.getAllByRole("button", { name: "隐藏侧栏" })).toHaveLength(1);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(btn);
    expect(useAppStore.getState().sideOpen).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.getAttribute("aria-label")).toBe("显示侧栏");
  });
});
