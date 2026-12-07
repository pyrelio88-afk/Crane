// R2a 复审 2（docs/reviews/R2a-review.md）：S-1 环境筛选只作用于 Code 会话；S-2 删除确认 / 行被移走后的焦点；
// S-3 筛选弹层内容按需加载；N-3 项目头只显示计数；N-4 项目头 Shift+F10 不新建、Shift+Enter 新建；
// N-7 筛选或搜索时空分区折叠只剩区头；N-10 空闲空心圈对比度 ≥3:1（token）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotInput, CodeThreadInput, RoomInput } from "../features/sidebar/model.ts";
import { useSidebarSources, type SourceActions } from "../features/sidebar/sources.ts";
import { useSidebarFolding } from "../features/sidebar/ui-state.ts";
import { UnifiedSidebar } from "../features/sidebar/UnifiedSidebar.tsx";
import { FILTER_KEY, useSessionFilter } from "../features/sidebar/filter.ts";
import { FilterChips, SidebarFilterButton } from "../features/sidebar/SidebarFilter.tsx";
import { NEW_SESSION_IN_PROJECT_EVENT } from "../lib/nav-slots.ts";
import { useAppStore } from "../store/app-store.ts";

const NOW = Date.now();
const projects = [{ id: "p1", name: "网关" }];
const threads: CodeThreadInput[] = [
  { key: "coder/a", roleId: "coder", sessionId: "a", title: "修复登录页", updated: NOW - 60_000, running: true, projectId: "p1", worktree: { mode: "worktree" } },
  { key: "coder/b", roleId: "coder", sessionId: "b", title: "Fix flaky test", updated: NOW - 120_000, running: false },
  { key: "coder/d", roleId: "coder", sessionId: "d", title: "构建失败", updated: NOW - 300_000, running: false, failed: true },
  { key: "coder/e", roleId: "coder", sessionId: "e", title: "安静的会话", updated: NOW - 400_000, running: false },
];
const bots: BotInput[] = [
  { id: "grok", name: "测试 Grok", kind: "platform", presetId: "grok", lastActivityAt: NOW - 30_000 },
  { id: "dot", name: "Synthetic Dot", kind: "api", lastActivityAt: NOW - 10_000 },
];
const rooms: RoomInput[] = [{ id: "r1", title: "发布会", members: ["grok", "dot"], created: NOW - 1_000_000, updated: NOW - 50_000 }];
const roles = [{ id: "coder", runtime: { kind: "external", agent: "claude-code" } }];

/** Code source whose 延后 / 归档 really take the row out of the list, as AgentModeWorkspace does. */
function codeSource(remove: SourceActions["remove"] = vi.fn()) {
  const drop = (patch: (thread: CodeThreadInput) => CodeThreadInput | null) => (entry: { id: string }) => {
    const code = useSidebarSources.getState().code!;
    useSidebarSources.setState({ code: { ...code, threads: code.threads.flatMap((thread) => thread.key === entry.id ? [patch(thread)].filter(Boolean) as CodeThreadInput[] : [thread]) } });
  };
  const actions: SourceActions = {
    togglePin: vi.fn(), rename: vi.fn(), remove,
    snooze: drop((thread) => ({ ...thread, snoozedUntil: Date.now() + 3_600_000 })),
    archive: drop(() => null),
  };
  return { threads, projects, roles, activeKey: null, actions };
}

function seed(remove?: SourceActions["remove"]) {
  useAppStore.setState({ mode: "code", pendingDeletes: [] });
  useSidebarSources.setState({
    code: codeSource(remove),
    bot: { bots, rooms, running: [], activeKey: null, actions: { togglePin: vi.fn(), rename: vi.fn() } },
  });
}

function Host({ search = "" }: { search?: string }) {
  const folding = useSidebarFolding();
  const [filter, update] = useSessionFilter();
  const noop = () => {};
  return <div>
    <SidebarFilterButton filter={filter} onChange={update} />
    <FilterChips filter={filter} onChange={update} />
    <UnifiedSidebar search={search} folding={folding} filter={filter} slots={{ code: noop, codeActions: noop, bot: noop, botActions: noop }} />
  </div>;
}

