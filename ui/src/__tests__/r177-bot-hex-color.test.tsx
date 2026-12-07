import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { nearestBotColorId, normalizeBotHex, resolveBotColor, resolveBotFillHex } from "../lib/bot-appearance.ts";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { plushFilterId } from "../avatar/plushMaterial.ts";

describe("R17.7 r6 Bot configured hex colour (Grok #f97316)", () => {
  it("keeps an explicit hex as the painted fill and maps it to the nearest swatch for the picker", () => {
    expect(normalizeBotHex("#F97316")).toBe("#f97316");
    expect(normalizeBotHex("#abc")).toBe("#aabbcc");
    expect(normalizeBotHex("orange")).toBeNull();
    expect(nearestBotColorId("#f97316")).toBe("orange");
    expect(resolveBotColor("grok", "#f97316", "triangle")).toBe("orange");
    for (const seed of ["grok", "x", "another-seed"]) {
      expect(resolveBotFillHex(seed, "#f97316", "triangle", false)).toBe("#f97316");
      expect(resolveBotFillHex(seed, "#f97316", "triangle", true)).toBe("#f97316");
    }
    // Palette ids still go through the palette (black inverts in dark).
    expect(resolveBotFillHex("s", "black", "blob", true)).toBe("#FFFFFF");
  });

  // R1-13: the second (Canvas) renderer is deleted; the remaining SVG avatar must paint the hex at every size it is
  // used at — the moving default and the still 40 px list/stage variant the Canvas case used to cover.
  it("the avatar paints the hex at both the default and the still list size", () => {
    const { container } = render(<CraneBotAvatar seed="grok-id" name="Grok" shape="triangle" color="#f97316" />);
    expect(container.querySelector(".crane-avatar")?.getAttribute("data-fill")).toBe("#f97316");
    const m = render(<CraneBotAvatar seed="grok-id" shape="triangle" color="#f97316" size={40} still />);
    const host = m.container.querySelector(".crane-avatar") as HTMLElement;
    expect(host.getAttribute("data-fill")).toBe("#f97316");
    expect(host.getAttribute("data-color")).toBe("orange");
    expect(host.querySelector("[data-avatar-silhouette]")?.getAttribute("data-base-fill")).toBe("#f97316");
    expect(host.querySelector("[data-avatar-bitmap='body']")?.getAttribute("filter")).toBe(`url(#${plushFilterId("#f97316")})`);
  });
});
