import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Check as ReiconCheck } from "reicon-react/icons/Check";
import { ChevronDown as ReiconChevronDown } from "reicon-react/icons/ChevronDown";
import { ChevronRight as ReiconChevronRight } from "reicon-react/icons/ChevronRight";
import * as icons from "../components/Icons.tsx";

function parseSvg(markup: string) {
  const template = document.createElement("template");
  template.innerHTML = markup;
  return template.content.firstElementChild!;
}

describe("Reicon Outline interface icons", () => {
  it("renders each glyph at 16px with no duplicate glyph implementations", () => {
    const used = new Map<string | null, unknown>();
    for (const Icon of Object.values(icons)) {
      const svg = parseSvg(renderToStaticMarkup(createElement(Icon)));
      const name = svg.getAttribute("data-icon");
      expect(name).toBeTruthy();
      expect(svg.classList.contains("reicon")).toBe(true);
      expect(svg.getAttribute("width")).toBe("16");
      expect(svg.getAttribute("height")).toBe("16");
      expect(svg.getAttribute("focusable")).toBe("false");
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.childElementCount).toBeGreaterThan(0);
      if (used.has(name)) expect(used.get(name)).toBe(Icon);
      else used.set(name, Icon);
    }
  });

  it("keeps labelled status icons accessible and renders the official outline paths", () => {
    const svg = parseSvg(renderToStaticMarkup(createElement(icons.Check, { "aria-label": "已完成" })));
    const outline = parseSvg(renderToStaticMarkup(createElement(ReiconCheck, { weight: "Outline" })));
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("aria-label")).toBe("已完成");
    expect(svg.hasAttribute("aria-hidden")).toBe(false);
    expect(svg.innerHTML).toBe(outline.innerHTML);
  });

  it("removes all inline SVG data URIs from tokens.css and uses pure CSS chevrons for select/disclosure controls", () => {
    const css = readFileSync(resolve("src/styles/tokens.css"), "utf8");
    expect(css).not.toMatch(/data:image\/svg\+xml/i);
    expect(css).not.toContain("--reicon-chevron-down");
    expect(css).not.toContain("--reicon-chevron-right");
    expect(css).not.toContain("--reicon-check");
    expect(css).toMatch(/\.crane-select::picker-icon\s*\{[^}]*clip-path:/s);
    expect(css).toMatch(/\.crane-inspector-section\s*>\s*summary::after\s*\{[^}]*border-right:\s*1\.5px solid/s);
    expect(parseSvg(renderToStaticMarkup(createElement(icons.ChevronDown))).getAttribute("data-icon")).toBe("ChevronDown");
    expect(parseSvg(renderToStaticMarkup(createElement(icons.ChevronRight))).getAttribute("data-icon")).toBe("ChevronRight");
    expect(parseSvg(renderToStaticMarkup(createElement(icons.ChevronDown))).innerHTML).toBe(
      parseSvg(renderToStaticMarkup(createElement(ReiconChevronDown, { weight: "Outline" }))).innerHTML,
    );
    expect(parseSvg(renderToStaticMarkup(createElement(icons.ChevronRight))).innerHTML).toBe(
      parseSvg(renderToStaticMarkup(createElement(ReiconChevronRight, { weight: "Outline" }))).innerHTML,
    );
  });
});

