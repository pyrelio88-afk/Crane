/**
 * R1-27 (D-17): one theme source. The store's `resolvedTheme` is what every reader renders from (the old
 * `useResolvedTheme` hook with its own matchMedia is gone); lib/appearance.ts is the only module that asks the OS for
 * its colour scheme, and App feeds OS changes into `store.syncSystemTheme` through `watchSystemTheme`.
 */
import React from "react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { watchSystemTheme } from "../lib/appearance.ts";
import { useAppStore } from "../store/app-store.ts";

function stubSystemTheme(initialDark: boolean) {
  const state = { dark: initialDark };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", vi.fn((query: string) => {
    const scheme = query.includes("prefers-color-scheme: dark");
    return {
      get matches() { return scheme ? state.dark : false; },
      media: query,
      // Only colour-scheme subscriptions are counted (the avatar's reduced-motion query is unrelated).
      addEventListener: (_ev: string, fn: () => void) => { if (scheme) listeners.add(fn); },
      removeEventListener: (_ev: string, fn: () => void) => { if (scheme) listeners.delete(fn); },
    };
  }));
  return { listeners, flip(dark: boolean) { state.dark = dark; for (const fn of [...listeners]) fn(); } };
}

const avatar = () => <CraneBotAvatar seed="r1-27-theme" size={56} still />;
/** Rendered markup with React useId values normalised (each mount gets fresh ids). */
const html = (el: Element) => el.innerHTML.replace(/_r_\w+?_/g, "«id»");
function markupFor(theme: "light" | "dark") {
  act(() => useAppStore.getState().setTheme(theme, { persist: false }));
  const { container, unmount } = render(avatar());
  const out = html(container);
  unmount();
  return out;
}

describe("R1-27 theme single source", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    cleanup();
    act(() => useAppStore.getState().setTheme("light", { persist: false }));
    vi.unstubAllGlobals();
  });

  it("a mounted avatar re-renders from store.resolvedTheme when the theme is switched", () => {
    const light = markupFor("light");
    const dark = markupFor("dark");
    expect(dark).not.toBe(light);
    // The theme-dependent body fill (resolveBotFillHex(..., isDark)) is what differs.
    expect(/data-fill="([^"]+)"/.exec(dark)?.[1]).not.toBe(/data-fill="([^"]+)"/.exec(light)?.[1]);
    act(() => useAppStore.getState().setTheme("light", { persist: false }));
    const { container } = render(avatar());
    expect(html(container)).toBe(light);
    act(() => useAppStore.getState().setTheme("dark", { persist: false }));
    expect(useAppStore.getState().resolvedTheme).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(html(container)).toBe(dark);
    act(() => useAppStore.getState().setTheme("light", { persist: false }));
    expect(html(container)).toBe(light);
  });

  it("system mode: an OS change reaches readers only through watchSystemTheme → store.syncSystemTheme", () => {
    const light = markupFor("light");
    const dark = markupFor("dark");
    const os = stubSystemTheme(false);
    act(() => useAppStore.getState().setTheme("system", { persist: false }));
    expect(useAppStore.getState().resolvedTheme).toBe("light");
    const { container } = render(avatar());
    expect(html(container)).toBe(light);
    // The avatar does not subscribe to the OS itself any more: without the store being told, nothing changes.
    expect(os.listeners.size).toBe(0);
    const stop = watchSystemTheme(() => useAppStore.getState().syncSystemTheme());
    expect(os.listeners.size).toBe(1);
    act(() => os.flip(true));
    expect(useAppStore.getState().resolvedTheme).toBe("dark");
    expect(html(container)).toBe(dark);
    act(() => os.flip(false));
    expect(html(container)).toBe(light);
    stop();
    expect(os.listeners.size).toBe(0);
    // An explicit preference ignores the OS.
    act(() => useAppStore.getState().setTheme("dark", { persist: false }));
    act(() => os.flip(false));
    expect(useAppStore.getState().resolvedTheme).toBe("dark");
  });

  it("only lib/appearance.ts asks the OS for prefers-color-scheme", () => {
    const root = resolve(__dirname, "..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== "__tests__" && name !== "generated") walk(p); continue; }
        if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) && readFileSync(p, "utf8").includes("prefers-color-scheme")) hits.push(relative(root, p).replace(/\\/g, "/"));
      }
    };
    walk(root);
    expect(hits).toEqual(["lib/appearance.ts"]);
  });
});
