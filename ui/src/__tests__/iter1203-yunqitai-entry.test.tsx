/**
 * iter-1203, user clarification (2026-12-03): 「云栖台」 is NOT the app name. It is the name of the one entry that merges
 * 算力舱 + Bot 库, placed in the sidebar right under 「群聊」 — since 群聊并入项目 (iter-1203, later the same day) right under 「项目」. The previous round renamed the whole app to 云栖台 by
 * mistake; that is reverted (window title, <title>, manifest, wordmark stay "Crane").
 * - the entry is the first thing after the 群聊 section and reads 「云栖台」; its menu is labelled 「云栖台」 and keeps the
 *   two pools (Code 算力舱 · Bot 账号与平台), the Bot library action slot and the signed-in count;
 * - its lead glyph is the crane-on-a-terrace mark (CraneTerrace, a reicon-wrapped 16px currentColor line icon), not the chip;
 * - no window-level name carries 云栖台.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { CraneTerrace } from "../components/Icons.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";

const UI = resolve(__dirname, "../..");
const ROOT = resolve(UI, "..");
const read = (path: string) => readFileSync(path, "utf8");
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

describe("iter-1203 「云栖台」 is the merged 算力舱 + Bot 库 entry, not the app name", () => {
  // iter-1203 群聊并入项目: there is no 群聊 section any more, so the entry now sits right after 项目 (user, 2026-12-03).
  it("sits right after the 项目 section and reads 「云栖台」 with the Bot login count", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    const entry = within(nav).getByTestId("compute-library-row");
    expect(nav.querySelector('section[data-section="room"]')).toBeNull();
    const room = nav.querySelector('section[data-section="code"]');
    expect(room).not.toBeNull();
    expect(room?.nextElementSibling).toBe(entry);
    // document order: 项目 section strictly before the entry
    expect(room!.compareDocumentPosition(entry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const trigger = within(entry).getByRole("button", { name: /云栖台/ });
    expect(trigger.querySelector(".crane-sb-title")?.textContent).toBe("云栖台");
    expect(within(entry).getByLabelText("Bot 账号 2/3 已登录")).toHaveTextContent("2/3");
    expect(entry.querySelector('[data-slot="bot-actions"]')).not.toBeNull();
    expect(entry).not.toHaveTextContent("算力舱与 Bot 库");
  });

  it("its menu is titled 「云栖台」 and keeps the two pools, each opening only its own", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: /云栖台/ }));
    const menu = screen.getByRole("menu", { name: "云栖台" });
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent?.trim())).toEqual(["Code 算力舱", "Bot 账号与平台"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Bot 账号与平台" }));
    expect(useAppStore.getState().botPoolOpen).toBe(true);
    expect(useAppStore.getState().quotaOpen).toBe(false);
  });

  it("leads with the crane-on-a-terrace mark (reicon class, 16px, currentColor), not the chip glyph", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const trigger = within(screen.getByTestId("compute-library-row")).getByRole("button", { name: /云栖台/ });
    const glyph = trigger.querySelector("svg");
    expect(glyph).toHaveAttribute("data-icon", "CraneTerrace");
    expect(glyph).toHaveClass("reicon");
    expect(glyph).toHaveAttribute("width", "16");
    expect(glyph).toHaveAttribute("viewBox", "0 0 24 24");
    expect(trigger.querySelector('svg[data-icon="Cpu"]')).toBeNull();
    // line art only in currentColor: every stroke / fill is currentColor (or none), so it follows light / dark text colour
    const paint = [...glyph!.querySelectorAll("*")].flatMap((n) => ["stroke", "fill"].map((a) => n.getAttribute(a))).filter(Boolean);
    expect(paint.length).toBeGreaterThan(0);
    expect(new Set(paint)).toEqual(new Set(["currentColor"]));
    // and it renders on its own like every other icon of the set
    const { container } = render(<CraneTerrace />);
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("the app keeps its name: window title, <title>, manifest and wordmark carry no 云栖台", () => {
    expect(read(resolve(UI, "index.html"))).toContain("<title>Crane</title>");
    expect(read(resolve(UI, "index.html"))).not.toContain("云栖台");
    const manifest = JSON.parse(read(resolve(UI, "public/manifest.webmanifest")));
    expect(manifest.name).toBe("Crane");
    expect(manifest.short_name).toBe("Crane");
    const tauri = JSON.parse(read(resolve(ROOT, "desktop/tauri/src-tauri/tauri.conf.json")));
    expect(tauri.productName).toBe("Crane");
    const shell = read(resolve(ROOT, "desktop/tauri/src-tauri/src/shell.rs"));
    expect(shell).toContain('.title("Crane")');
    expect(shell).not.toContain("云栖台");
    expect(read(resolve(UI, "src/components/TopBar.tsx"))).toContain('<span className="crane-wordmark">Crane</span>');
    expect(read(resolve(ROOT, "README.md")).split("\n").find((l) => l.startsWith("# "))).toBe("# Crane");
  });
});
