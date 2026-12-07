// iter-1203 回归：暗色主题下 Bot 形象选择器的「黑」色块曾渲染成白色（取了 BOT_COLORS.black.dark = #FFFFFF，
// 那是暗色下头像的填充色，不是色块的身份色）。色块在两种主题下都应是黑色，暗色下另加浅色描边以便可见。
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { BotAppearanceModal } from "../features/bot-appearance/BotAppearanceModal.tsx";
import { botSwatchProps } from "../features/bot-appearance/avatar-image.ts";
import { BOT_COLORS } from "../lib/bot-appearance.ts";
import { useAppStore } from "../store/app-store.ts";

const css = readFileSync(resolve(process.cwd(), "src/styles/r178.css"), "utf8");
afterEach(() => { cleanup(); act(() => useAppStore.setState({ resolvedTheme: "light" })); });

function blackSwatch(): HTMLButtonElement {
  return screen.getByRole("button", { name: "选择颜色 黑" }) as HTMLButtonElement;
}

describe("iter-1203 · 黑 swatch in the dark theme", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`${theme}: the 黑 swatch is black and keeps a white check when selected`, () => {
      act(() => useAppStore.setState({ resolvedTheme: theme }));
      render(<BotAppearanceModal open onClose={() => {}} seed="s" botName="b" currentShape="blob" currentColor="black" onSave={() => {}} />);
      const sw = blackSwatch();
      expect(sw.style.backgroundColor).toBe("rgb(0, 0, 0)");
      expect(sw.getAttribute("data-swatch")).toBe("black");
      expect(sw.getAttribute("data-light")).toBeNull(); // check mark stays white on the black dot
      expect(sw.getAttribute("aria-pressed")).toBe("true");
    });
  }

  it("dark: other swatches still use their dark-theme tone", () => {
    act(() => useAppStore.setState({ resolvedTheme: "dark" }));
    render(<BotAppearanceModal open onClose={() => {}} seed="s" botName="b" currentShape="blob" currentColor="violet" onSave={() => {}} />);
    const blue = screen.getByRole("button", { name: "选择颜色 蓝" }) as HTMLButtonElement;
    const blueDark = BOT_COLORS.find((c) => c.id === "blue")!.dark;
    const probe = document.createElement("span");
    probe.style.backgroundColor = blueDark;
    expect(blue.style.backgroundColor).toBe(probe.style.backgroundColor);
    expect(blackSwatch().style.backgroundColor).toBe("rgb(0, 0, 0)");
  });

  it("botSwatchProps: 黑 is black in both themes; the avatar fill table is unchanged", () => {
    const black = BOT_COLORS.find((c) => c.id === "black")!;
    expect(botSwatchProps(black, true).style.backgroundColor).toBe(black.light);
    expect(botSwatchProps(black, false).style.backgroundColor).toBe(black.light);
    expect(black.light.toLowerCase()).toBe("#000000");
  });

  it("dark CSS gives the black swatch a light hairline so it reads on the dark panel", () => {
    const rule = /:root\[data-theme="dark"\] \.crane-swatch\[data-swatch="black"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const m = /border-color:\s*rgb\(255 255 255 \/ ([0-9.]+)\)/.exec(rule);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(0.4);
  });
});
