import React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ResizablePane } from "../components/ResizablePane.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { useAppStore } from "../store/app-store.ts";
import { BENCH_DRAWER_QUERY, DRAWER_QUERY, LAYOUT_KEY, PANE_LIMITS, loadLayout, paneIds } from "../lib/layout.ts";
import { paneShortcutFor } from "../lib/pane-shortcuts.ts";
import { BotRosterRail, RoomAvatarCluster } from "../modes/bot/BotRosterSidebar.tsx";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { BotWorkbench } from "../modes/bot/BotWorkbench.tsx";

const root = document.documentElement;
// vitest runs from ui/ (see package.json); read the real stylesheets from disk.
const readCss = (name: string) => readFileSync(join(process.cwd(), "src", "styles", name), "utf8");
const key = (over: Partial<KeyboardEvent>) => ({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, key: "", code: "", target: null, ...over }) as KeyboardEvent;

beforeEach(() => {
  localStorage.clear();
  root.style.setProperty("--side-w", "280px");
  root.style.setProperty("--bench-w", "380px");
  useAppStore.setState({ mode: "code", sideOpen: true, sides: { code: true, bot: true }, workbenchOpen: false, workbenches: { code: false, bot: false }, navigationOpen: false });
});
afterEach(() => cleanup());

describe("R17.5 pane shortcuts", () => {
  it("maps Ctrl/⌘+B to the left pane and Ctrl/⌘+Alt+B / Ctrl/⌘+I to the right pane", () => {
    expect(paneShortcutFor(key({ ctrlKey: true, key: "b", code: "KeyB" }))).toBe("left");
    expect(paneShortcutFor(key({ ctrlKey: true, key: "и", code: "KeyB" }))).toBe("left");
    expect(paneShortcutFor(key({ metaKey: true, key: "b", code: "KeyB" }))).toBe("left");
    expect(paneShortcutFor(key({ ctrlKey: true, altKey: true, key: "b", code: "KeyB" }))).toBe("right");
    // macOS Option+B types "∫": the physical key code still matches.
    expect(paneShortcutFor(key({ metaKey: true, altKey: true, key: "∫", code: "KeyB" }))).toBe("right");
    expect(paneShortcutFor(key({ ctrlKey: true, key: "i", code: "KeyI" }))).toBe("right");
  });

  it("leaves other chords alone and keeps Ctrl+B as bold inside rich-text editors", () => {
    expect(paneShortcutFor(key({ key: "b", code: "KeyB" }))).toBeNull();
    expect(paneShortcutFor(key({ ctrlKey: true, shiftKey: true, key: "B", code: "KeyB" }))).toBeNull();
    expect(paneShortcutFor(key({ ctrlKey: true, altKey: true, key: "i", code: "KeyI" }))).toBeNull();
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    Object.defineProperty(editor, "isContentEditable", { value: true });
    expect(paneShortcutFor(key({ ctrlKey: true, key: "b", code: "KeyB", target: editor }))).toBeNull();
    editor.setAttribute("contenteditable", "");
    const inline = editor.appendChild(document.createElement("span"));
    expect(paneShortcutFor(key({ ctrlKey: true, key: "и", code: "KeyB", target: inline }))).toBeNull();
  });

  it("recognizes the two terminal chords by physical key without taking modified variants", () => {
    expect(paneShortcutFor(key({ ctrlKey: true, key: "о", code: "KeyJ" }))).toBe("terminalOrDetails");
    expect(paneShortcutFor(key({ ctrlKey: true, key: "Dead", code: "Backquote" }))).toBe("terminal");
    expect(paneShortcutFor(key({ ctrlKey: true, shiftKey: true, key: "J", code: "KeyJ" }))).toBeNull();
    expect(paneShortcutFor(key({ ctrlKey: true, altKey: true, key: "Dead", code: "Backquote" }))).toBeNull();
  });
});

