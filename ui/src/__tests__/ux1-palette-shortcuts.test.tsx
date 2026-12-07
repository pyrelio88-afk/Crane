import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPaletteModal, SettingsModal } from "../components/FlowDownKit.tsx";
import { paletteMatches } from "../components/palette-actions.ts";
import { SHORTCUTS, isShortcutSheetKey } from "../lib/shortcut-catalog.ts";
import { ADD_BOT_EVENT, NEW_THREAD_EVENT } from "../lib/nav-slots.ts";
import { useAppStore } from "../store/app-store.ts";

// UX batch 1 · 命令面板与快捷键：一处登记所有快捷键，命令面板能新建、能切侧栏、能用英文 / 多词搜，Ctrl+/ 打开速查。
beforeEach(() => {
  useAppStore.setState({ mode: "code", paletteOpen: false, settingsOpen: false, quotaOpen: false, botPoolOpen: false, settingsEntry: "appearance", openOverlayCount: 0, sideOpen: true });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function openPalette() {
  useAppStore.setState({ paletteOpen: true, openOverlayCount: 1 });
  render(<CommandPaletteModal />);
  return screen.getByRole("combobox");
}

describe("shortcut catalog", () => {
  it("lists every global shortcut once, including the ones the settings tab used to miss", () => {
    const keys = SHORTCUTS.map((s) => s.keys);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of ["Ctrl+K", "Ctrl+Shift+P", "Ctrl+N", "Ctrl+B", "Ctrl+I", "Ctrl+J", "Ctrl+U", "Ctrl+,", "Ctrl+/", "Ctrl+Shift+F", "Ctrl+[", "Ctrl+Shift+T"]) {
      expect(keys).toContain(k);
    }
  });

  it("recognises Ctrl+/ and ⌘/ by key or physical code", () => {
    expect(isShortcutSheetKey({ ctrlKey: true, metaKey: false, altKey: false, key: "/", code: "Slash" })).toBe(true);
    expect(isShortcutSheetKey({ ctrlKey: false, metaKey: true, altKey: false, key: "÷", code: "Slash" })).toBe(true);
    expect(isShortcutSheetKey({ ctrlKey: false, metaKey: false, altKey: false, key: "/", code: "Slash" })).toBe(false);
    expect(isShortcutSheetKey({ ctrlKey: true, metaKey: false, altKey: true, key: "/", code: "Slash" })).toBe(false);
  });

  it("the settings 快捷键 tab draws the catalog", () => {
    useAppStore.setState({ settingsOpen: true, settingsEntry: "shortcuts", openOverlayCount: 1 });
    render(<SettingsModal />);
    expect(screen.getByRole("tab", { name: "快捷键" })).toHaveAttribute("aria-selected", "true");
    for (const s of SHORTCUTS) expect(screen.getByText(s.label)).toBeInTheDocument();
  });
});

describe("command palette", () => {
  it("matches every word of the query against titles and aliases", () => {
    expect(paletteMatches({ title: "打开系统设置", keywords: "settings preferences" }, "打开 设置")).toBe(true);
    expect(paletteMatches({ title: "打开系统设置", keywords: "settings preferences" }, "SETTINGS")).toBe(true);
    expect(paletteMatches({ title: "打开系统设置", keywords: "settings preferences" }, "设置 终端")).toBe(false);
  });

  it("starts a new thread from an English query", () => {
    const onNew = vi.fn();
    window.addEventListener(NEW_THREAD_EVENT, onNew);
    const input = openPalette();
    fireEvent.change(input, { target: { value: "new" } });
    expect(screen.getByRole("option", { name: /新建会话/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    window.removeEventListener(NEW_THREAD_EVENT, onNew);
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().paletteOpen).toBe(false);
  });

  it("offers 添加 Bot, the sidebar toggle and the shortcut sheet", () => {
    const onBot = vi.fn();
    window.addEventListener(ADD_BOT_EVENT, onBot);
    openPalette();
    fireEvent.click(screen.getByRole("option", { name: /添加 Bot/ }));
    window.removeEventListener(ADD_BOT_EVENT, onBot);
    expect(onBot).toHaveBeenCalledTimes(1);
    cleanup();

    openPalette();
    fireEvent.click(screen.getByRole("option", { name: /显示或隐藏侧栏/ }));
    expect(useAppStore.getState().sideOpen).toBe(false);
    cleanup();

    openPalette();
    fireEvent.click(screen.getByRole("option", { name: /键盘快捷键/ }));
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(useAppStore.getState().settingsEntry).toBe("shortcuts");
  });

  it("moves the highlight back to the first match when the query narrows the list", () => {
    const input = openPalette();
    for (let i = 0; i < 4; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.change(input, { target: { value: "设置" } });
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("shows each action's shortcut from the catalog", async () => {
    openPalette();
    const settings = screen.getByRole("option", { name: /打开系统设置/ });
    expect(settings.querySelector("[aria-label='快捷键 Ctrl ,']")).not.toBeNull();
    await act(async () => {});
  });
});
