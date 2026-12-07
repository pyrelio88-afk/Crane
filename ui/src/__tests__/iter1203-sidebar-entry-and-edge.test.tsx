/**
 * 云栖台 iteration (2026-12-03).
 * - AUDIT #10b / user: 「算力舱与 Bot 库合并成一个入口，放到侧栏「群聊」下面」: one row right after the 群聊 section; its menu
 *   opens the Code pool or the Bot pool (each only its own); the Bot list's library actions portal into the same row; the
 *   Bot section has no 「Bot 库」 row any more and the bottom entry is plain 「设置」 (no pool items).
 * - AUDIT #7 / user image 7: the column's left edge lines up with the top bar's sidebar-toggle glyph (x = 24 at the
 *   default layout). Pixel positions are measured by the Playwright probe (shots/after/_report-sidebar.json); here we pin
 *   the CSS that produces them: the column drops its start padding and every box keeps the same 6px inset.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";

const systemCss = readFileSync(resolve(__dirname, "../styles/system.css"), "utf8");
const NOW = Date.now();

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code", quotaOpen: false, botPoolOpen: false, settingsOpen: false, botPoolSummary: { totalAccounts: 3, signedIn: 2, withProxy: 0 } } as never);
  useSidebarSources.setState({
    code: { threads: [], projects: [{ id: "p1", name: "网关" }], roles: [], activeKey: null, actions: {} },
    bot: { bots: [{ id: "g", name: "Grok", kind: "platform", presetId: "grok", lastActivityAt: NOW }], rooms: [{ id: "r1", title: "周会", members: ["g", "x"], created: NOW - 10, updated: NOW, projectId: "p1" }], running: [], activeKey: null, actions: {} },
  });
});
afterEach(() => { cleanup(); useSidebarSources.setState({ code: null, bot: null }); });

// iter-1203 群聊并入项目 (later the same day): no 群聊 section, so the entry sits right after 项目.
describe("iter-1203 「云栖台」（算力舱 + Bot 库） is one entry under 项目", () => {
  it("sits right after the 项目 section and carries the Bot list's action slot; the Bot section has no library row", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    const entry = within(nav).getByTestId("compute-library-row");
    expect(nav.querySelector('section[data-section="room"]')).toBeNull();
    expect(nav.querySelector('section[data-section="code"]')?.nextElementSibling).toBe(entry);
    expect(entry.querySelector('[data-slot="bot-actions"]')).not.toBeNull();
    expect(nav.querySelectorAll('[data-slot="bot-actions"]')).toHaveLength(1);
    expect(within(nav.querySelector('[data-section="bot"]') as HTMLElement).queryByText("Bot 库")).toBeNull();
    expect(entry).toHaveTextContent("2/3");
  });

  it("its menu opens each pool on its own", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: /云栖台/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "云栖台" })).getByRole("menuitem", { name: "Code 算力舱" }));
    expect(useAppStore.getState().quotaOpen).toBe(true);
    expect(useAppStore.getState().botPoolOpen).toBe(false);
    useAppStore.getState().setModal("quotaOpen", false);
    fireEvent.click(screen.getByRole("button", { name: /云栖台/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "云栖台" })).getByRole("menuitem", { name: "Bot 账号与平台" }));
    expect(useAppStore.getState().botPoolOpen).toBe(true);
    expect(useAppStore.getState().quotaOpen).toBe(false);
  });

  it("the bottom entry is 「设置」 alone: no pool items, no second 算力舱 entry", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const items = within(screen.getByRole("menu", { name: "设置" })).getAllByRole("menuitem").map((i) => i.textContent ?? "");
    expect(items.some((t) => /算力舱|Bot 账号/.test(t))).toBe(false);
    // 12-03: the one pool entry is named 「云栖台」; no other button (bottom 设置 or a second entry) names a pool
    expect(screen.getAllByRole("button", { name: /云栖台/ })).toHaveLength(1);
    expect(screen.queryAllByRole("button", { name: /算力舱/ })).toHaveLength(0);
  });
});

describe("iter-1203 the column's left edge matches the top bar icon", () => {
  const tail = systemCss.slice(systemCss.indexOf("iter-1203: one left edge for the column"));
  it("the rules exist, unlayered, after every earlier column rule", () => {
    expect(tail.length).toBeGreaterThan(100);
    expect(systemCss.indexOf(":root:not(#\\#) .crane-shell .crane-shell-nav { background")).toBeLessThan(systemCss.indexOf("iter-1203: one left edge for the column"));
    expect(tail).toContain(":root:not(#\\#) .crane-shell .crane-shell-nav { padding-inline-start: 0; }");
    expect(tail).toMatch(/:root:not\(#\\#\) \.crane-shell :is\(\.crane-sb-main, \.crane-sb-project-toggle, \.crane-sb-compute-main, \.crane-shell-section-head\) \{ padding-inline-start: 6px; \}/);
    expect(tail).toContain(":root:not(#\\#) .crane-shell .crane-shell-foot { padding-inline-start: 0; }");
    expect(tail).toContain(":root:not(#\\#) .crane-shell .crane-shell-foot-main { padding-inline-start: 6px; }");
    // the search field keeps its place (40px + the 6px the column no longer adds)
    expect(tail).toContain(":root:not(#\\#) .crane-shell .crane-shell-head { padding-inline-start: 46px; }");
  });
});
