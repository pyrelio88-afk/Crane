import React, { useRef, useState } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "../components/ui/Dialog.tsx";
import { Popover } from "../components/ui/Popover.tsx";
import { useSheet } from "../components/ui/Sheet.ts";
import { isTopLayer } from "../components/ui/layer.ts";
import { Menu, MenuItem, Submenu } from "../components/ui/Menu.tsx";
import { InlineBanner } from "../components/InlineFeedback.tsx";
import { SettingsModal } from "../components/FlowDownKit.tsx";
import { useAppStore } from "../store/app-store.ts";

/*
 * R2b-1 review fixes (docs/reviews/R2b-1-review.md): M-1 (a dialog stacked on the narrow drawer keeps Tab /
 * Shift+Tab), S-1 (a placed popover follows its trigger when a column scrolls), S-2 (toasts stack above menus), and
 * the low-cost nits N-1..N-6.
 */

const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))); });
const media = (matches: (query: string) => boolean) => vi.stubGlobal("matchMedia", (query: string) => ({
  matches: matches(query), media: query, addEventListener() {}, removeEventListener() {},
}));
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON() {} }) as DOMRect;
/** Dispatches a cancelable Tab keydown on `target` the way the browser does; returns whether something prevented it. */
const tab = (target: Element, shiftKey = false) => {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event.defaultPrevented;
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function DrawerWithDialog({ menu = false }: { menu?: boolean }) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [pop, setPop] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const popTrigger = useRef<HTMLButtonElement>(null);
  const { mounted, sheetProps } = useSheet({ open, modalWhen: "(max-width: 760px)", panelRef: ref, triggerId: "drawer-trigger", onClose: () => setOpen(false) });
  return <>
    <button id="drawer-trigger" type="button" onClick={() => setOpen(true)}>侧栏</button>
    <main className="crane-main"><button type="button">主区</button></main>
    {mounted && <aside ref={ref} aria-label="抽屉" {...sheetProps}>
      <button type="button" onClick={() => setDialog(true)}>删除会话</button>
      {menu && <>
        <button ref={popTrigger} type="button" onClick={() => setPop(true)}>更多</button>
        <Popover open={pop} onClose={() => setPop(false)} triggerRef={popTrigger} role="dialog" aria-label="行菜单">
          <button type="button">菜单项</button>
        </Popover>
      </>}
      <button type="button">抽屉末项</button>
      <Dialog open={dialog} onClose={() => setDialog(false)} title="删除会话？">
        <input aria-label="原因" />
        <button type="button">取消</button>
        <button type="button">删除</button>
      </Dialog>
    </aside>}
  </>;
}

async function openDrawerThenDialog() {
  media((query) => query === "(max-width: 760px)");
  render(<DrawerWithDialog />);
  fireEvent.click(screen.getByRole("button", { name: "侧栏" }));
  await frame();
  fireEvent.click(screen.getByRole("button", { name: "删除会话" }));
  return screen.getByRole("dialog", { name: "删除会话？" });
}