describe("R17.5 collapse state persists per mode", () => {
  // RB2 (replaces "collapsing Code's left pane is remembered and does not touch Bot"): one shell has one
  // column, so collapsing it is remembered and holds whichever object is selected.
  it("collapsing the one left column is remembered and holds across selected objects", () => {
    useAppStore.getState().toggleSidebar();
    expect(useAppStore.getState().sideOpen).toBe(false);
    expect(loadLayout().code.sideOpen).toBe(false);
    expect(loadLayout().bot.sideOpen).toBe(false);
    useAppStore.getState().openConversation({ kind: "bot", botId: "b1" });
    expect(useAppStore.getState().sideOpen).toBe(false);
    useAppStore.getState().toggleSidebar();
    useAppStore.getState().openConversation({ kind: "code", roleId: "coder", sessionId: "s1" });
    expect(useAppStore.getState().sideOpen).toBe(true);
  });

  it("the right pane open state persists independently of the left", () => {
    useAppStore.getState().toggleWorkbench(true);
    const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}");
    expect(saved.code.benchOpen).toBe(true);
    expect(saved.code.sideOpen).toBe(true);
    useAppStore.getState().toggleWorkbench();
    expect(loadLayout().code.benchOpen).toBe(false);
  });

  it("breakpoints are 1100px (right drawer) and 760px (both drawers) everywhere", () => {
    expect(BENCH_DRAWER_QUERY).toBe("(max-width: 1100px)");
    expect(DRAWER_QUERY).toBe("(max-width: 760px)");
    const css = ["tokens.css", "workspace.css", "modes.css"].map(readCss).join("\n");
    expect(css).not.toMatch(/max-width:\s*(1060|720)px/);
    expect(css).toContain("(max-width: 1100px)");
    expect(css).toContain("(max-width: 760px)");
  });

  it("collapse motion respects reduced motion and the two modes skin separately", () => {
    const css = readCss("modes.css");
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*{[^}]*crane-navigation/);
    expect(css).toContain('[data-mode-stage="code"]');
    expect(css).toContain('[data-mode-stage="bot"]');
    expect(css).toContain(':root[data-theme="dark"] [data-mode-stage="code"]');
    expect(css).toContain(':root[data-theme="dark"] [data-mode-stage="bot"]');
  });
});