const section = (id: string) => document.querySelector(`[data-section="${id}"]`) as HTMLElement;
const rowButton = (name: RegExp) => screen.getByRole("button", { name });
const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))); });

beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); useSidebarSources.setState({ code: null, bot: null }); });

describe("复审 2 S-1 「环境」只筛 Code 会话", () => {
  // iter-1203 群聊并入项目: the unfiled room (an old client's) is a row under 会话 now, not in a 群聊 section; env still never hides it.
  it("a 环境 value saved by the old Code list narrows Code sessions only: Bot rows and the session with members keep every row", () => {
    localStorage.setItem(FILTER_KEY, JSON.stringify({ group: "project", status: "all", env: "local" }));
    seed();
    render(<Host />);
    expect(within(section("bot")).getAllByRole("button", { name: /^(测试 Grok|Synthetic Dot)/ })).toHaveLength(2);
    expect(within(section("loose")).getByRole("button", { name: /^发布会/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^修复登录页/ })).toBeNull(); // the worktree session
    expect(rowButton(/^Fix flaky test/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清除环境筛选：本地" })).toBeInTheDocument();
  });
});

describe("复审 2 S-2 删除确认与行被移走后的焦点", () => {
  it("「删除…」 puts focus on its row before the confirm dialog opens, so cancelling / Esc hands focus back to that row", async () => {
    let focusedAtRemove: Element | null = null;
    seed(vi.fn(() => { focusedAtRemove = document.activeElement; }));
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除…" }));
    expect(focusedAtRemove).toBe(rowButton(/^Fix flaky test/));
    expect(document.activeElement).toBe(rowButton(/^Fix flaky test/));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("延后 1 小时 / 归档 take the row away: focus moves to the neighbouring row (a [data-sb-nav]), never <body>", async () => {
    seed();
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "延后 1 小时" }));
    await frame();
    expect(screen.queryByRole("button", { name: /^Fix flaky test/ })).toBeNull();
    expect(document.activeElement).toBe(rowButton(/^构建失败/));
    expect((document.activeElement as HTMLElement).tabIndex).toBe(0);
    // The last row of the column (会话; nothing follows it since the Bot 库 head is gone): the row before it takes focus.
    fireEvent.click(screen.getByRole("button", { name: "更多操作 安静的会话" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "归档" }));
    await frame();
    expect(screen.queryByRole("button", { name: /^安静的会话/ })).toBeNull();
    expect(document.activeElement).toHaveAttribute("data-sb-nav");
    expect(document.activeElement?.closest('[data-section="loose"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe("复审 2 S-3 筛选弹层内容按需加载", () => {
  it("the shell's filter module does not import the fields statically; opening shows a placeholder, then the fields", async () => {
    const source = readFileSync(join(process.cwd(), "src", "features", "sidebar", "SidebarFilter.tsx"), "utf8");
    expect(source).not.toMatch(/^import[^;]*from "\.\/FilterFields\.tsx"/m);
    expect(source).toMatch(/lazy\(/);
    seed();
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "筛选与分组" }));
    const dialog = screen.getByRole("dialog", { name: "筛选与分组" });
    const radios = await within(dialog).findAllByRole("radiogroup");
    expect(radios.map((group) => group.getAttribute("aria-label"))).toEqual(["分组", "状态", "环境"]);
    expect(dialog.querySelector(".crane-sb-filter-hold")).toBeNull();
  });
});

describe("复审 2 N-3 / N-4 项目头", () => {
  it("N-3: a project head shows its count only, no status dot (mock)", () => {
    seed();
    render(<Host />);
    const head = screen.getByRole("button", { name: /^网关/ });
    expect(head.querySelector(".crane-ui-status-dot")).toBeNull();
    expect(within(head).getByLabelText("1 个对话")).toHaveTextContent("1");
  });

  it("N-4: Shift+F10 / the menu key on a project head start nothing; Shift+Enter (aria-keyshortcuts) starts 在此项目新建会话", () => {
    seed();
    render(<Host />);
    const created = vi.fn();
    window.addEventListener(NEW_SESSION_IN_PROJECT_EVENT, created);
    const head = screen.getByRole("button", { name: /^网关/ });
    expect(head).toHaveAttribute("aria-keyshortcuts", "Shift+Enter");
    head.focus();
    fireEvent.keyDown(head, { key: "F10", shiftKey: true });
    fireEvent.keyDown(head, { key: "ContextMenu" });
    expect(created).not.toHaveBeenCalled();
    expect(head).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(head, { key: "Enter", shiftKey: true });
    expect(created).toHaveBeenCalledTimes(1);
    expect((created.mock.calls[0][0] as CustomEvent).detail).toEqual({ projectId: "p1" });
    window.removeEventListener(NEW_SESSION_IN_PROJECT_EVENT, created);
  });
});

describe("复审 2 N-7 筛选 / 搜索时空分区只剩区头", () => {
  it("sections holding a match open; Bot folds to its head and the others holding none are hidden whole, consistently", () => {
    localStorage.setItem(FILTER_KEY, JSON.stringify({ group: "project", status: "failed", env: "all" }));
    seed();
    render(<Host />);
    expect(screen.getByRole("button", { name: "Bot" })).toHaveAttribute("aria-expanded", "false");
    // Lean column (2026-12-03): an empty section other than Bot shows no head at all.
    expect(document.querySelector('[data-section="room"]')).toBeNull(); // iter-1203: no 群聊 section at all
    expect(section("code")).toHaveAttribute("hidden");
    expect(screen.queryByRole("button", { name: "群聊" })).toBeNull();
    expect(section("bot").querySelector(".crane-sb-row")).toBeNull();
    expect(screen.getByRole("button", { name: "会话" })).toHaveAttribute("aria-expanded", "true");
    expect(rowButton(/^构建失败/)).toBeVisible();
    cleanup();
    localStorage.clear();
    seed();
    render(<Host search="发布" />);
    // iter-1203: the matching session with members is under 会话 (unfiled); 项目 holds no match and hides whole.
    expect(screen.getByRole("button", { name: "会话" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Bot" })).toHaveAttribute("aria-expanded", "false");
    expect(section("code")).toHaveAttribute("hidden");
  });
});

describe("复审 2 N-10 空闲空心圈对比度", () => {
  const hex = (value: string) => [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const luminance = (value: string) => { const [r, g, b] = hex(value); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

  it("the idle ring is drawn at full strength in an ink token, ≥3:1 on the sidebar, hover and selected fills (light and dark)", () => {
    const css = readFileSync(join(process.cwd(), "src", "components", "ui", "status-dot.css"), "utf8");
    const idle = css.match(/\.crane-ui-status-dot\[data-attention="idle"\]\s*\{([^}]*)\}/)![1];
    expect(idle).toMatch(/border:[^;]*var\(--fg-3\)/);
    expect(idle).not.toMatch(/opacity/);
    const tokens = readFileSync(join(process.cwd(), "src", "styles", "tokens.css"), "utf8");
    expect(tokens).toMatch(/--fg-3:\s*var\(--cr-ink-3\)/);
    const values = (name: string) => [...tokens.matchAll(new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`, "g"))].map((match) => match[1]);
    const [inkLight, inkDark] = values("--cr-ink-3");
    const [sideLight, sideDark] = values("--cr-side");
    const [hoverLight, hoverDark] = values("--cr-hover");
    const [fillLight, fillDark] = values("--cr-fill-2");
    for (const ground of [sideLight, hoverLight, fillLight]) expect(contrast(inkLight, ground)).toBeGreaterThanOrEqual(3);
    for (const ground of [sideDark, hoverDark, fillDark]) expect(contrast(inkDark, ground)).toBeGreaterThanOrEqual(3);
  });
});
