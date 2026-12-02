import { describe, expect, it } from "vitest";
import { isDarkSurface, terminalTheme } from "../modes/agent/TerminalOutput.tsx";

describe("R17.7 round 5b terminal theme", () => {
  it("never paints an opaque black slab: the canvas is transparent over the code plate", () => {
    expect(terminalTheme("rgb(36, 41, 47)", false).background).toBe("rgba(0, 0, 0, 0)");
    expect(terminalTheme("rgb(230, 237, 243)", true).background).toBe("rgba(0, 0, 0, 0)");
  });
  it("picks the palette from the plate's luminance", () => {
    expect(isDarkSurface("rgb(245, 245, 247)")).toBe(false);
    expect(isDarkSurface("rgb(14, 14, 16)")).toBe(true);
    expect(terminalTheme("#111", false).yellow).not.toBe(terminalTheme("#eee", true).yellow);
  });
  it("transparent colours fall back to the document theme instead of reading as black", () => {
    document.documentElement.dataset.theme = "light";
    expect(isDarkSurface("rgba(0, 0, 0, 0)")).toBe(false);
    document.documentElement.dataset.theme = "dark";
    expect(isDarkSurface("rgba(0, 0, 0, 0)")).toBe(true);
    delete document.documentElement.dataset.theme;
  });
});
