/**
 * R17.7 round 9 · P0 — the Inspector 网络 options must wrap inside the inspector column so the
 * inspector body never scrolls sideways (light + dark share these rules; Code + Bot inspector bodies
 * are both covered by the min-width guard). jsdom has no layout, so this pins the CSS contract; the
 * real-layout check (scrollWidth <= clientWidth at 1280/520, light/dark) is done in a real browser.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(resolve(process.cwd(), "src"), "styles", "r177-bot-net.css"), "utf8");
const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blocks = [...css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]);
  return blocks.join(";");
};

describe("R17.7 round 9 · inspector network section never overflows sideways", () => {
  it("option grid uses a shrinkable text track and wraps", () => {
    const option = rule(".crane-bi-net-option");
    expect(option).toMatch(/grid-template-columns:\s*auto minmax\(0,\s*1fr\)/);
    expect(option).toMatch(/white-space:\s*normal/);
    expect(option).toMatch(/min-width:\s*0/);
    expect(option).toMatch(/width:\s*100%/);
    expect(option).not.toMatch(/max-content/);
  });
  it("section, option list and every inspector-body child may shrink to the column", () => {
    expect(rule(".crane-bi-net")).toMatch(/min-width:\s*0/);
    expect(rule(".crane-bi-net-options")).toMatch(/min-width:\s*0/);
    expect(rule(".crane-bot-inspector-body > *")).toMatch(/min-width:\s*0/);
  });
  it("labels wrap instead of inheriting the button nowrap", () => {
    expect(rule(".crane-bi-net-option strong")).toMatch(/white-space:\s*normal/);
  });
});
