import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BotAppearanceModal } from "../features/bot-appearance/BotAppearanceModal.tsx";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { AVATAR_SHAPES } from "../lib/bot-appearance.ts";
import { bodyFit, distanceToOutline, ellipseSamples, insideShape, pupilEnvelope, renderedEyes } from "./avatar-svg-geometry.ts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function renderPicker(currentColor: string | null, currentShape = "triangle") {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <BotAppearanceModal open onClose={() => {}} seed="grok-1" botName="Grok" currentAvatar=""
      currentShape={currentShape} currentColor={currentColor} onSave={onSave} />,
  );
  return onSave;
}

describe("R17.7 r8 · appearance picker keeps a custom hex colour", () => {
  it("shows the stored hex as a selected custom swatch and no palette swatch is selected", () => {
    renderPicker("#f97316");
    const custom = screen.getByRole("button", { name: "使用自定义颜色 #f97316" });
    expect(custom).toHaveAttribute("aria-pressed", "true");
    const palette = screen.getByLabelText("Bot 配色方案");
    const pressedPalette = [...palette.querySelectorAll('button[aria-pressed="true"]')].filter((b) => !b.hasAttribute("data-custom-swatch"));
    expect(pressedPalette).toHaveLength(0);
  });

  it("changing only the shape preserves the hex: no avatarColor, no palette id encoded into avatar", async () => {
    const onSave = renderPicker("#f97316");
    fireEvent.click(screen.getByLabelText("选择造型 心形"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const patch = onSave.mock.calls[0][0];
    expect(patch).toEqual({ avatar: null, avatarShape: "heart" });
    expect(patch).not.toHaveProperty("avatarColor");
    expect(screen.getByRole("button", { name: "使用自定义颜色 #f97316" })).toHaveAttribute("aria-pressed", "true");
  });

  it("clicking the current shape is a no-op (no save)", async () => {
    const onSave = renderPicker("#ec4899", "heart");
    fireEvent.click(screen.getByLabelText("选择造型 心形"));
    await new Promise((r) => setTimeout(r, 20));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("only an explicit palette pick replaces the hex, and the custom swatch can restore it", async () => {
    const onSave = renderPicker("#f97316");
    fireEvent.click(screen.getByLabelText("选择颜色 蓝"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toHaveProperty("avatarColor");
    expect(onSave.mock.calls[0][0].avatarColor).not.toBe("#f97316");
    fireEvent.click(screen.getByRole("button", { name: "使用自定义颜色 #f97316" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1][0]).toEqual({ avatar: null, avatarShape: "triangle", avatarColor: "#f97316" });
  });

  it("palette colours behave as before: shape change keeps the palette id in the spec without sending a colour", async () => {
    const onSave = renderPicker("violet", "blob");
    expect(screen.queryByRole("button", { name: /使用自定义颜色/ })).toBeNull();
    fireEvent.click(screen.getByLabelText("选择造型 星星"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toEqual({ avatar: "crane:star:violet", avatarShape: "star" });
  });
});

// R1-13: was the Canvas mark's eyeEdgeMarginFor(css, dpr) floor. The SVG avatar scales one fixed layout, so the
// same promise is checked on it directly: at ≤32 CSS px every eye keeps ≥1.25 device px of body around it, including
// the farthest the engine moves the pupils (pupilEnvelope(), measured from the engine: about ±2.8 × −1.4…+1.9
// view-box units), and the margin grows with size.
describe("R17.7 r8 · small avatar eye margin floor", () => {
  it("keeps ≥1.25 device px between eye and edge at ≤32 CSS px, proportional margin above", () => {
    const minGapUnits: Record<string, number> = {};
    const env = pupilEnvelope();
    expect(env.x).toBeGreaterThan(1.5);
    for (const shape of AVATAR_SHAPES) {
      const { container, unmount } = render(<CraneBotAvatar seed="margin" shape={shape} size={16} still />);
      let gap = Infinity;
      for (const e of renderedEyes(container)) {
        for (const dx of [-env.x, 0, env.x]) for (const dy of [env.yMin, 0, env.yMax]) {
          for (const [x, y] of ellipseSamples(e.cx + dx, e.cy + dy, e.rx, e.ry, 0, 24)) {
            expect(insideShape(shape, x, y), shape).toBe(true);
            gap = Math.min(gap, distanceToOutline(shape, x, y) * bodyFit(shape));
          }
        }
      }
      minGapUnits[shape] = gap;
      unmount();
    }
    for (const css of [16, 20, 24, 28, 32]) {
      for (const dpr of [1, 1.25, 1.5, 2]) {
        for (const [shape, units] of Object.entries(minGapUnits)) {
          expect((units / 100) * css * dpr, `${shape}@${css}px×${dpr}`).toBeGreaterThanOrEqual(1.25);
        }
      }
    }
    // The layout scales with the avatar, so a 128 px mark on a 2× screen has ≥4× the small-size floor.
    expect((Math.min(...Object.values(minGapUnits)) / 100) * 128 * 2).toBeGreaterThanOrEqual(1.25 * 4);
  }, 30_000);
});
