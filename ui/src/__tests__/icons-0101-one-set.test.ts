import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CircleInfo as ReiconCircleInfo } from "reicon-react/icons/CircleInfo";
import * as icons from "../components/Icons.tsx";

/*
 * 0.10.1 icons round (spec §5): every interface icon is reicon-react@1.2.6 Outline, one size (16px) and one line;
 * same meaning → same glyph. Brand / vendor logos (BrandIcons, assets/brand-icons) and the avatar art are not icons.
 */

const SRC = resolve("src");
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== "__tests__") walk(path, out); }
    else out.push(path);
  }
  return out;
}
const files = walk(SRC);
const svg = (markup: string) => {
  const t = document.createElement("template");
  t.innerHTML = markup;
  return t.content.firstElementChild!;
};
const render = (Icon: unknown, props: Record<string, unknown> = {}) =>
  svg(renderToStaticMarkup(createElement(Icon as React.FC, props)));

describe("one icon set", () => {
  it("reicon-react is pinned at 1.2.6, no other icon library is a dependency, and only Icons.tsx imports it", () => {
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(deps["reicon-react"]).toBe("1.2.6");
    expect(JSON.parse(readFileSync(resolve("node_modules/reicon-react/package.json"), "utf8")).version).toBe("1.2.6");
    for (const name of Object.keys(deps)) expect(name).not.toMatch(/lucide|heroicons|react-icons|phosphor|tabler|feather|radix-ui\/react-icons|fontawesome|material-symbols|iconify/i);
    const importers = files.filter((f) => /\.(tsx?|css)$/.test(f) && /from\s+["']reicon-react|@import\s+["']reicon/.test(readFileSync(f, "utf8")));
    expect(importers.map((f) => relative(SRC, f).replace(/\\/g, "/"))).toEqual(["components/Icons.tsx"]);
  });

  it("same meaning draws the same glyph (semantic dedup)", () => {
    expect(icons.Pencil).toBe(icons.PenLine);
    expect(icons.CircleGauge).toBe(icons.Gauge);
    expect(icons.ArrowDownToLine).toBe(icons.Download);
    expect(icons.GitCommit).toBe(icons.GitCommitVertical);
    expect(icons.GitCommitHorizontal).toBe(icons.GitCommitVertical);
    expect(icons.RefreshCcwDot).toBe(icons.RefreshCw);
    expect("Globe2" in icons).toBe(false);
    expect("PlugZap" in icons).toBe(false);
  });

  it("the info tone is the circled i, not the alert badge", () => {
    const info = render(icons.Info);
    expect(info.getAttribute("data-icon")).toBe("CircleInfo");
    expect(info.innerHTML).toBe(render(ReiconCircleInfo, { weight: "Outline" }).innerHTML);
    expect(info.innerHTML).not.toBe(render(icons.AlertCircle).innerHTML);
  });

  it("a caller cannot resize or re-weight an icon, even untyped", () => {
    const plain = render(icons.Search);
    const forced = render(icons.Search, { size: 30, width: 30, height: 30, strokeWidth: 3, weight: "Filled", fill: "red" });
    expect(forced.getAttribute("width")).toBe("16");
    expect(forced.getAttribute("height")).toBe("16");
    expect(forced.getAttribute("fill")).toBe("none");
    expect(forced.innerHTML).toBe(plain.innerHTML);
    expect(render(icons.Check, { color: "var(--ok)" }).getAttribute("style")).toContain("var(--ok)"); // colour is allowed
  });
});

describe("one icon size", () => {
  const ICON_SELECTOR = /svg|\[data-icon|\.reicon/;
  const AVATAR = /avatar|swatch/i;

  it("no stylesheet gives an interface icon a size other than 16px", () => {
    const offenders: string[] = [];
    for (const file of files.filter((f) => f.endsWith(".css"))) {
      const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!ICON_SELECTOR.test(selector) || AVATAR.test(selector)) continue;
        for (const [, prop, value] of body.matchAll(/(?:^|;)\s*(width|height|inline-size|block-size)\s*:\s*([^;]+)/g)) {
          if (value.trim() !== "16px") offenders.push(`${relative(SRC, file)}: ${selector.trim()} { ${prop}: ${value.trim()} }`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no component passes a size utility to an interface icon", () => {
    const src = readFileSync(resolve("src/components/Icons.tsx"), "utf8");
    const names = [...src.matchAll(/^export const (\w+) = outline/gm)].map((m) => m[1]);
    for (const [, alias] of src.matchAll(/^\s+\w+ as (\w+),$/gm)) names.push(alias);
    const tag = new RegExp(`<(${names.join("|")})\\b[^>]*className=\\{?[\`"'][^\`"']*\\b(?:size|h|w)-(?:\\d|\\[)`, "g");
    const offenders = files.filter((f) => f.endsWith(".tsx")).flatMap((f) =>
      [...readFileSync(f, "utf8").matchAll(tag)].map((m) => `${relative(SRC, f)}: <${m[1]} …>`));
    expect(offenders).toEqual([]);
  });
});
