/**
 * iter-1203 补漏 A — user #8 「图标要与鹤相关、有个性」: the sidebar and main entries use one crane icon set. Since 2026-12-04
 * it is the user's pick, 方案 C「东方笔意」: brush strokes as filled outlines in currentColor, the red crown (丹顶) marked
 * class="crane-crown" and painted with its own token var(--crane-crown) (#D8343A light / #F0565B dark), 16px through the
 * same outline() wrapper (reicon class). Every other small icon stays Reicon.
 * Checked here: each glyph's drawing rules, that the wrapper keeps their fills and the crown, the token in both themes,
 * and that each entry renders its crane glyph instead of the generic one.
 */
import React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as icons from "../components/Icons.tsx";
import { NoteSquare } from "reicon-react/icons/NoteSquare";
import { UserEdit } from "reicon-react/icons/UserEdit";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { RoomMembersBar } from "../modes/bot/RoomMembersBar.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";
import type { BotItem, RoomItem } from "../lib/types/bot.ts";

const CRANE = ["CraneQuill", "CraneBot", "CraneProjectAdd", "CraneTerrace", "CraneSettings", "CraneCompute", "CraneBotAccounts", "CraneAddMember"] as const;
/** The generic glyph each crane glyph took over from (Reicon; the square pen and the user cog are no longer exported), which it must not look like. */
const RAW = { NoteSquare, UserEdit } as const;
const REPLACED: Record<string, keyof typeof icons | keyof typeof RAW> = {
  CraneQuill: "NoteSquare", CraneBot: "Bot", CraneProjectAdd: "FolderPlus", CraneTerrace: "Cpu", CraneSettings: "Settings",
  CraneCompute: "Cpu", CraneBotAccounts: "UserEdit", CraneAddMember: "Plus",
};
const svgOf = (Icon: unknown) => {
  const t = document.createElement("template");
  t.innerHTML = renderToStaticMarkup(createElement(Icon as React.FC));
  return t.content.firstElementChild as SVGSVGElement;
};
const iconIn = (el: Element | null) => el?.querySelector("svg")?.getAttribute("data-icon");
const NOW = Date.now();

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code", quotaOpen: false, botPoolOpen: false, settingsOpen: false, botPoolSummary: { totalAccounts: 3, signedIn: 2, withProxy: 0 } } as never);
  useSidebarSources.setState({
    code: { threads: [], projects: [{ id: "p1", name: "网关" }], roles: [], activeKey: null, actions: {} },
    bot: { bots: [{ id: "g", name: "Grok", kind: "platform", presetId: "grok", lastActivityAt: NOW }], rooms: [], running: [], activeKey: null, actions: {} },
  } as never);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useSidebarSources.setState({ code: null, bot: null }); });