describe("M-1: a dialog opened from the narrow drawer owns Tab", () => {
  it("Tab inside the dialog is not taken by the drawer's trap: no preventDefault, focus stays in the dialog", async () => {
    const dialog = await openDrawerThenDialog();
    const field = screen.getByRole("textbox", { name: "原因" });
    field.focus();
    expect(tab(field)).toBe(false);
    expect(field).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("Shift+Tab inside the dialog is not taken by the drawer either", async () => {
    const dialog = await openDrawerThenDialog();
    const cancel = screen.getByRole("button", { name: "取消" });
    cancel.focus();
    expect(tab(cancel, true)).toBe(false);
    expect(cancel).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("the dialog still wraps at its own ends (Tab on the last, Shift+Tab on the first)", async () => {
    await openDrawerThenDialog();
    const last = screen.getByRole("button", { name: "删除" });
    last.focus();
    expect(tab(last)).toBe(true);
    expect(screen.getByRole("button", { name: "关闭弹窗" })).toHaveFocus();
    expect(tab(screen.getByRole("button", { name: "关闭弹窗" }), true)).toBe(true);
    expect(last).toHaveFocus();
  });

  it("with no dialog on top the drawer keeps its own Tab wrap; a menu nested in the drawer leaves it on top", async () => {
    media((query) => query === "(max-width: 760px)");
    render(<DrawerWithDialog menu />);
    fireEvent.click(screen.getByRole("button", { name: "侧栏" }));
    await frame();
    const panel = screen.getByRole("dialog", { name: "抽屉" });
    const last = screen.getByRole("button", { name: "抽屉末项" });
    last.focus();
    expect(tab(last)).toBe(true);
    expect(screen.getByRole("button", { name: "删除会话" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    expect(screen.getByRole("dialog", { name: "行菜单" })).toBeInTheDocument();
    expect(isTopLayer(panel)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "删除会话" }));
    expect(isTopLayer(panel)).toBe(false);
  });
});

describe("S-1: a placed popover follows its trigger when a column scrolls", () => {
  function ScrollHost() {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return <div data-testid="column" style={{ overflow: "auto" }}>
      <button ref={trigger} type="button" onClick={() => setOpen(true)}>…</button>
      <Popover open={open} onClose={() => setOpen(false)} triggerRef={trigger} placement={{ align: "end" }} role="menu" aria-label="行菜单">
        <div data-testid="inner" style={{ overflow: "auto" }}><button type="button">重命名</button></div>
      </Popover>
    </div>;
  }

  it("re-places on a scroll anywhere outside it (capture phase); a scroll inside the menu itself leaves it alone", () => {
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 900);
    render(<ScrollHost />);
    const trigger = screen.getByRole("button", { name: "…" });
    let top = 200;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => rect(300, top, 24, 24));
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "行菜单" });
    expect(menu.style.top).toBe("228px");
    top = 120;
    act(() => { screen.getByTestId("column").dispatchEvent(new Event("scroll")); });
    expect(menu.style.top).toBe("148px");
    top = 60;
    act(() => { screen.getByTestId("inner").dispatchEvent(new Event("scroll")); });
    expect(menu.style.top).toBe("148px");
  });

  it("stops listening once closed", () => {
    render(<ScrollHost />);
    const trigger = screen.getByRole("button", { name: "…" });
    fireEvent.click(trigger);
    const remove = vi.spyOn(window, "removeEventListener");
    fireEvent.keyDown(screen.getByRole("menu", { name: "行菜单" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(remove.mock.calls.some(([type, , options]) => type === "scroll" && options === true)).toBe(true);
  });
});

describe("S-2: the toast stack sits above every floating menu, through tokens", () => {
  const styles = resolve(process.cwd(), "src/styles");
  const tokens = readFileSync(resolve(styles, "tokens.css"), "utf8");
  const overlay = readFileSync(resolve(process.cwd(), "src/components/ui/overlay.css"), "utf8");
  const token = (name: string) => Number(tokens.match(new RegExp(`--${name}:\\s*(\\d+)`))?.[1]);

  it("--z-toast > --z-floating > --z-dropdown, and the toast stack uses --z-toast (no hard-coded number)", () => {
    expect(token("z-toast")).toBeGreaterThan(token("z-floating"));
    expect(token("z-floating")).toBeGreaterThan(token("z-dropdown"));
    const toastRule = tokens.match(/\.crane-toast-stack\s*\{[^}]*\}/)?.[0] ?? "";
    expect(toastRule).toMatch(/z-index:\s*var\(--z-toast\)/);
    expect(overlay).toMatch(/\[data-floating="fixed"\][^}]*z-index:\s*var\(--z-floating\)/);
  });
});

describe("N-1 / N-2: Menu focus at its edges", () => {
  it("N-1: Tab inside a keyboard-opened submenu closes the whole menu (reason tab), not only the submenu", () => {
    media(() => false);
    const onClose = vi.fn();
    function Host() {
      const [open, setOpen] = useState(false);
      const trigger = useRef<HTMLButtonElement>(null);
      return <>
        <button ref={trigger} type="button" onClick={() => setOpen(true)}>操作</button>
        <Menu open={open} onClose={(reason) => { onClose(reason); setOpen(false); }} triggerRef={trigger} label="操作菜单">
          <MenuItem>重命名</MenuItem>
          <Submenu label="移到"><MenuItem>项目 A</MenuItem></Submenu>
        </Menu>
      </>;
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    const sub = screen.getByRole("menuitem", { name: "移到" });
    sub.focus();
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    expect(screen.getByRole("menuitem", { name: "项目 A" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onClose).toHaveBeenCalledWith("tab");
  });

  it("N-2: a menu without a trigger (a tab's context menu) hands focus back on Esc to what had it when it opened", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return <>
        <button type="button" onClick={() => setOpen(true)}>标签 A</button>
        {open && <Menu open onClose={() => setOpen(false)} label="标签菜单" placement={{ at: { x: 40, y: 40 } }}>
          <MenuItem>重命名</MenuItem>
        </Menu>}
      </>;
    }
    render(<Host />);
    const tabButton = screen.getByRole("button", { name: "标签 A" });
    tabButton.focus();
    fireEvent.click(tabButton);
    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "重命名" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(tabButton).toHaveFocus();
  });
});

describe("N-3 / N-4 / N-5: BU-08, BU-15, BU-05 edges", () => {
  it("N-3: a banner whose children are 0 (`{count && …}`) or only empty values falls back to the message", () => {
    const count = 0;
    const { rerender } = render(<InlineBanner tone="error" message="上游 500">{count && <span>{count} 条</span>}</InlineBanner>);
    expect(screen.getByRole("alert")).toHaveTextContent("上游 500");
    rerender(<InlineBanner tone="error" message="连接被拒绝">{[false, null]}</InlineBanner>);
    expect(screen.getByRole("alert")).toHaveTextContent("连接被拒绝");
    rerender(<InlineBanner tone="error" message="连接被拒绝">{[false, <span key="a">自定义</span>]}</InlineBanner>);
    expect(screen.getByRole("alert")).toHaveTextContent("自定义");
  });

  it("N-4: a saved language \"en\" (English not wired yet) loads as 简体中文, so 保存 never writes en back", async () => {
    const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(String(url).includes("/api/settings") ? { revision: 1, values: { language: "en" } } : {})));
    useAppStore.setState({ settingsOpen: true, language: "en" } as never);
    render(<SettingsModal />);
    const select = await screen.findByRole("combobox", { name: "界面语言" }) as HTMLSelectElement;
    await waitFor(() => expect(useAppStore.getState().language).toBe("zh-CN"));
    expect(select.value).toBe("zh-CN");
    expect((within(select).getByRole("option", { name: /English/ }) as HTMLOptionElement).disabled).toBe(true);
  });

  it("N-5: the project head that cannot fold (aria-disabled) shows no pointer cursor", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/sidebar/sidebar.css"), "utf8");
    expect(css).toMatch(/\.crane-sb-project-toggle\[aria-disabled="true"\]\s*\{[^}]*cursor:\s*default/);
  });
});
