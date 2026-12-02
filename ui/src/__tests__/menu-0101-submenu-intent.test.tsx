import React, { useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_CASCADE_QUERY, Menu, MenuItem, SUBMENU_CLOSE_DELAY, SUBMENU_OPEN_DELAY, SUBMENU_TRIANGLE_GRACE, Submenu } from "../components/ui/Menu.tsx";

/*
 * 0.10.1 icons round, spec §5 多级菜单: open delay, close delay, safe triangle — and the cases the first version
 * missed: a pointer resting inside the triangle, two sibling submenus, a keyboard-opened submenu taken over by the
 * mouse, a finger lifting off the panel, and a second level.
 */

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const desktop = () => vi.stubGlobal("matchMedia", (query: string) => ({
  matches: query === DESKTOP_CASCADE_QUERY, media: query, addEventListener() {}, removeEventListener() {},
}));
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON() {} }) as DOMRect;
const pointer = (type: string, target: Element | Document, init: { clientX?: number; clientY?: number } = {}, pointerType = "mouse") => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  act(() => { target.dispatchEvent(event); });
};
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const panel = (name: string) => screen.queryByRole("menu", { name });

function Host({ nested = false }: { nested?: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={trigger} type="button">操作</button>
    <Menu open onClose={() => {}} triggerRef={trigger} label="操作菜单" autoFocus={false}>
      <Submenu label="移到">
        <MenuItem>项目 A</MenuItem>
        {nested && <Submenu label="更多项目"><MenuItem>项目 C</MenuItem></Submenu>}
      </Submenu>
      <Submenu label="分享到"><MenuItem>链接</MenuItem></Submenu>
      <MenuItem>重命名</MenuItem>
    </Menu>
  </>;
}

/** Opens 「移到」 by hover and lays out: 移到 (0,30)–(120,50), 分享到 (0,50)–(120,70), its panel (150,30)–(350,130). */
function openMoveByHover() {
  const move = screen.getByRole("menuitem", { name: "移到" });
  const share = screen.getByRole("menuitem", { name: "分享到" });
  vi.spyOn(move, "getBoundingClientRect").mockReturnValue(rect(0, 30, 120, 20));
  vi.spyOn(share, "getBoundingClientRect").mockReturnValue(rect(0, 50, 120, 20));
  pointer("pointerover", move, { clientX: 100, clientY: 40 });
  wait(SUBMENU_OPEN_DELAY);
  vi.spyOn(panel("移到")!, "getBoundingClientRect").mockReturnValue(rect(150, 30, 200, 100));
  pointer("pointermove", move, { clientX: 110, clientY: 40 });
  return { move, share };
}

describe("Submenu pointer intent", () => {
  it(`a pointer that stops inside the safe triangle closes the submenu after ${SUBMENU_TRIANGLE_GRACE} ms`, () => {
    vi.useFakeTimers();
    desktop();
    render(<Host />);
    const { move } = openMoveByHover();
    pointer("pointerout", move, { clientX: 120, clientY: 42 });
    pointer("pointermove", document.body, { clientX: 130, clientY: 60 }); // inside the corridor, then rests
    wait(SUBMENU_TRIANGLE_GRACE - 1);
    expect(panel("移到")).toBeInTheDocument();
    pointer("pointermove", document.body, { clientX: 140, clientY: 62 }); // still travelling: the grace restarts
    wait(SUBMENU_TRIANGLE_GRACE - 1);
    expect(panel("移到")).toBeInTheDocument();
    wait(1);
    expect(panel("移到")).toBeNull();
  });

  it("only one submenu per level is open: hovering a sibling outside the triangle swaps them", () => {
    vi.useFakeTimers();
    desktop();
    render(<Host />);
    const { move, share } = openMoveByHover();
    pointer("pointermove", move, { clientX: 50, clientY: 40 });
    pointer("pointerout", move, { clientX: 50, clientY: 50 }); // straight down: away from the panel
    pointer("pointerover", share, { clientX: 50, clientY: 60 });
    pointer("pointermove", share, { clientX: 50, clientY: 60 });
    wait(SUBMENU_OPEN_DELAY);
    expect(panel("分享到")).toBeInTheDocument();
    expect(panel("移到")).toBeNull();
    expect(move).toHaveAttribute("aria-expanded", "false");
  });

  it("a sibling crossed on the way to the open panel waits; it opens only once the pointer settles on it", () => {
    vi.useFakeTimers();
    desktop();
    render(<Host />);
    const { move, share } = openMoveByHover();
    pointer("pointerout", move, { clientX: 112, clientY: 48 });
    pointer("pointerover", share, { clientX: 118, clientY: 55 }); // 分享到 lies inside 移到's triangle here
    pointer("pointermove", share, { clientX: 118, clientY: 55 });
    wait(SUBMENU_OPEN_DELAY * 2);
    expect(panel("移到")).toBeInTheDocument();
    expect(panel("分享到")).toBeNull();
    wait(SUBMENU_TRIANGLE_GRACE);
    expect(panel("移到")).toBeNull();
    wait(SUBMENU_OPEN_DELAY);
    expect(panel("分享到")).toBeInTheDocument();
  });

  it("a keyboard-opened submenu follows the mouse once the mouse takes over", () => {
    vi.useFakeTimers();
    desktop();
    render(<Host />);
    const move = screen.getByRole("menuitem", { name: "移到" });
    fireEvent.keyDown(move, { key: "ArrowRight" });
    expect(panel("移到")).toBeInTheDocument();
    pointer("pointermove", document.body, { clientX: 5, clientY: 500 });
    wait(SUBMENU_CLOSE_DELAY * 2);
    expect(panel("移到")).toBeInTheDocument(); // a keyboard user's stray mouse does not close it
    pointer("pointerover", move, { clientX: 100, clientY: 40 });
    pointer("pointerout", move, { clientX: 5, clientY: 500 });
    wait(SUBMENU_CLOSE_DELAY);
    expect(panel("移到")).toBeNull();
  });

  it("a finger lifting off the panel (touch on a fine-pointer screen) does not close it", () => {
    vi.useFakeTimers();
    desktop();
    render(<Host />);
    const move = screen.getByRole("menuitem", { name: "移到" });
    fireEvent.click(move, { detail: 1 });
    const sub = panel("移到")!;
    pointer("pointerover", sub, {}, "touch");
    pointer("pointerout", sub, {}, "touch");
    wait(SUBMENU_CLOSE_DELAY * 2);
    expect(panel("移到")).toBeInTheDocument();
    pointer("pointerout", sub, { clientX: 5, clientY: 500 }); // the mouse leaving still closes it
    wait(SUBMENU_CLOSE_DELAY);
    expect(panel("移到")).toBeNull();
  });

  it("a second level opens beside the first and keeps it open while the pointer is inside it", () => {
    vi.useFakeTimers();
    desktop();
    render(<Host nested />);
    openMoveByHover();
    const more = screen.getByRole("menuitem", { name: "更多项目" });
    pointer("pointerover", more, { clientX: 200, clientY: 60 });
    wait(SUBMENU_OPEN_DELAY);
    const inner = panel("更多项目")!;
    expect(inner).toBeInTheDocument();
    pointer("pointermove", inner, { clientX: 400, clientY: 60 });
    wait(SUBMENU_CLOSE_DELAY * 2);
    expect(panel("移到")).toBeInTheDocument();
    expect(panel("更多项目")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "项目 C" }), { key: "ArrowLeft" });
    expect(panel("更多项目")).toBeNull();
    expect(panel("移到")).toBeInTheDocument();
  });
});
