import React from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { isTruncated, syncOverflowTitle } from "../lib/overflow-title.ts";
import { Dialog } from "../components/ui/Dialog.tsx";

const root = resolve(process.cwd(), "src");
const css = (name: string) => readFileSync(join(root, "styles", name), "utf8");
const src = (path: string) => readFileSync(join(root, path), "utf8");
function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "__tests__" ? [] : tsxFiles(full);
    return name.endsWith(".tsx") ? [full] : [];
  });
}

afterEach(() => cleanup());

/** jsdom has no layout: fake the two measurements the helper reads. */
function sized(el: HTMLElement, scrollWidth: number, clientWidth: number) {
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: 20 });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 20 });
  return el;
}

describe("R17.7 round 4 · full text for ellipsized labels", () => {
  it("adds the full text as a tooltip only while the label is truncated", () => {
    const { container } = render(<div><span style={{ textOverflow: "ellipsis", overflow: "hidden" }}>Grok 研究助理 · 超长名字 VeryLongBotNameForOverflow</span></div>);
    const label = sized(container.querySelector("span")!, 400, 120);
    expect(isTruncated(label)).toBe(true);
    syncOverflowTitle(label);
    expect(label.getAttribute("title")).toBe("Grok 研究助理 · 超长名字 VeryLongBotNameForOverflow");
    sized(label, 120, 400); // pane widened
    syncOverflowTitle(label);
    expect(label.hasAttribute("title")).toBe(false);
  });

  it("finds the truncated box from an inner hover target and never overrides an authored title", () => {
    const { container } = render(<div>
      <span id="a" style={{ textOverflow: "ellipsis" }}><b id="inner">src/components/VeryLongComponentNameForOverflowTesting.tsx</b></span>
      <span id="b" title="自定义提示" style={{ textOverflow: "ellipsis" }}>超长项目名称超长项目名称</span>
    </div>);
    const a = sized(container.querySelector<HTMLElement>("#a")!, 500, 100);
    sized(container.querySelector<HTMLElement>("#inner")!, 100, 100);
    expect(syncOverflowTitle(container.querySelector("#inner"))).toBe(a);
    expect(a.title).toContain("VeryLongComponentNameForOverflowTesting");
    const b = sized(container.querySelector<HTMLElement>("#b")!, 500, 100);
    syncOverflowTitle(b);
    expect(b.title).toBe("自定义提示");
  });

  it("is installed once at startup", () => {
    expect(src("main.tsx")).toMatch(/installOverflowTitles\(\);/);
  });
});

describe("R17.7 round 4 · dialogs focus their field", () => {
  it("focuses the leading text field instead of the header close button (palette: typing must not hit Space-to-close)", () => {
    render(<Dialog open onClose={() => {}} title="命令与全文检索面板"><input aria-label="检索" /><button type="button">命令</button></Dialog>);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("检索");
  });

  it("keeps the native first focus when the dialog does not start with a field", () => {
    render(<Dialog open onClose={() => {}} title="确认"><button type="button">确定</button><input aria-label="备注" /></Dialog>);
    expect(document.activeElement?.getAttribute("aria-label")).not.toBe("备注");
  });
});

describe("R17.7 round 4 · narrow-column CSS invariants", () => {
  const r177 = css("r177.css");
  const round4 = r177.slice(r177.indexOf("R17.7 round 4"));

  it("keeps compact control labels on one line (no letter-by-letter vertical text)", () => {
    const rule = round4.match(/:where\(([^)]*)\) \{ white-space: nowrap; \}/);
    expect(rule).not.toBeNull();
    for (const cls of [".crane-bl-textbtn", ".crane-pop-item", ".crane-seg-item", ".crane-ctab", ".crane-kbd", "[role=\"tab\"]", "[role=\"menuitem\"]"]) expect(rule![1]).toContain(cls);
  });

  it("never lets a shortcut shrink under its label", () => {
    expect(round4).toMatch(/\.crane-kbd, \.crane-pop-kbd, kbd \{ flex-shrink: 0; \}/);
  });

  it("tool tabs keep a readable floor, the home tab never shrinks, and the + / close never clip", () => {
    expect(round4).toMatch(/\.crane-ctab \{[^}]*min-width: 88px/);
    expect(round4).toMatch(/\.crane-ctab-home \{ flex-shrink: 0; min-width: max-content; \}/);
    expect(round4).toMatch(/\.crane-ctab-x, \.crane-ctab-plus, \.crane-ctab-tool, \.crane-ctab-add \{ flex-shrink: 0; \}/);
  });

  it("overlay drawers are opaque and closed drawers cannot catch clicks or focus", () => {
    expect(round4).toMatch(/@media \(max-width: 760px\) \{\s*\[data-mode-stage="code"\] \.crane-workspace \.crane-navigation,\s*\[data-mode-stage="bot"\] \.crane-workspace \.crane-navigation \{\s*background: var\(--bg\);/);
    expect(round4).toMatch(/\.crane-workspace:not\(\[data-navigation-open="true"\]\) \.crane-navigation \{ visibility: hidden; pointer-events: none; \}/);
    expect(round4).toMatch(/\.crane-drawer-right\[data-open="false"\] \{ visibility: hidden; \}/);
  });

  it("session rows reserve room for their actions so titles ellipsize instead of being painted over", () => {
    expect(css("modes.css")).toMatch(/\.crane-thread-actions\s*\{[^}]*flex: none;[^}]*display: flex;/s);
    expect(round4).not.toMatch(/\.crane-thread-row:is\(:hover, :focus-within\) \.crane-sr-main\s*\{[^}]*padding/s);
  });

  it("no component hard-codes a min-width wider than a 280px window", () => {
    const offenders = tsxFiles(root).flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return [...text.matchAll(/min-w-\[(\d+)px\]/g)].filter((m) => Number(m[1]) > 120).map((m) => `${file.slice(root.length)}: ${m[0]}`);
    });
    expect(offenders).toEqual([]);
  });

  it("bare-text buttons that sit in narrow footers wrap their label in a span so it can ellipsize", () => {
    expect(src("modes/bot/BotRosterSidebar.tsx")).toContain("<span>新建分组</span>");
  });
});
