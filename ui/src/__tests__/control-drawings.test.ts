import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import * as icons from "../components/Icons.tsx";
import * as paths from "../components/control-paths.ts";

const render = (Icon: typeof icons.Search, props = {}) => {
  const template = document.createElement("template");
  template.innerHTML = renderToStaticMarkup(createElement(Icon, props));
  return template.content.firstElementChild as SVGSVGElement;
};

it("binds every local path to a unique control, with no accidental swaps or alias forks", () => {
  expect(Object.keys(paths)).toHaveLength(128);
  expect(new Set(Object.values(paths)).size).toBe(128);
  const controls = new Set(Object.values(icons));
  expect(controls.size).toBe(142);
  for (const [key, path] of Object.entries(paths)) {
    const Icon = icons[key as keyof typeof paths];
    const svg = render(Icon);
    expect(svg.childElementCount, key).toBe(1);
    const mark = svg.querySelector("path")!;
    expect(mark.getAttribute("d"), key).toBe(path);
    expect(path, key).toMatch(/^M[0-9aAcChHlLmMqQsStTvVzZ.,\s-]+$/);
    expect(mark.getAttribute("stroke") ?? mark.getAttribute("fill"), key).toBe("currentColor");
    expect(svg.innerHTML, key).not.toMatch(/url\(|style=|href=|#[a-f0-9]/i);
    controls.delete(Icon);
  }
  expect([...controls].map((c) => c.displayName).sort()).toEqual([
    "Check", "ChevronDown", "ChevronRight", "CircleInfo", "Cpu", "CraneAddMember", "CraneBot",
    "CraneBotAccounts", "CraneCompute", "CraneProjectAdd", "CraneQuill", "CraneSettings", "CraneTerrace", "FaceScanSquare",
  ].sort());
});

it("keeps the six contract glyphs exact; each other control differs from its reference module", () => {
  for (const Icon of new Set(Object.values(icons))) {
    const svg = render(Icon);
    const id = svg.dataset.icon!;
    if (id.startsWith("Crane")) continue;
    const code = readFileSync(resolve("node_modules/reicon-react/icons", id + ".js"), "utf8");
    const outline = /O: `([^`]*)`/.exec(code)?.[1];
    expect(outline, id).toBeTruthy();
    const ref = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    ref.innerHTML = outline!;
    const retained = ["Check", "ChevronDown", "ChevronRight", "CircleInfo", "Cpu", "FaceScanSquare"].includes(id);
    expect(svg.innerHTML === ref.innerHTML, id).toBe(retained);
  }
});

it("keeps all exports decorative by default and accessible when labelled, regardless of untyped size and weight", () => {
  for (const [name, Icon] of Object.entries(icons)) {
    const svg = render(Icon);
    const forced = render(Icon, { size: 32, height: 32, width: 32, strokeWidth: 6, fill: "red", weight: "Filled", "aria-label": name });
    expect(svg.getAttribute("aria-hidden"), name).toBe("true");
    expect(forced.hasAttribute("aria-hidden"), name).toBe(false);
    expect(forced.getAttribute("aria-label"), name).toBe(name);
    expect(forced.getAttribute("role"), name).toBe("img");
    expect(forced.getAttribute("focusable"), name).toBe("false");
    expect(forced.getAttribute("width"), name).toBe("16");
    expect(forced.getAttribute("height"), name).toBe("16");
    expect(forced.innerHTML, name).toBe(svg.innerHTML);
  }
});
