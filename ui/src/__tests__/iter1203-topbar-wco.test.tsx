/**
 * 云栖台 iteration (2026-12-03) — user image 1: the top-right controls sit under the desktop window buttons.
 *
 * Electron's titleBarOverlay (≈138 DIP of min/max/close) is drawn over the bar on win32 AND linux. Before this round
 * only win32 got the reserve class, and the layered `.crane-topbar-windows{padding-right:140px}` (tokens.css) lost to
 * the unlayered `:root:not(#\#) .crane-topbar{padding-inline:…}` (system.css), so the real right padding was 24px and
 * 「搜索与命令」/「切换右侧工作台抽屉」 sat under the overlay. Layout itself is checked by the Playwright probe
 * (shots/after/_report-topbar.json); here we pin the class wiring and the cascade order.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { TopBar } from "../components/TopBar.tsx";

const stylesDir = resolve(__dirname, "../styles");
const systemCss = readFileSync(resolve(stylesDir, "system.css"), "utf8");
const tokensCss = readFileSync(resolve(stylesDir, "tokens.css"), "utf8");

afterEach(() => { cleanup(); delete (window as any).CraneDesktop; });

const header = () => document.querySelector("header.crane-topbar") as HTMLElement;

describe("iter-1203 top bar reserves the window-controls overlay", () => {
  for (const platform of ["win32", "linux"]) {
    it(`desktop ${platform} gets the unlayered reserve class`, () => {
      (window as any).CraneDesktop = { isDesktopApp: true, platform };
      render(<TopBar />);
      expect(header().classList.contains("crane-topbar-wco")).toBe(true);
      expect(header().dataset.wcoPlatform).toBe(platform);
    });
  }
  for (const [name, desktop] of [["web", undefined], ["macOS", { isDesktopApp: true, platform: "darwin" }]] as const) {
    it(`${name} has no overlay and no reserve`, () => {
      if (desktop) (window as any).CraneDesktop = desktop;
      render(<TopBar />);
      expect(header().classList.contains("crane-topbar-wco")).toBe(false);
    });
  }

  it("the reserve rule is unlayered, outweighs the padding-inline rule and comes after it", () => {
    const padInline = systemCss.indexOf(":root:not(#\\#) .crane-topbar { padding-inline: var(--cr-sp-4); }");
    const reserve = systemCss.indexOf(":root:not(#\\#) .crane-topbar.crane-topbar-wco {");
    expect(padInline).toBeGreaterThan(-1);
    expect(reserve).toBeGreaterThan(padInline);
    // system.css has no @layer blocks, so the rule is unlayered.
    expect(systemCss).not.toMatch(/@layer\s+[\w-]*\s*\{/);
    const body = systemCss.slice(reserve, systemCss.indexOf("}", reserve));
    expect(body).toMatch(/padding-right:\s*max\(152px,\s*calc\(100vw - env\(titlebar-area-x, 0px\) - env\(titlebar-area-width, 100vw\) \+ 14px\)\)/);
  });

  it("the old layered win32-only reserve is gone", () => {
    expect(tokensCss).not.toContain(".crane-topbar-windows");
    expect(systemCss).not.toContain(".crane-topbar-windows");
  });
});
