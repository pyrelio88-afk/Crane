import React, { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Popover } from "../components/ui/Popover.tsx";
import { DESKTOP_CASCADE_QUERY, Menu, MenuItem, MenuSeparator, SUBMENU_CLOSE_DELAY, SUBMENU_OPEN_DELAY, Submenu, isInSubmenuTriangle } from "../components/ui/Menu.tsx";
import { Dialog } from "../components/ui/Dialog.tsx";
import { useSheet } from "../components/ui/Sheet.ts";
import { openLayerCount } from "../components/ui/layer.ts";
import { useAppStore } from "../store/app-store.ts";

/*
 * R2b-1 (ADR-0009): the overlay primitives' own contract — keyboard, focus, aria, the layer stack, the submenu open /
 * close delays and safe triangle, the native-view occlusion count. Call sites are covered by their own suites.
 */

const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))); });
const media = (matches: (query: string) => boolean) => vi.stubGlobal("matchMedia", (query: string) => ({
  matches: matches(query), media: query, addEventListener() {}, removeEventListener() {},
}));
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON() {} }) as DOMRect;
const pointer = (type: string, target: Element | Document, init: { clientX?: number; clientY?: number } = {}) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  act(() => { target.dispatchEvent(event); });
};

beforeEach(() => { useAppStore.setState({ openOverlayCount: 0 }); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function PopoverHost({ nested = false, initialFocus }: { nested?: boolean; initialFocus?: "first" | "self" | "none" }) {
  const [open, setOpen] = useState(false);
  const [inner, setInner] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const innerTrigger = useRef<HTMLButtonElement>(null);
  return <div>
    <button ref={trigger} type="button" onClick={() => setOpen((v) => !v)}>打开</button>
    <span>外面</span>
    <Popover open={open} onClose={() => setOpen(false)} triggerRef={trigger} role="dialog" aria-label="外层" initialFocus={initialFocus}>
      <input aria-label="字段" />
      {nested && <>
        <button ref={innerTrigger} type="button" onClick={() => setInner(true)}>更多</button>
        <Popover open={inner} onClose={() => setInner(false)} triggerRef={innerTrigger} role="dialog" aria-label="内层">
          <button type="button">内层按钮</button>
        </Popover>
      </>}
    </Popover>
  </div>;
}

describe("Popover: dismissal, focus, layer stack, occlusion", () => {
  it("toggles from its trigger, closes on an outside press, and counts for the native-view occlusion guard", () => {
    render(<PopoverHost />);
    const trigger = screen.getByRole("button", { name: "打开" });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "外层" })).toHaveAttribute("data-popover");
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    expect(openLayerCount()).toBe(1);
    fireEvent.pointerDown(trigger); // the trigger's own press is not "outside": its click toggles
    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByLabelText("字段"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByText("外面"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useAppStore.getState().openOverlayCount).toBe(0);
    expect(openLayerCount()).toBe(0);
  });

  it("Esc closes only the top layer and hands focus back to that layer's trigger", () => {
    render(<PopoverHost nested />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    const more = screen.getByRole("button", { name: "更多" });
    fireEvent.click(more);
    screen.getByRole("button", { name: "内层按钮" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "内层" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "外层" })).toBeInTheDocument();
    expect(more).toHaveFocus();
    fireEvent.keyDown(more, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "打开" })).toHaveFocus();
  });

  it("an outside press closes nested layers from the top down; a press in the outer one closes only the inner", () => {
    render(<PopoverHost nested />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.pointerDown(screen.getByLabelText("字段"));
    expect(screen.queryByRole("dialog", { name: "内层" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "外层" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.pointerDown(screen.getByText("外面"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("initialFocus: first focusable or the panel itself; Esc during IME composition is left alone", () => {
    const { unmount } = render(<PopoverHost initialFocus="first" />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(screen.getByLabelText("字段")).toHaveFocus();
    fireEvent.keyDown(screen.getByLabelText("字段"), { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    unmount();
    render(<PopoverHost initialFocus="self" />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(screen.getByRole("dialog")).toHaveFocus();
    expect(screen.getByRole("dialog")).toHaveAttribute("tabindex", "-1");
  });

  it("placement: fixed next to the trigger, flipped above near the bottom edge, or at a pointer point", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return (this as HTMLElement).tagName === "BUTTON" ? rect(700, 560, 24, 24) : rect(0, 0, 0, 0);
    });
    function Host({ at }: { at?: { x: number; y: number } }) {
      const trigger = useRef<HTMLButtonElement>(null);
      return <><button ref={trigger} type="button">t</button>
        <Popover open onClose={() => {}} triggerRef={trigger} placement={{ align: "end", at }} aria-label="p">x</Popover></>;
    }
    const { rerender } = render(<Host />);
    const panel = screen.getByLabelText("p");
    expect(panel).toHaveAttribute("data-floating", "fixed");
    expect(panel.style.position).toBe("fixed");
    expect(panel.style.left).toBe(`${724 - 200}px`);
    expect(panel.style.top).toBe(`${560 - 4 - 100}px`);
    expect(panel.dataset.flipY).toBe("true");
    rerender(<Host at={{ x: 100, y: 50 }} />);
    expect(panel.style.left).toBe("100px");
    expect(panel.style.top).toBe("52px");
  });
});

function MenuHost({ onPick = () => {}, onClose }: { onPick?: (what: string) => void; onClose?: (reason: string) => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div>
    <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>操作</button>
    <Menu open={open} onClose={(reason) => { onClose?.(reason); setOpen(false); }} triggerRef={trigger} label="操作菜单">
      <MenuItem onClick={() => onPick("rename")}>重命名</MenuItem>
      <MenuItem disabled>不可用</MenuItem>
      <MenuSeparator />
      <Submenu label="移到">
        <MenuItem onClick={() => onPick("a")}>项目 A</MenuItem>
        <MenuItem onClick={() => onPick("b")}>项目 B</MenuItem>
      </Submenu>
      <MenuItem role="menuitemradio" aria-checked="true" onClick={() => onPick("pin")}>置顶</MenuItem>
    </Menu>
  </div>;
}

describe("Menu: aria, roving focus, keys", () => {
  it("is a labelled role=menu whose items are out of the tab order except the focused one (roving)", () => {
    render(<MenuHost />);
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    const menu = screen.getByRole("menu", { name: "操作菜单" });
    const items = screen.getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["重命名", "不可用", "移到"]);
    expect(screen.getByRole("separator")).toBeInTheDocument();
    expect(items[0]).toHaveFocus();
    expect(items[0]).toHaveAttribute("tabindex", "0");
    expect(items[2]).toHaveAttribute("tabindex", "-1");
    expect(items[2]).toHaveAttribute("aria-haspopup", "menu");
    expect(items[2]).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(items[2]).toHaveFocus(); // the disabled item is skipped
    expect(items[2]).toHaveAttribute("tabindex", "0");
    expect(items[0]).toHaveAttribute("tabindex", "-1");
    expect(menu).toContainElement(document.activeElement as HTMLElement);
  });

  it("↑/↓ wrap, Home/End jump; menuitemradio is part of the order", () => {
    render(<MenuHost />);
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    const radio = screen.getByRole("menuitemradio", { name: "置顶" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(radio).toHaveFocus();
    fireEvent.keyDown(radio, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(radio).toHaveFocus();
    fireEvent.keyDown(radio, { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveFocus();
  });

  it("choosing an item runs it, closes the menu and returns focus to the trigger", async () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    render(<MenuHost onPick={onPick} onClose={onClose} />);
    const trigger = screen.getByRole("button", { name: "操作" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    expect(onPick).toHaveBeenCalledWith("rename");
    expect(onClose).toHaveBeenCalledWith("select");
    expect(screen.queryByRole("menu")).toBeNull();
    await frame();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("Esc closes and refocuses the trigger; Tab closes", () => {
    const onClose = vi.fn();
    render(<MenuHost onClose={onClose} />);
    const trigger = screen.getByRole("button", { name: "操作" });
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onClose).toHaveBeenLastCalledWith("escape");
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(onClose).toHaveBeenLastCalledWith("tab");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("Submenu: keyboard, open / close delays, safe triangle", () => {
  it("→ opens it and focuses its first item, ← closes it back to its trigger, Esc closes only the submenu", () => {
    media((query) => query === DESKTOP_CASCADE_QUERY);
    render(<MenuHost />);
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    const sub = screen.getByRole("menuitem", { name: "移到" });
    sub.focus();
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    const panel = screen.getByRole("menu", { name: "移到" });
    expect(sub).toHaveAttribute("aria-expanded", "true");
    expect(sub).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("data-desktop", "true");
    expect(screen.getByRole("menuitem", { name: "项目 A" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "项目 B" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "项目 A" })).toHaveFocus(); // the submenu roves on its own items only
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "移到" })).toBeNull();
    expect(sub).toHaveFocus();
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "移到" })).toBeNull();
    expect(screen.getByRole("menu", { name: "操作菜单" })).toBeInTheDocument();
    expect(sub).toHaveFocus();
  });

  it("an item chosen in the submenu closes the whole menu", () => {
    const onPick = vi.fn();
    media((query) => query === DESKTOP_CASCADE_QUERY);
    render(<MenuHost onPick={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "移到" }), { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("menuitem", { name: "项目 B" }));
    expect(onPick).toHaveBeenCalledWith("b");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it(`opens ${SUBMENU_OPEN_DELAY} ms after the pointer rests on it, and closes ${SUBMENU_CLOSE_DELAY} ms after it leaves`, () => {
    vi.useFakeTimers();
    media((query) => query === DESKTOP_CASCADE_QUERY);
    render(<MenuHost />);
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    const sub = screen.getByRole("menuitem", { name: "移到" });
    pointer("pointerover", sub, { clientX: 50, clientY: 100 });
    act(() => { vi.advanceTimersByTime(SUBMENU_OPEN_DELAY - 1); });
    expect(screen.queryByRole("menu", { name: "移到" })).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole("menu", { name: "移到" })).toBeInTheDocument();
    pointer("pointermove", document.body, { clientX: 5, clientY: 500 }); // far away, outside the triangle
    act(() => { vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY - 1); });
    expect(screen.getByRole("menu", { name: "移到" })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole("menu", { name: "移到" })).toBeNull();
  });

  it("holds open while the pointer travels through the safe triangle toward the submenu", () => {
    vi.useFakeTimers();
    media((query) => query === DESKTOP_CASCADE_QUERY);
    render(<MenuHost />);
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    const sub = screen.getByRole("menuitem", { name: "移到" });
    pointer("pointerover", sub, { clientX: 100, clientY: 40 });
    act(() => { vi.advanceTimersByTime(SUBMENU_OPEN_DELAY); });
    const panel = screen.getByRole("menu", { name: "移到" });
    vi.spyOn(sub, "getBoundingClientRect").mockReturnValue(rect(0, 30, 120, 20));
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(rect(150, 30, 200, 100));
    pointer("pointermove", sub, { clientX: 100, clientY: 40 });
    pointer("pointerout", sub, { clientX: 120, clientY: 42 }); // leaves the trigger heading right
    pointer("pointermove", document.body, { clientX: 130, clientY: 82 }); // inside the corridor (rect-free gap)
    act(() => { vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY * 2); });
    expect(screen.getByRole("menu", { name: "移到" })).toBeInTheDocument();
    pointer("pointermove", document.body, { clientX: 130, clientY: 140 }); // drifts out of the corridor
    act(() => { vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY); });
    expect(screen.queryByRole("menu", { name: "移到" })).toBeNull();
  });

  it("the triangle test itself: both directions, rejects outward motion", () => {
    const origin = { x: 100, y: 40 };
    expect(isInSubmenuTriangle({ x: 130, y: 82 }, origin, { x: 150, top: 30, bottom: 130 })).toBe(true);
    expect(isInSubmenuTriangle({ x: 70, y: 82 }, origin, { x: 50, top: 30, bottom: 130 })).toBe(true);
    expect(isInSubmenuTriangle({ x: 160, y: 82 }, origin, { x: 150, top: 30, bottom: 130 })).toBe(false);
  });

  it("on touch / narrow screens it expands inline, or runs onCompactClick", () => {
    const onCompact = vi.fn();
    function Host() {
      const trigger = useRef<HTMLButtonElement>(null);
      return <><button ref={trigger} type="button">t</button>
        <Menu open onClose={() => {}} triggerRef={trigger} label="m">
          <Submenu label="内联"><MenuItem>子项</MenuItem></Submenu>
          <Submenu label="直达" onCompactClick={onCompact}><MenuItem>不出现</MenuItem></Submenu>
        </Menu></>;
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("menuitem", { name: "内联" }));
    expect(screen.getByRole("menu", { name: "内联" })).toHaveAttribute("data-desktop", "false");
    const direct = screen.getByRole("menuitem", { name: "直达" });
    expect(direct).not.toHaveAttribute("aria-haspopup");
    fireEvent.click(direct);
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu", { name: "直达" })).toBeNull();
  });
});

describe("Dialog: focus trap, focus return, modal layer", () => {
  function DialogHost({ track = false }: { track?: boolean }) {
    const [open, setOpen] = useState(false);
    const [pop, setPop] = useState(false);
    const popTrigger = useRef<HTMLButtonElement>(null);
    return <>
      <button type="button" onClick={() => setOpen(true)}>打开对话框</button>
      <Dialog open={open} onClose={() => setOpen(false)} title="确认" trackOverlay={track}>
        <button ref={popTrigger} type="button" onClick={() => setPop(true)}>选项</button>
        <Popover open={pop} onClose={() => setPop(false)} triggerRef={popTrigger} aria-label="选项面板"><span>面板</span></Popover>
        <button type="button">确定</button>
      </Dialog>
    </>;
  }

  it("leaves a file picker's cancel alone but still handles the dialog's own cancel", () => {
    const close = vi.fn();
    const fileCanceled = vi.fn();
    render(<Dialog open title="导入主题" onClose={close}>
      <button type="button">导入</button>
      <input type="file" aria-label="主题" />
    </Dialog>);
    const trigger = screen.getByRole("button", { name: "导入" });
    trigger.focus();
    const picker = screen.getByLabelText("主题");
    picker.addEventListener("cancel", fileCanceled);
    fireEvent(picker, new Event("cancel", { bubbles: true }));
    expect(fileCanceled).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
    const escape = new Event("cancel", { cancelable: true });
    fireEvent(screen.getByRole("dialog"), escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("Tab and Shift+Tab wrap inside the dialog", () => {
    render(<DialogHost />);
    fireEvent.click(screen.getByRole("button", { name: "打开对话框" }));
    const close = screen.getByRole("button", { name: "关闭弹窗" });
    const ok = screen.getByRole("button", { name: "确定" });
    ok.focus();
    fireEvent.keyDown(ok, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(ok).toHaveFocus();
  });

  it("closing hands focus back to what opened it", async () => {
    render(<DialogHost />);
    const opener = screen.getByRole("button", { name: "打开对话框" });
    opener.focus();
    fireEvent.click(opener);
    screen.getByRole("button", { name: "确定" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("is a modal layer: a popover inside takes the first Esc and the clicks elsewhere in the dialog; trackOverlay counts it", () => {
    render(<DialogHost track />);
    fireEvent.click(screen.getByRole("button", { name: "打开对话框" }));
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "选项" }));
    expect(useAppStore.getState().openOverlayCount).toBe(2);
    fireEvent.keyDown(screen.getByText("面板"), { key: "Escape" });
    expect(screen.queryByLabelText("选项面板")).toBeNull();
    expect(screen.getByRole("dialog", { name: "确认" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选项" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "确定" }));
    expect(screen.queryByLabelText("选项面板")).toBeNull();
    expect(screen.getByRole("dialog", { name: "确认" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    expect(useAppStore.getState().openOverlayCount).toBe(0);
  });
});

describe("Sheet: modal drawer only where the query matches", () => {
  function SheetHost({ query = "(max-width: 760px)" }: { query?: string }) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLElement>(null);
    const { mounted, openAttr, sheetProps, modal } = useSheet({ open, modalWhen: query, panelRef: ref, triggerId: "drawer-trigger", onClose: () => setOpen(false) });
    return <>
      <button id="drawer-trigger" type="button" onClick={() => setOpen(true)}>侧栏</button>
      <main className="crane-main"><button type="button">主区</button></main>
      {mounted && <aside ref={ref} aria-label="抽屉" data-open={openAttr} data-modal={modal} {...sheetProps}>
        <button type="button">抽屉按钮</button>
        <div role="listbox" aria-label="列表" tabIndex={0}>选项</div>
      </aside>}
    </>;
  }

  it("narrow: a modal dialog with inert background and occlusion; a listbox keeps its own Esc; Esc closes and refocuses", async () => {
    media((query) => query === "(max-width: 760px)");
    render(<SheetHost />);
    const trigger = screen.getByRole("button", { name: "侧栏" });
    trigger.focus();
    fireEvent.click(trigger);
    const sheet = screen.getByRole("dialog", { name: "抽屉" });
    expect(sheet).toHaveAttribute("aria-modal", "true");
    expect(sheet).toHaveAttribute("tabindex", "-1");
    expect((document.querySelector(".crane-main") as HTMLElement).inert).toBe(true);
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    await frame();
    expect(screen.getByRole("button", { name: "抽屉按钮" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "抽屉" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "抽屉按钮" }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((document.querySelector(".crane-main") as HTMLElement).inert).toBe(false);
    expect(useAppStore.getState().openOverlayCount).toBe(0);
    await act(async () => { await Promise.resolve(); });
    expect(trigger).toHaveFocus();
  });

  it("wide: a docked pane — no dialog role, no inert, no occlusion, no layer", () => {
    media((query) => query.includes("prefers-reduced-motion"));
    render(<SheetHost />);
    fireEvent.click(screen.getByRole("button", { name: "侧栏" }));
    const pane = screen.getByRole("complementary", { name: "抽屉" });
    expect(pane).not.toHaveAttribute("role");
    expect(pane).toHaveAttribute("data-modal", "false");
    expect(pane).toHaveAttribute("data-open", "true");
    expect((document.querySelector(".crane-main") as HTMLElement).inert).toBeFalsy();
    expect(useAppStore.getState().openOverlayCount).toBe(0);
    expect(openLayerCount()).toBe(0);
  });
});
