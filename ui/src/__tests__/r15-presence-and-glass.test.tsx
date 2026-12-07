import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { plushTier } from "../avatar/plushGeometry.ts";
import { PLUSH_MID, plushBodyHref, plushRes, plushTintMatrix } from "../avatar/plushMaterial.ts";
import { BotStage } from "../modes/bot/BotStage.tsx";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("R15 conversation presence mark", () => {
  it("keeps a compact editable mark in the toolbar of a populated conversation", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      if (url.includes("/api/bots/r15-demo/messages")) {
        return { ok: true, text: async () => JSON.stringify({
          messages: [
            { id: "u1", type: "user", text: "你好" },
            { id: "a1", type: "assistant", text: "这是一条已有记录，头像应仍在工具栏。" },
          ],
        }) };
      }
      if (url.includes("/models")) return { ok: true, text: async () => JSON.stringify({ models: [] }) };
      return { ok: true, text: async () => JSON.stringify({}) };
    }));
    render(<BotStage bot={{ id: "r15-demo", name: "【演示】滚动材质 Bot", kind: "platform", transport: "native", partition: "persist:r15-demo" }}
      pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} />);
    await screen.findByText("这是一条已有记录，头像应仍在工具栏。");
    const presence = screen.getByRole("button", { name: "编辑 Bot 头像" });
    expect(screen.getByRole("toolbar", { name: "Bot 顶栏" })).toContainElement(presence);
    expect(presence.closest(".crane-stream-log")).toBeNull();
    const mark = presence.querySelector<HTMLElement>(".crane-avatar");
    expect(mark).not.toBeNull();
    expect(mark!.querySelector(".crane-avatar-svg [data-avatar-silhouette]")).not.toBeNull();
    expect(mark!.querySelectorAll("[data-avatar-eye]")).toHaveLength(2);
    // v0.10.1 av1: soft single-hue material (user direction 2026-11-28) — SVG gradients allowed, still no canvas.
    expect(mark!.querySelector("canvas")).toBeNull();
    expect(mark!.style.width).toBe("28px");
    expect(screen.queryByRole("button", { name: "与 【演示】滚动材质 Bot 形象互动" })).toBeNull();
  });

  // R1-13: was the Canvas mark's tilt range, mesh detail by size and Phong lighting contrast (botMark3d). The SVG
  // avatar's equivalents: size tiers pick a finer plush raster for large marks, the tint maps the 0.78 mid-grey to
  // the Bot colour, and the lit → shaded tone gradient keeps a ≥1.8 luminance contrast without a loupe.
  it("uses the large plush tier at 96 px and keeps a strong lit/shaded contrast on the body", () => {
    expect(plushTier(96)).toBe("d");
    expect(plushTier(36)).toBe("b");
    expect(plushTier(28)).toBe("a");
    expect(plushRes(96)).toBe(0);
    expect(plushRes(36)).toBe(1);
    expect(plushBodyHref("blob", 96)).not.toBe(plushBodyHref("blob", 36));
    expect(Number(plushTintMatrix("#e5a175").split(/\s+/)[0])).toBeCloseTo(0xe5 / 255 / PLUSH_MID, 3);

    const { container } = render(<CraneBotAvatar seed="glass" shape="blob" color="orange" size={96} still />);
    const mark = container.querySelector(".crane-avatar") as HTMLElement;
    expect(mark.querySelector("[data-avatar-plush]")?.getAttribute("data-avatar-plush")).toBe("d");
    expect(mark.querySelector("[data-avatar-bitmap='body']")?.getAttribute("href")).toBe(plushBodyHref("blob", 96));
    const tone = [...mark.querySelectorAll("radialGradient")].find((g) => g.id.endsWith("-tone") && !g.id.endsWith("-wing-tone"))!;
    const stops = [...tone.querySelectorAll("stop")].map((stop) => stop.getAttribute("stop-color")!);
    const lum = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const lit = lum(stops[0]);
    const shaded = lum(stops[stops.length - 1]);
    expect(stops).toHaveLength(4);
    expect(lit).toBeGreaterThan(shaded * 1.8);
    expect((lit + 0.05) / (shaded + 0.05)).toBeGreaterThan(1.8);
  });
});