describe("iter-1203 鹤图标集", () => {
  it("each crane glyph: 24 grid, 16px, reicon class, filled brush strokes in currentColor, one 丹顶 on its own token, distinct from the generic glyph it replaced", () => {
    const seen = new Set<string>();
    for (const name of CRANE) {
      const svg = svgOf(icons[name]);
      expect(svg.getAttribute("data-icon"), name).toBe(name);
      expect(svg.getAttribute("class")?.split(" ")).toContain("reicon");
      expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(svg.getAttribute("width")).toBe("16");
      const shapes = [...svg.querySelectorAll("path, circle")];
      const crowns = shapes.filter((n) => n.classList.contains("crane-crown"));
      const ink = shapes.filter((n) => !n.classList.contains("crane-crown"));
      // the crown: one per glyph as drawn in C (添加项目 has none), on the token (monochrome fallback), never a hard-coded colour
      expect(crowns.length, `${name}: 丹顶 count`).toBe(name === "CraneProjectAdd" ? 0 : 1);
      for (const crown of crowns) {
        expect(crown.getAttribute("style")?.replace(/\s/g, ""), name).toBe("fill:var(--crane-crown,currentColor)");
        expect(crown.getAttribute("fill"), name).toBeNull();
      }
      // the ink: filled outlines (brush strokes are shapes, not lines), currentColor only, no stroke anywhere
      expect(ink.length, name).toBeGreaterThan(0);
      for (const shape of ink) expect(shape.getAttribute("fill"), name).toBe("currentColor");
      const paint = [...svg.querySelectorAll("*")].flatMap((n) => ["stroke", "fill"].map((a) => n.getAttribute(a))).filter((v) => v && v !== "none");
      expect(new Set(paint), `${name} paints in currentColor only (the crown via its token)`).toEqual(new Set(["currentColor"]));
      expect([...svg.querySelectorAll("[stroke], [stroke-width]")], `${name} has no stroke`).toEqual([]);
      expect(svg.innerHTML, name).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(svg.innerHTML, name).not.toMatch(/\d\.\d{3}/); // shortened: at most 2 decimals
      const raw = RAW[REPLACED[name] as keyof typeof RAW];
      const generic = raw ? (p: object) => createElement(raw, { ...p, weight: "Outline" }) : icons[REPLACED[name] as keyof typeof icons];
      expect(svg.innerHTML).not.toBe(svgOf(generic).innerHTML);
      seen.add(svg.innerHTML);
      // the wrapper keeps the drawing: a caller's fill / stroke width / weight cannot repaint or re-weight it
      const forced = document.createElement("template");
      forced.innerHTML = renderToStaticMarkup(createElement(icons[name] as React.FC<Record<string, unknown>>, { fill: "red", strokeWidth: 3, weight: "Filled", size: 30 }));
      const f = forced.content.firstElementChild as SVGSVGElement;
      expect(f.innerHTML, `${name} keeps its fills and crown`).toBe(svg.innerHTML);
      expect(f.getAttribute("width"), name).toBe("16");
      expect(f.getAttribute("stroke-width"), name).toBeNull();
    }
    expect(seen.size, "eight different drawings").toBe(CRANE.length);
    // a caller still cannot resize one (same rule as every icon)
    const forced = renderToStaticMarkup(createElement(icons.CraneQuill as React.FC<Record<string, unknown>>, { size: 30, strokeWidth: 3 }));
    expect(forced).toContain('width="16"');
  });

  it("the 丹顶 token: #D8343A in the light theme, #F0565B in the dark theme (explicit and system dark)", () => {
    const tokens = readFileSync(join(process.cwd(), "src", "styles", "tokens.css"), "utf8");
    const systemDark = /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/.exec(tokens)?.[1] ?? "";
    expect(systemDark).toMatch(/--crane-crown: #F0565B;/);
    // every rule that sets the token, with its own selector, applied as the browser would (jsdom cannot parse the whole file)
    const rules = [...tokens.matchAll(/--crane-crown:\s*(#[0-9A-Fa-f]{6})/g)].map((m) => {
      const open = tokens.lastIndexOf("{", m.index);
      const selector = tokens.slice(tokens.lastIndexOf("\n", open) + 1, open).trim();
      return { selector, value: m[1] };
    });
    expect(rules.map((r) => r.selector)).toEqual([":root", ':root:not([data-theme="light"])', ':root[data-theme="dark"]']);
    const sheet = document.createElement("style");
    sheet.textContent = rules.filter((r) => !r.selector.includes(":not(")).map((r) => `${r.selector} { --crane-crown: ${r.value}; }`).join("\n");
    document.head.append(sheet);
    const crown = () => getComputedStyle(document.documentElement).getPropertyValue("--crane-crown").trim();
    try {
      document.documentElement.dataset.theme = "light";
      expect(crown()).toBe("#D8343A");
      document.documentElement.dataset.theme = "dark";
      expect(crown()).toBe("#F0565B");
      delete document.documentElement.dataset.theme;
      expect(crown()).toBe("#D8343A");
    } finally { sheet.remove(); delete document.documentElement.dataset.theme; }
  });

  it("the 「+」 menu: 新建会话 → CraneQuill, 添加 Bot → CraneBot, 添加项目 → CraneProjectAdd", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    const menu = screen.getByRole("menu", { name: "新建" });
    expect(iconIn(within(menu).getByRole("menuitem", { name: /新建会话/ }))).toBe("CraneQuill");
    expect(iconIn(within(menu).getByRole("menuitem", { name: /添加 Bot/ }))).toBe("CraneBot");
    expect(iconIn(within(menu).getByRole("menuitem", { name: /添加项目/ }))).toBe("CraneProjectAdd");
  });

  it("设置 (foot entry and its menu item) → CraneSettings; 云栖台 → CraneTerrace, its Code 算力舱 → CraneCompute, Bot 账号与平台 → CraneBotAccounts", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const foot = screen.getByRole("button", { name: "设置" });
    expect(iconIn(foot)).toBe("CraneSettings");
    fireEvent.click(foot);
    expect(iconIn(within(screen.getByRole("menu", { name: "设置" })).getByRole("menuitem", { name: /设置/ }))).toBe("CraneSettings");
    const terrace = within(screen.getByTestId("compute-library-row")).getByRole("button", { name: /云栖台/ });
    expect(iconIn(terrace)).toBe("CraneTerrace");
    fireEvent.click(terrace);
    const menu = screen.getByRole("menu", { name: "云栖台" });
    expect(iconIn(within(menu).getByRole("menuitem", { name: "Code 算力舱" }))).toBe("CraneCompute");
    expect(iconIn(within(menu).getByRole("menuitem", { name: "Bot 账号与平台" }))).toBe("CraneBotAccounts");
  });

  it("a project's own 新建会话 button → CraneQuill", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    expect(iconIn(within(nav).getByRole("button", { name: "在 网关 新建会话", hidden: true }))).toBe("CraneQuill");
  });

  it("添加成员 in a project session → CraneAddMember", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
    const room = { id: "r1", title: "周会", members: ["g", "x"], created: NOW, updated: NOW, projectId: "p1" } as unknown as RoomItem;
    render(<RoomMembersBar room={room} bots={[] as BotItem[]} roleNames={{}} onChanged={() => {}} />);
    expect(iconIn(screen.getByRole("button", { name: /添加成员/ }))).toBe("CraneAddMember");
  });
});
