import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripFilledIconData } from "../../reicon-outline-only.ts";

const ICONS = resolve("node_modules/reicon-react/icons");
const used = () => {
  const names = new Set<string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = resolve(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) for (const m of readFileSync(p, "utf8").matchAll(/reicon-react\/icons\/(\w+)/g)) names.add(m[1]);
    }
  };
  walk(resolve("src"));
  return [...names];
};
const outline = (code: string) => /O: `([^`]*)`/.exec(code)?.[1];

describe("build drops Reicon Filled data (UI only renders Outline)", () => {
  it("every icon the UI imports keeps its exact Outline glyph and loses its Filled one", () => {
    const names = used();
    expect(names.length).toBeGreaterThan(100);
    let before = 0;
    let after = 0;
    for (const n of names) {
      const code = readFileSync(resolve(ICONS, `${n}.js`), "utf8");
      const out = stripFilledIconData(code);
      expect(outline(out), n).toBe(outline(code));
      expect(out, n).not.toMatch(/\bF: `/);
      expect(out, n).toMatch(/createIcon\('\w+', \{\s*O: `[^`]*`\s*\}\);/);
      before += code.length;
      after += out.length;
    }
    expect(after).toBeLessThan(before);
  });

  it("an icon with only Filled data is left untouched", () => {
    const code = "const X = createIcon('X', {\n  F: `<path d=\"M0 0\"/>`\n});";
    expect(stripFilledIconData(code)).toBe(code);
  });

  it("Icons.tsx pins every glyph to Outline, so Filled data is never drawn", () => {
    expect(readFileSync(resolve("src/components/Icons.tsx"), "utf8")).toMatch(/weight="Outline"/);
  });
});
