import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error plain .mjs build script without types
import { spring } from "../../scripts/spring-linear.mjs";

const css = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
const token = (name: string) => css.match(new RegExp(`--${name}:\\s*(linear\\([^)]*\\))`))?.[1];

describe("R9 motion tokens", () => {
  it("spring tokens in tokens.css are exactly what the generator produces (no hand-tuned drift)", () => {
    expect(token("spring-snappy")).toBe(spring(600, 44, 16).easing);
    expect(token("spring-soft")).toBe(spring(500, 36, 16).easing);
    expect(token("spring-bouncy")).toBe(spring(260, 20, 16).easing);
  });
  it("snappy settles without visible overshoot; bouncy overshoots (reserved for avatar reactions)", () => {
    const peak = (e: string) => Math.max(...e.slice(7, -1).split(",").map(Number));
    expect(peak(spring(600, 44, 16).easing)).toBeLessThan(1.005);
    expect(peak(spring(260, 20, 16).easing)).toBeGreaterThan(1.05);
  });
  it("every spring has a cubic-bezier fallback for engines without linear()", () => {
    for (const n of ["spring-snappy", "spring-soft", "spring-bouncy"]) {
      expect(css).toMatch(new RegExp(`--${n}:\\s*(var\\(--ease-out\\)|cubic-bezier)`));
    }
  });
});
