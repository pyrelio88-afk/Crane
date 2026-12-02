import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const dir = resolve(process.cwd(), "src/styles");
const css = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".css")).map((f) => [f, readFileSync(resolve(dir, f), "utf8")]));

describe("RB1b type scale follows the Settings font size", () => {
  it("prose body is relative (rem) so it scales with --base-font-size, and headings scale in em", () => {
    const prose = css["tokens.css"].match(/\.prose-crane\s*\{[^}]*\}/)![0];
    expect(prose).toMatch(/font-size:\s*1rem/);
    expect(css["tokens.css"]).toMatch(/\.prose-crane h2\s*\{\s*font-size:\s*[\d.]+em/);
    expect(css["tokens.css"]).toMatch(/html,\s*body,\s*#root\s*\{[^}]*font-size:\s*var\(--base-font-size/);
  });
  it("composer textarea stays relative", () => {
    expect(css["workspace.css"]).toMatch(/\.crane-composer-card textarea\s*\{[^}]*font-size:\s*[\d.]+rem/);
  });
  it("only weights 400/500/600 are used in style rules", () => {
    for (const [name, s] of Object.entries(css)) {
      const ws = [...s.matchAll(/font-weight:\s*(\d{3})(?!\s*\d)/g)].map((m) => m[1]).filter((w) => !["400", "500", "600"].includes(w));
      expect(ws, name).toEqual([]);
    }
  });
  it("project monogram has no text-shadow", () => {
    expect(css["modes.css"].match(/\.crane-project-mono\s*\{[^}]*\}/)![0]).not.toMatch(/text-shadow/);
  });
});
