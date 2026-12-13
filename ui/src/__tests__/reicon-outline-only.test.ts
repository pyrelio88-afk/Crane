import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as icons from "../components/Icons.tsx";
import { stripFilledIconData } from "../../reicon-outline-only.ts";

const ICONS = resolve("node_modules/reicon-react/icons");
// The 134 non-signature IDs still identify their original Reicon modules, even
// when the UI renders a local drawing. Exercise those upstream modules as a
// reference corpus AND all actual imports; do not ship the originals as ballast.
const referenceAndImported = () => {
  const names = new Set<string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = resolve(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) for (const m of readFileSync(p, "utf8").matchAll(/reicon-react\/icons\/(\w+)/g)) names.add(m[1]);
    }
  };
  walk(resolve("src"));
  const production = new Set(Object.values(icons)
    .map((icon) => icon.displayName)
    .filter((id): id is string => !!id && !id.startsWith("Crane")));
  expect(production.size).toBe(134);
  return [...new Set([...names, ...production])];
};
const outline = (code: string) => /O: `([^`]*)`/.exec(code)?.[1];

describe("build drops Reicon Filled data (UI only renders Outline)", () => {
  it("each imported or reference module keeps its exact Outline and loses its Filled data", () => {
    const names = referenceAndImported();
    expect(names.length).toBeGreaterThan(100);
    expect(names.length).toBeGreaterThanOrEqual(136);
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
