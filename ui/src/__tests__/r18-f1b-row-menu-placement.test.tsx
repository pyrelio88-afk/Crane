import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { placePopover } from "../components/ui/place.ts";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { useAppStore } from "../store/app-store.ts";

const VP = { width: 1280, height: 800 };
const MENU = { width: 280, height: 160 };
const rect = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height });
const inside = (p: { left: number; top: number }, menu = MENU, vp = VP, m = 8) =>
  p.left >= m && p.top >= m && p.left + menu.width <= vp.width - m && p.top + menu.height <= vp.height - m;

describe("R18-F1b placePopover keeps the menu inside the viewport on all four edges", () => {
  it("left edge: a 「…」 at x≈240 in a 264px sidebar would put a right-aligned 280px menu at x=-8; it flips to start-aligned", () => {
    const p = placePopover(rect(228, 100, 24, 24), MENU, VP, { align: "end" });
    expect(p.left).toBe(228);
    expect(p.flippedX).toBe(true);
    expect(inside(p)).toBe(true);
  });
  it("right edge: a right-click near the right edge opens leftwards", () => {
    const p = placePopover(rect(1270, 100, 0, 0), MENU, VP, { align: "start" });
    expect(p.left).toBe(1270 - 280);
    expect(p.flippedX).toBe(true);
    expect(inside(p)).toBe(true);
  });
  it("bottom edge: flips above the anchor", () => {
    const p = placePopover(rect(600, 760, 24, 24), MENU, VP);
    expect(p.flippedY).toBe(true);
    expect(p.top).toBe(760 - 4 - 160);
    expect(inside(p)).toBe(true);
  });
  it("top edge: never above the margin, even when neither side fits", () => {
    const p = placePopover(rect(600, -50, 24, 24), { width: 280, height: 790 }, VP);
    expect(p.top).toBe(8);
  });
  it("narrow 420px window: a menu wider than both sides is clamped inside", () => {
    const vp = { width: 420, height: 700 };
    for (const x of [0, 150, 300, 419]) {
      const p = placePopover(rect(x, 100, 24, 24), MENU, vp);
      expect(inside(p, MENU, vp)).toBe(true);
    }
  });
  it("keeps the preferred side when it fits", () => {
    const p = placePopover(rect(900, 100, 24, 24), MENU, VP, { align: "end" });
    expect(p).toMatchObject({ left: 924 - 280, top: 128, flippedX: false, flippedY: false });
  });
});

const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const base = {
  projects: [], roles: [{ id: "c", name: "码匠" }], activeThreadKey: null, hasClosedThreads: false,
  onSelectThread: () => {}, onCloseThread: () => {}, onRestoreClosedThread: () => {}, onTogglePin: () => {}, onSnoozeThread: () => {},
  onCreateThread: async () => {}, onProjectCreated: () => {}, onRunScript: () => {}, onRenameThread: vi.fn(), onDeleteThread: vi.fn(),
} as any;
const threads = [{ key: "c/a", roleId: "c", sessionId: "a", title: "终端输出乱码", updated: Date.now(), running: false }] as any;

describe("R18-F1b row menu placement in the sidebar", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({ mode: "code" });
    vi.stubGlobal("fetch", vi.fn(async () => ok({ prs: [] })));
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { return this.getAttribute("role") === "menu" ? 280 : 24; });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.getAttribute("role") === "menu" ? 160 : 24; });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const el = this as HTMLElement;
      if (el.getAttribute("role") === "menu") {
        const left = parseFloat(el.style.left) || 0; const top = parseFloat(el.style.top) || 0;
        return { left, top, right: left + 280, bottom: top + 160, width: 280, height: 160, x: left, y: top, toJSON() {} } as DOMRect;
      }
      if (el.hasAttribute("data-row-menu-trigger")) return { left: 228, top: 760, right: 252, bottom: 784, width: 24, height: 24, x: 228, y: 760, toJSON() {} } as DOMRect;
      return { left: 0, top: 760, right: 264, bottom: 792, width: 264, height: 32, x: 0, y: 760, toJSON() {} } as DOMRect;
    });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("the 「…」 menu is fixed and clamped (no x=-8) and flips above near the bottom", () => {
    render(<ProjectSidebar {...base} threads={threads} />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 终端输出乱码" }));
    const menu = screen.getByRole("menu");
    expect(menu.style.position).toBe("fixed");
    expect(parseFloat(menu.style.left)).toBe(228);
    expect(parseFloat(menu.style.top)).toBe(760 - 4 - 160);
    expect(menu.dataset.flipX).toBe("true");
    expect(menu.dataset.flipY).toBe("true");
  });

  it("a right-click near the right/bottom corner stays inside the window", () => {
    render(<ProjectSidebar {...base} threads={threads} />);
    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/a"]')!, { clientX: 1275, clientY: 795 });
    const menu = screen.getByRole("menu");
    const left = parseFloat(menu.style.left); const top = parseFloat(menu.style.top);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left + 280).toBeLessThanOrEqual(1280 - 8);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top + 160).toBeLessThanOrEqual(800 - 8);
  });

  it("删除… is marked danger and the stylesheet colours it with the danger token", () => {
    render(<ProjectSidebar {...base} threads={threads} />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 终端输出乱码" }));
    const del = within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除…" });
    expect(del.getAttribute("data-danger")).toBe("true");
    const css = readFileSync(resolve(__dirname, "../styles/r177.css"), "utf8");
    expect(css).toMatch(/\.crane-pop-item\[data-danger="true"\]:not\(:disabled\)\s*\{\s*color:\s*var\(--r7-danger\);\s*\}/);
  });
});

describe("R18-F1b Esc inside a row menu in the narrow drawer", () => {
  // Review N-6: unstub here, so a failed assertion cannot leak the matchMedia stub into later cases.
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
  // R2b-1: both are real primitives now (useSheet + Menu on the shared layer stack), not a hand-made menu listener.
  it("the first Esc closes only the menu; the next Esc closes the drawer", async () => {
    const { useSheet } = await import("../components/ui/Sheet.ts");
    const { Menu, MenuItem } = await import("../components/ui/Menu.tsx");
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }));
    const onClose = vi.fn();
    function Drawer() {
      const ref = React.useRef<HTMLDivElement>(null);
      const [menu, setMenu] = React.useState(true);
      useSheet({ open: true, modalWhen: "(max-width: 760px)", panelRef: ref, onClose });
      return <div ref={ref}>{menu
        ? <Menu open onClose={() => setMenu(false)} label="行"><MenuItem>重命名</MenuItem></Menu>
        : <button>row</button>}</div>;
    }
    render(<Drawer />);
    expect(screen.getByRole("menuitem")).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("button", { name: "row" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