describe("R17.5 top-bar toggles", () => {
  it("both toggles expose aria-expanded and aria-controls for the active mode's panes", () => {
    render(<TopBar />);
    const left = document.getElementById("crane-nav-trigger")!;
    const right = document.getElementById("crane-workbench-trigger")!;
    expect(left.getAttribute("aria-controls")).toBe(paneIds("code").left);
    expect(right.getAttribute("aria-controls")).toBe(paneIds("code").right);
    expect(right.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(right);
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(right.getAttribute("aria-expanded")).toBe("true");
  });

  // RB2 (replaces "uses Bot wording and Bot pane ids in Bot mode"): the left toggle always controls the one
  // column; the right toggle follows the selected object's panel.
  it("with a Bot selected the left toggle still controls the one column and the right one the Bot panel", () => {
    useAppStore.setState({ mode: "bot" });
    render(<TopBar />);
    const left = document.getElementById("crane-nav-trigger")!;
    expect(left.getAttribute("aria-label")).toBe("隐藏侧栏");
    expect(left.getAttribute("aria-controls")).toBe(paneIds("code").left);
    expect(document.getElementById("crane-workbench-trigger")!.getAttribute("aria-controls")).toBe(paneIds("bot").right);
  });
});

describe("R17.5 resize handle", () => {
  it("points at its pane and double-click resets to the default width and persists it", () => {
    root.style.setProperty("--side-w", "400px");
    render(<div className="crane-workspace"><ResizablePane cssVar="--side-w" defaultWidth={PANE_LIMITS.code.side.default}
      minWidth={PANE_LIMITS.code.side.min} maxWidth={PANE_LIMITS.code.side.max} persistMode="code" controls={paneIds("code").left} /></div>);
    const sep = screen.getByRole("separator");
    expect(sep.getAttribute("aria-controls")).toBe(paneIds("code").left);
    fireEvent.doubleClick(sep);
    expect(root.style.getPropertyValue("--side-w")).toBe(`${PANE_LIMITS.code.side.default}px`);
    expect(loadLayout().code.side).toBe(PANE_LIMITS.code.side.default);
  });
});

describe("R17.5 distinct sidebars", () => {
  it("Code left pane: dense rows with status pills for approval and running", () => {
    render(<ProjectSidebar projects={[{ id: "p1", name: "网关服务", color: "#2563eb", monogram: "网", primaryRepo: "/r", repos: ["/r"], scripts: [] }]}
      threads={[
        { key: "c/a", roleId: "c", sessionId: "a", title: "部署", updated: Date.now(), running: true, pendingApprovals: 1, projectId: "p1" },
        { key: "c/b", roleId: "c", sessionId: "b", title: "构建", updated: Date.now(), running: true, projectId: "p1" },
        { key: "c/c", roleId: "c", sessionId: "c", title: "空闲线程", updated: Date.now(), running: false, projectId: "p1" },
      ]}
      roles={[{ id: "c", name: "码匠" }]} activeThreadKey="c/c" hasClosedThreads={false}
      onSelectThread={() => {}} onCloseThread={() => {}} onRestoreClosedThread={() => {}} onTogglePin={() => {}}
      onSnoozeThread={() => {}} onCreateThread={async () => {}} onProjectCreated={() => {}} onRunScript={() => {}} />);
    const aside = document.getElementById(paneIds("code").left)!;
    expect(aside.dataset.pane).toBe("code-left");
    expect(aside.querySelector('.crane-ui-badge[data-attention="needsYou"]')?.textContent).toBe("待审批");
    expect(aside.querySelector('.crane-ui-badge[data-attention="running"]')?.textContent).toBe("运行中");
    expect(aside.querySelector('[data-thread-key="c/c"]')?.getAttribute("data-selected")).toBe("true");
    expect(screen.getByRole("status").textContent).toContain("2 个运行中");
  });

  it("Bot collapsed left pane is an avatar rail, not hidden; it expands with the shared toggle", () => {
    useAppStore.setState({ mode: "bot", sideOpen: false, sides: { code: true, bot: false } });
    const onSelect = vi.fn();
    render(<><TopBar /><BotRosterRail
      bots={[{ id: "b1", name: "Grok", kind: "platform", pinned: true } as any, { id: "b2", name: "Muse", kind: "platform" } as any, { id: "p", name: "persona", kind: "persona" } as any]}
      rooms={[{ id: "r1", title: "发布会", members: ["b1", "b2", "x"], created: 0 }]}
      selection={{ kind: "bot", id: "b1" }} onSelect={onSelect} /></>);
    expect(screen.getByRole("navigation", { name: "Bot 列表（已收起）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Grok" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("button", { name: "persona" })).toBeNull();
    // iter-1203 群聊并入项目: rooms are project sessions, listed in their project — the Bot rail shows Bots only.
    expect(screen.queryByRole("button", { name: "房间 发布会" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Muse" }));
    expect(onSelect).toHaveBeenCalledWith({ kind: "bot", id: "b2" });
    expect(screen.queryByRole("button", { name: "展开 Bot 列表" })).toBeNull();
    const toggle = screen.getByRole("button", { name: "显示侧栏" });
    expect(toggle).toHaveClass("crane-nav-toggle-below");
    fireEvent.click(toggle);
    expect(useAppStore.getState().sideOpen).toBe(true);
  });

  it("room avatar cluster caps the faces and counts the rest", () => {
    const { container } = render(<RoomAvatarCluster members={["a", "b", "c", "d", "e"]} bots={[]} max={3} />);
    expect(container.querySelectorAll(".crane-room-cluster-face")).toHaveLength(3);
    expect(container.querySelector(".crane-room-cluster-more")?.textContent).toBe("+2");
  });

  it("Bot right pane: identity header first, segmented tabs that scroll instead of truncating", () => {
    render(<BotWorkbench activeBot={{ id: "b1", name: "Grok · 代码审查", kind: "platform", transport: "native", group: "工程", pinned: true } as any}
      activeRoom={null} mounts={[]} onMountsChanged={() => {}} onBotsChanged={() => {}} onQuoteToChat={() => {}} onClose={() => {}} />);
    const aside = document.getElementById(paneIds("bot").right)!;
    expect(aside.dataset.pane).toBe("bot-right");
    expect(aside.querySelector(".crane-bot-identity-name")?.textContent).toBe("Grok · 代码审查");
    const tabs = screen.getByRole("tablist", { name: "详情分区" });
    expect(tabs.className).toContain("crane-bot-tabs");
    // R17.6: tabs follow the platform (BotArk platformInspector); a native Crane bot gets 概览 / 资料库 / 智能体.
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["概览", "资料库", "智能体"]);
    const about = screen.getByRole("region", { name: "关于" });
    fireEvent.click(about.querySelector("button[aria-expanded]")!);
    expect(screen.getByRole("region", { name: "关于" }).textContent).toContain("工程");
    const css = readCss("modes.css");
    expect(css).toMatch(/\.crane-bot-tabs\s*{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/\.crane-code-tabs\s*{[^}]*overflow-x:\s*auto/);
  });
});
