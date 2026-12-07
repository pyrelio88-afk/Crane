import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { BotAppearanceModal } from "../features/bot-appearance/BotAppearanceModal.tsx";

const css = readFileSync(resolve(process.cwd(), "src/styles/r178.css"), "utf8");
afterEach(() => cleanup());

describe("R17.7 r8 · selection polish", () => {
  it("shape-cell focus ring is a flat offset outline, distinct from the selected state", () => {
    const focus = /\.crane-shape-cell:focus-visible\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(focus).toMatch(/outline:\s*2px solid var\(--cr-accent\)/);
    expect(focus).toMatch(/outline-offset:\s*2px/);
    expect(css).toMatch(/--r8-focus:\s*var\(--cr-accent\)/);
  });

  it("check badge hangs outside the cell corner instead of over the mark", () => {
    const badge = /\.crane-shape-cell\[aria-pressed="true"\]::after\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(badge).toMatch(/top:\s*-5px/);
    expect(badge).toMatch(/right:\s*-5px/);
    expect(badge).toMatch(/width:\s*14px/);
  });

  it("colour swatches use a flat offset outline + check with zero box-shadow", () => {
    render(<BotAppearanceModal open onClose={() => {}} seed="s" botName="b" currentShape="blob" currentColor="violet" onSave={() => {}} />);
    const swatches = [...screen.getByLabelText("Bot 配色方案").querySelectorAll("button")];
    expect(swatches.length).toBe(12); // iter-1203: 白 (the app icon's white felt crane) added after 黑
    for (const s of swatches) {
      expect(s.className).toContain("crane-swatch");
      expect(s.className).not.toMatch(/ring-2|ring-\[var\(--fg\)\]/);
    }
    const selected = swatches.filter((s) => s.getAttribute("aria-pressed") === "true");
    expect(selected).toHaveLength(1);
    expect(selected[0].querySelector("svg")).not.toBeNull();
    expect(css).toMatch(/\.crane-swatch\[aria-pressed="true"\][^{]*\{[^}]*outline:\s*2px solid var\(--cr-ink-1\)/);
  });
});
