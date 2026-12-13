// R2a 复审修复轮（S-1..S-4 + mock ③⑧）：新侧栏补回延后 / 删除… / Bot 未读点 / 会话筛选；「…」再点关闭；
// roving tabindex 与改名后焦点回行；跨组件事件名集中在 lib/nav-slots.ts；行尾时间 + 状态点；空分区无占位文字。
import React from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSidebar, type BotInput, type CodeThreadInput, type RoomInput } from "../features/sidebar/model.ts";
import { useSidebarSources, type SourceActions } from "../features/sidebar/sources.ts";
import { useSidebarFolding } from "../features/sidebar/ui-state.ts";
import { UnifiedSidebar } from "../features/sidebar/UnifiedSidebar.tsx";
import { FILTER_KEY, filterNarrows, readSessionFilter, useSessionFilter } from "../features/sidebar/filter.ts";
import { FilterChips, SidebarFilterButton } from "../features/sidebar/SidebarFilter.tsx";
import { syncRovingTabStop } from "../features/sidebar/roving.ts";
import { BOT_SEEN_KEY, isBotUnread, useBotSeen } from "../lib/bot-seen.ts";
import * as navSlots from "../lib/nav-slots.ts";
import { Popover } from "../components/ui/Popover.tsx";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { useAppStore } from "../store/app-store.ts";

const NOW = Date.UTC(2026, 5, 1, 2, 0, 0);
const projects = [{ id: "p1", name: "网关" }, { id: "p2", name: "空项目" }];
const threads: CodeThreadInput[] = [
  { key: "coder/a", roleId: "coder", sessionId: "a", title: "修复登录页", updated: NOW - 60_000, running: true, projectId: "p1", worktree: { mode: "worktree" } },
  { key: "coder/b", roleId: "coder", sessionId: "b", title: "Fix flaky test", updated: NOW - 120_000, running: false, pendingApprovals: 1 },
  { key: "coder/d", roleId: "coder", sessionId: "d", title: "构建失败", updated: NOW - 300_000, running: false, failed: true },
  { key: "coder/e", roleId: "coder", sessionId: "e", title: "安静的会话", updated: NOW - 400_000, running: false },
];
const bots: BotInput[] = [
  { id: "grok", name: "测试 Grok", kind: "platform", presetId: "grok", updatedAt: NOW - 30_000, lastActivityAt: NOW - 30_000 },
  { id: "dot", name: "Synthetic Dot", kind: "api", lastActivityAt: NOW - 10_000 },
];
// iter-1203 群聊并入项目: the room is a session with members filed in project p1.
const rooms: RoomInput[] = [{ id: "r1", title: "发布会", members: ["grok", "dot", "x"], created: NOW - 1_000_000, updated: NOW - 50_000, projectId: "p1" }];
const roles = [{ id: "coder", runtime: { kind: "external", agent: "claude-code" } }];
const keysOf = (model: ReturnType<typeof buildSidebar>) =>
  // iter-1203: no groups (群聊 merged into 项目); a room is a row in its project or under 会话.
  [...model.bots, ...model.projects.flatMap((group) => group.entries), ...model.recents].map((entry) => entry.key);

const codeActions = { togglePin: vi.fn(), archive: vi.fn(), rename: vi.fn(), snooze: vi.fn(), remove: vi.fn() } satisfies SourceActions;
const botActions = { togglePin: vi.fn(), moveToProject: vi.fn(), rename: vi.fn() } satisfies SourceActions;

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

function seed(extra: { unread?: string[]; running?: string[] } = {}) {
  useAppStore.setState({ mode: "code", pendingDeletes: [] });
  useSidebarSources.setState({
    code: { threads, projects, roles, activeKey: "coder/a", actions: codeActions },
    bot: { bots, rooms, running: extra.running ?? [], unread: extra.unread, activeKey: null, actions: botActions },
  });
}

const rowOf = (name: RegExp) => screen.getByRole("button", { name }).closest(".crane-sb-row") as HTMLElement;
const navItems = () => [...document.querySelectorAll<HTMLElement>("[data-sb-nav]")];

beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); useSidebarSources.setState({ code: null, bot: null }); });

describe("S-1 会话筛选：旧 ProjectSidebar 的筛选搬进新侧栏，localStorage 键与值不改", () => {
  it("reads crane_code_session_filter_v1 exactly as the old list wrote it; unknown values fall back to their default", () => {
    expect(FILTER_KEY).toBe("crane_code_session_filter_v1");
    localStorage.setItem(FILTER_KEY, JSON.stringify({ group: "recent", status: "failed", env: "worktree" }));
    expect(readSessionFilter()).toEqual({ group: "recent", status: "failed", env: "worktree" });
    localStorage.setItem(FILTER_KEY, JSON.stringify({ status: "attention", env: "cloud", group: 3 }));
    expect(readSessionFilter()).toEqual({ group: "project", status: "attention", env: "all" });
    expect(filterNarrows({ group: "recent", status: "all", env: "all" })).toBe(false);
  });

  it("buildSidebar: status narrows every kind by attention, 环境 narrows only Code sessions (Bot/群聊 untouched), 按时间 drops project grouping", () => {
    const base = { threads, projects, bots, rooms, roles, now: NOW, running: ["grok"] };
    const failed = buildSidebar({ ...base, filter: { group: "project", status: "failed", env: "all" } });
    expect(keysOf(failed)).toEqual(["code:coder/d"]);
    const active = buildSidebar({ ...base, filter: { group: "project", status: "active", env: "all" } });
    expect(keysOf(active)).toEqual(["bot:grok", "code:coder/a", "code:coder/b"]);
    const worktree = buildSidebar({ ...base, filter: { group: "project", status: "all", env: "worktree" } });
    // 复审 2 S-1（行为修正，不是削弱）：环境只筛有环境的对象。旧筛选只作用于 Code 列表、从不碰 Bot 列表；
    // 旧版存过 env=local/worktree 的用户升级后 Bot 区和群聊区不能被清空。所以 Code 只剩 worktree 会话，Bot 和群聊原样保留。
    // iter-1203: the room now sits in its project (p1, by time) instead of a 群聊 section; env still never hides it.
    expect(keysOf(worktree)).toEqual(["bot:grok", "bot:dot", "room:r1", "code:coder/a"]);
    expect(worktree.projects.map((group) => group.project.id)).toEqual(["p1"]); // the empty project hides while filtering
    const byTime = buildSidebar({ ...base, filter: { group: "recent", status: "all", env: "all" } });
    expect(byTime.projects).toEqual([]);
    // iter-1203: 按时间 lists every conversation, the session with members (room) included, since it is no longer a section of its own.
    expect(byTime.recents.map((entry) => entry.key)).toEqual(["room:r1", "code:coder/a", "code:coder/b", "code:coder/d", "code:coder/e"]);
  });

  it("the shell's 「筛选与分组」 button narrows the list, persists the same key/values, shows removable chips", async () => {
    seed();
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "筛选与分组" }));
    const dialog = screen.getByRole("dialog", { name: "筛选与分组" });
    // The fields load on first open (复审 2 S-3), so wait for them; the dialog itself is there at once.
    expect(within(await within(dialog).findByRole("radiogroup", { name: "环境" })).getByRole("radio", { name: "云端" })).toBeDisabled();
    fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "状态" })).getByRole("radio", { name: "失败" }));
    expect(JSON.parse(localStorage.getItem(FILTER_KEY)!)).toEqual({ group: "project", status: "failed", env: "all" });
    expect(screen.getByRole("button", { name: /^构建失败/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Fix flaky test/ })).toBeNull();
    expect(document.querySelector('[data-section="bot"] .crane-sb-row')).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "清除状态筛选：失败" }));
    expect(screen.getByRole("button", { name: /^Fix flaky test/ })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(FILTER_KEY)!).status).toBe("all");
  });

  it("lean column: 状态 offers 未读 / 运行中 (replacing a 最近 list), and the popover opens the 已归档 view", async () => {
    seed({ unread: ["dot"], running: ["grok"] });
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "筛选与分组" }));
    const status = await screen.findByRole("radiogroup", { name: "状态" });
    expect(within(status).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["全部", "未读", "运行中", "需处理", "失败"]);
    fireEvent.click(within(status).getByRole("radio", { name: "未读" }));
    expect(JSON.parse(localStorage.getItem(FILTER_KEY)!).status).toBe("unread");
    const titles = () => [...document.querySelectorAll(".crane-sb-row .crane-sb-title")].map((node) => node.textContent);
    expect(titles()).toEqual(["Synthetic Dot"]);
    fireEvent.click(within(status).getByRole("radio", { name: "运行中" }));
    expect(titles()).toEqual(["测试 Grok", "修复登录页"]);
    const views: unknown[] = [];
    const onView = (event: Event) => views.push((event as CustomEvent).detail?.view);
    window.addEventListener(navSlots.SHOW_CODE_VIEW_EVENT, onView);
    fireEvent.click(screen.getByRole("button", { name: "已归档" }));
    expect(views).toEqual(["archived"]);
    expect(screen.queryByRole("dialog", { name: "筛选与分组" })).toBeNull();
    window.removeEventListener(navSlots.SHOW_CODE_VIEW_EVENT, onView);
  });

  it("a filter that matches nothing says so; the old list mounted beside it follows the same value", async () => {
    seed();
    const base = {
      projects: [], roles: [{ id: "c", name: "码匠" }], activeThreadKey: null, hasClosedThreads: false,
      onSelectThread: () => {}, onCloseThread: () => {}, onRestoreClosedThread: () => {}, onTogglePin: () => {}, onSnoozeThread: () => {},
      onCreateThread: async () => {}, onProjectCreated: () => {}, onRunScript: () => {},
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ prs: [] })));
    render(<><Host /><ProjectSidebar {...base} threads={[{ key: "c/x", roleId: "c", sessionId: "x", title: "旧列表会话", updated: NOW, running: false } as never]} /></>);
    const [shellButton] = screen.getAllByRole("button", { name: "筛选与分组" });
    fireEvent.click(shellButton);
    fireEvent.click(within(await screen.findByRole("radiogroup", { name: "环境" })).getByRole("radio", { name: "Worktree" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "状态" })).getByRole("radio", { name: "失败" }));
    expect(screen.getByTestId("sidebar-search-empty")).toHaveTextContent("没有匹配筛选的对话");
    // The old list read the same store: its own chips show the shared filter.
    expect(screen.getAllByRole("button", { name: "清除状态筛选：失败" })).toHaveLength(2);
    vi.unstubAllGlobals();
  });
});

describe("S-1 行菜单：「延后」与「删除…」沿用旧 Code 列表的逻辑与确认", () => {
  it("Code rows offer 延后 1 小时 and 删除… (danger, after a separator); they call the source's snooze / remove", async () => {
    seed();
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    const menu = await screen.findByRole("menu", { name: "Fix flaky test 操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(["重命名", "置顶", "延后 1 小时", "归档", "删除…"]);
    expect(within(menu).getByRole("separator")).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "延后 1 小时" }));
    expect(codeActions.snooze).toHaveBeenCalledWith(expect.objectContaining({ key: "code:coder/b" }));
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    const remove = (await screen.findByRole("menuitem", { name: "删除…" }));
    expect(remove).toHaveAttribute("data-danger", "true");
    fireEvent.click(remove);
    expect(codeActions.remove).toHaveBeenCalledWith(expect.objectContaining({ key: "code:coder/b" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("a running session cannot be deleted (disabled, says why); rooms get 删除 but no 归档; a Bot row gets 归档 / 删除 Bot but no 延后", async () => {
    seed();
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 修复登录页" }));
    const remove = await screen.findByRole("menuitem", { name: "删除…" });
    expect(remove).toBeDisabled();
    expect(remove).toHaveAttribute("title", "运行中的会话不能删除");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    // Spec §4 round: the Bot 库 section (whose own row menu had 归档 Bot / 删除 Bot) is gone, so the Bot row carries them.
    fireEvent.click(within(document.querySelector('[data-section="bot"]') as HTMLElement).getByRole("button", { name: "更多操作 测试 Grok" }));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((item) => item.textContent?.trim());
    expect(items).not.toContain("删除…");
    expect(items).toContain("删除 Bot");
    expect(items).toContain("归档");
    expect(items).not.toContain("延后 1 小时");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.click(within(document.querySelector('[data-project="p1"]') as HTMLElement).getByRole("button", { name: "更多操作 发布会" })); // iter-1203: in its project
    const roomItems = within(screen.getByRole("menu")).getAllByRole("menuitem").map((item) => item.textContent?.trim());
    // iter-1203 (user: 群聊无法删除): a room row now carries 「删除」 (undoable, see iter1203-room-delete.test.tsx); still no 归档.
    expect(roomItems).toContain("删除");
    expect(roomItems).not.toContain("删除…");
    expect(roomItems).not.toContain("归档");
  });

  it("a Bot row's 归档 PATCHes { archived: true }; 删除 Bot hides it at once and sends DELETE only after the undo window", async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<[string, string]> = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push([String(url), `${init?.method ?? "GET"} ${init?.body ?? ""}`]); return Response.json({ ok: true }); }));
      seed();
      useAppStore.setState({ pendingDeletes: [] });
      render(<Host />);
      const bot = () => within(document.querySelector('[data-section="bot"]') as HTMLElement);
      fireEvent.click(bot().getByRole("button", { name: "更多操作 测试 Grok" }));
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "归档" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(calls).toContainEqual(["/api/bots/grok", 'PATCH {"archived":true}']);
      fireEvent.click(bot().getByRole("button", { name: "更多操作 测试 Grok" }));
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除 Bot" }));
      expect(useAppStore.getState().pendingDeletes).toContain("grok");
      expect(bot().queryByRole("button", { name: /^测试 Grok/ })).toBeNull();
      expect(calls.some(([url, how]) => url === "/api/bots/grok" && how.startsWith("DELETE"))).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
      expect(calls.some(([url, how]) => url === "/api/bots/grok" && how.startsWith("DELETE"))).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      useAppStore.setState({ pendingDeletes: [] });
    }
  });

  it("「删除…」 reaches the old list's own confirm dialog through DELETE_SESSION_EVENT (running sessions never)", async () => {
    const onDelete = vi.fn(async () => {});
    const receipt = { roleId: "c", sessionId: "x", revision: "b".repeat(64) };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => Response.json(url.endsWith("/sessions/x/removal")
      ? init?.method === "DELETE" ? { ...receipt, ok: true } : { ...receipt, title: "可删的会话", updated: NOW } : { prs: [] })));
    render(<ProjectSidebar projects={[]} roles={[{ id: "c", name: "码匠" }]} activeThreadKey={null} hasClosedThreads={false}
      onSelectThread={() => {}} onCloseThread={() => {}} onRestoreClosedThread={() => {}} onTogglePin={() => {}} onSnoozeThread={() => {}}
      onCreateThread={async () => {}} onProjectCreated={() => {}} onRunScript={() => {}} onDeleteThread={onDelete}
      threads={[
        { key: "c/x", roleId: "c", sessionId: "x", title: "可删的会话", updated: NOW, running: false },
        { key: "c/y", roleId: "c", sessionId: "y", title: "跑着的会话", updated: NOW, running: true },
      ] as never} />);
    act(() => { window.dispatchEvent(new CustomEvent(navSlots.DELETE_SESSION_EVENT, { detail: { key: "c/y" } })); });
    expect(screen.queryByTestId("thread-delete-confirm")).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent(navSlots.DELETE_SESSION_EVENT, { detail: { key: "c/x" } })); });
    expect(screen.getByTestId("thread-delete-confirm")).toHaveTextContent("确定删除「可删的会话」吗？");
    await waitFor(() => expect(screen.getByRole("button", { name: "删除" })).toBeEnabled());
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "删除" })); });
    expect(onDelete).toHaveBeenCalledWith("c/x");
    vi.unstubAllGlobals();
  });
});

describe("S-1 Bot 区未读点：旧 Bot 列表的 crane_bot_seen_v1 规则搬到 lib/bot-seen", () => {
  it("isBotUnread: newer activity than last seen; never the open Bot; never a Bot not seen yet", () => {
    expect(BOT_SEEN_KEY).toBe("crane_bot_seen_v1");
    const seen = { a: 100 };
    expect(isBotUnread({ id: "a", lastActivityAt: 200 }, seen, null)).toBe(true);
    expect(isBotUnread({ id: "a", lastActivityAt: 200 }, seen, "a")).toBe(false);
    expect(isBotUnread({ id: "a", lastActivityAt: 50 }, seen, null)).toBe(false);
    expect(isBotUnread({ id: "b", lastActivityAt: 200 }, seen, null)).toBe(false);
  });

  it("useBotSeen: first sight counts as read, later activity is unread, opening the Bot marks it read (same storage key)", () => {
    const first = [{ id: "a", lastActivityAt: 100 }];
    const { result, rerender } = renderHook(({ list, open }) => useBotSeen(list, open), { initialProps: { list: first, open: null as string | null } });
    expect(result.current(first[0])).toBe(false);
    expect(JSON.parse(localStorage.getItem(BOT_SEEN_KEY)!)).toEqual({ a: 100 });
    const later = [{ id: "a", lastActivityAt: 500 }];
    rerender({ list: later, open: null });
    expect(result.current(later[0])).toBe(true);
    rerender({ list: later, open: "a" });
    expect(result.current(later[0])).toBe(false);
    expect(JSON.parse(localStorage.getItem(BOT_SEEN_KEY)!).a).toBeGreaterThanOrEqual(500);
  });

  it("an unread Bot's row shows the 需要你 dot in the Bot section; running still wins", () => {
    expect(keysOf(buildSidebar({ threads: [], projects: [], bots, rooms: [], now: NOW, unread: ["dot"] }))).toEqual(["bot:grok", "bot:dot"]);
    seed({ unread: ["dot", "grok"], running: ["grok"] });
    render(<Host />);
    const section = document.querySelector('[data-section="bot"]') as HTMLElement;
    const dot = within(section).getByRole("button", { name: /^Synthetic Dot/ });
    expect(dot).toHaveTextContent("（需要你）");
    expect(dot.closest(".crane-sb-row")).toHaveAttribute("data-attention", "needsYou");
    expect(dot.querySelector('.crane-ui-status-dot[data-attention="needsYou"]')).not.toBeNull();
    expect(within(section).getByRole("button", { name: /^测试 Grok/ }).closest(".crane-sb-row")).toHaveAttribute("data-attention", "running");
  });
});

describe("S-2 行菜单打开时再点「…」关闭", () => {
  it("pointerdown + click on the open menu's own trigger closes it (no close-then-reopen)", async () => {
    seed();
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "更多操作 Fix flaky test" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    await screen.findByRole("menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    // Elsewhere still closes it.
    fireEvent.click(trigger);
    await screen.findByRole("menu");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // R2b-1: usePopoverDismiss was folded into the Popover primitive; same contract, asserted on the primitive.
  it("Popover ignores pointerdown on the trigger, closes on outside pointerdown and Escape", () => {
    const onClose = vi.fn();
    function Probe() {
      const trigger = React.useRef<HTMLButtonElement>(null);
      return <><button ref={trigger} type="button">t</button><Popover open onClose={onClose} triggerRef={trigger}>pop</Popover><span>out</span></>;
    }
    render(<Probe />);
    fireEvent.pointerDown(screen.getByText("t"));
    fireEvent.pointerDown(screen.getByText("pop"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByText("out"));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("S-3 roving tabindex：整列一个 Tab 停靠点，改名后焦点回到该行", () => {
  it("exactly one [data-sb-nav] has tabIndex 0 — the open conversation first; it follows focus and arrow keys", () => {
    seed();
    render(<Host />);
    const zero = () => navItems().filter((item) => item.tabIndex === 0);
    expect(zero()).toHaveLength(1);
    expect(zero()[0]).toHaveAttribute("aria-current", "page");
    const active = zero()[0];
    active.focus();
    fireEvent.keyDown(active, { key: "ArrowDown" });
    const next = document.activeElement as HTMLElement;
    expect(next).not.toBe(active);
    expect(zero()).toEqual([next]);
    expect(active.tabIndex).toBe(-1);
    fireEvent.keyDown(next, { key: "Home" });
    expect(zero()).toEqual([screen.getByRole("button", { name: "Bot", expanded: true })]);
    // Row 「…」 buttons and project 新建会话 buttons are not extra tab stops.
    expect([...document.querySelectorAll<HTMLElement>(".crane-sb-row .crane-sb-more, .crane-sb-project-head .crane-sb-more")].every((button) => button.tabIndex === -1)).toBe(true);
  });

  it("when the tab stop is folded away it moves to a visible item; with no open conversation the first item holds it", async () => {
    seed();
    render(<Host />);
    const row = screen.getByRole("button", { name: /^Fix flaky test/ });
    row.focus();
    expect(row.tabIndex).toBe(0);
    const recentHead = screen.getByRole("button", { name: "会话", expanded: true });
    fireEvent.click(recentHead);
    await act(async () => {}); // MutationObserver delivers asynchronously
    const zero = navItems().filter((item) => item.tabIndex === 0);
    expect(zero).toHaveLength(1);
    expect(zero[0].closest("[hidden]")).toBeNull();
    // Pure helper: nothing open and nothing focused → the first navigable item.
    const root = document.createElement("div");
    root.innerHTML = '<button data-sb-nav tabindex="-1">a</button><div hidden><button data-sb-nav tabindex="0">b</button></div><button data-sb-nav tabindex="-1">c</button>';
    syncRovingTabStop(root);
    expect([...root.querySelectorAll<HTMLElement>("[data-sb-nav]")].map((item) => item.tabIndex)).toEqual([0, -1, -1]);
  });

  it("Shift+F10 (or the context-menu key) on a row opens its 「…」 menu", async () => {
    seed();
    render(<Host />);
    const row = screen.getByRole("button", { name: /^Fix flaky test/ });
    expect(row).toHaveAttribute("aria-keyshortcuts", "Shift+F10");
    row.focus();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    expect(await screen.findByRole("menu", { name: "Fix flaky test 操作" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(row, { key: "ContextMenu" });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("after a rename is saved (Enter) or cancelled (Esc) focus returns to that row, which keeps the tab stop", async () => {
    seed();
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "对话名称" });
    fireEvent.change(input, { target: { value: "稳定测试" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(codeActions.rename).toHaveBeenCalledWith(expect.objectContaining({ key: "code:coder/b" }), "稳定测试");
    const row = screen.getByRole("button", { name: /^Fix flaky test/ });
    expect(document.activeElement).toBe(row);
    expect(row.tabIndex).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "对话名称" }), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Fix flaky test/ }));
  });

  it("after the 「…」 menu closes on Escape, arrow keys still move from that row", async () => {
    seed();
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "更多操作 Fix flaky test" });
    fireEvent.click(trigger);
    await screen.findByRole("menu");
    // N-2: really press Esc and let the Menu primitive hand focus back, instead of focusing by hand.
    expect(document.activeElement).not.toBe(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))); });
    expect(document.activeElement).toBe(trigger);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(document.activeElement).toHaveTextContent("构建失败");
  });
});

describe("S-4 跨组件事件名统一在 lib/nav-slots.ts", () => {
  it("exports every window event name with its value unchanged", () => {
    expect({
      NEW_THREAD_EVENT: navSlots.NEW_THREAD_EVENT, ADD_BOT_EVENT: navSlots.ADD_BOT_EVENT, NEW_ROOM_EVENT: navSlots.NEW_ROOM_EVENT,
      NEW_SESSION_IN_PROJECT_EVENT: navSlots.NEW_SESSION_IN_PROJECT_EVENT, DELETE_SESSION_EVENT: navSlots.DELETE_SESSION_EVENT,
      BOT_BACKUP_EVENT: navSlots.BOT_BACKUP_EVENT, OPEN_TOOL_EVENT: navSlots.OPEN_TOOL_EVENT, BOT_RUNNING_EVENT: navSlots.BOT_RUNNING_EVENT,
      OPEN_BOT_WEB_EVENT: navSlots.OPEN_BOT_WEB_EVENT, BOT_PERMISSIONS_CHANGED_EVENT: navSlots.BOT_PERMISSIONS_CHANGED_EVENT, EDIT_BOT_EVENT: navSlots.EDIT_BOT_EVENT,
    }).toEqual({
      NEW_THREAD_EVENT: "crane:new-thread", ADD_BOT_EVENT: "crane:open-add-bot", NEW_ROOM_EVENT: "crane:open-new-room",
      NEW_SESSION_IN_PROJECT_EVENT: "crane:new-session", DELETE_SESSION_EVENT: "crane:delete-session",
      BOT_BACKUP_EVENT: "crane:open-bot-backup", OPEN_TOOL_EVENT: "crane:open-tool", BOT_RUNNING_EVENT: "crane:bot-running",
      OPEN_BOT_WEB_EVENT: "crane:open-bot-web", BOT_PERMISSIONS_CHANGED_EVENT: "crane:bot-permissions-changed", EDIT_BOT_EVENT: "crane:edit-bot",
    });
  });

  it("no source file outside lib/nav-slots.ts spells a crane: event name (dispatch or listen)", () => {
    const root = join(process.cwd(), "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { if (name !== "__tests__") walk(path); } else if (/\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(root);
    const offenders = files.filter((file) => !file.endsWith(join("lib", "nav-slots.ts")))
      .filter((file) => /(CustomEvent(<[^>]*>)?|EventListener)\(\s*["'`]crane:/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file).replace(/\\/g, "/"));
    expect(offenders).toEqual([]);
  });
});

describe("mock ③ 行尾时间 + 状态点、⑧ 空分区无占位文字", () => {
  it("every row ends with its time and a status dot; 空闲 is the hollow dot", () => {
    seed();
    render(<Host />);
    const quiet = rowOf(/^安静的会话/);
    expect(quiet.querySelector(".crane-sb-time")?.textContent).not.toBe("");
    expect(quiet.querySelector('.crane-ui-status-dot[data-attention="idle"]')).not.toBeNull();
    const running = rowOf(/^修复登录页/);
    expect(running.querySelector(".crane-sb-time")).not.toBeNull();
    expect(running.querySelector('.crane-ui-status-dot[data-attention="running"]')).not.toBeNull();
    // time sits before the dot, as in the mock
    const main = running.querySelector(".crane-sb-main")!;
    const order = [...main.children].map((child) => child.className);
    expect(order.findIndex((name) => name.includes("crane-sb-time"))).toBeLessThan(order.findIndex((name) => name.includes("crane-sb-dot")));
  });

  it("empty sections and empty projects show only their head: no 「还没有…」 lines", () => {
    useAppStore.setState({ mode: "code", pendingDeletes: [] });
    useSidebarSources.setState({
      code: { threads: [], projects, roles, activeKey: null, actions: codeActions },
      bot: { bots: [], rooms: [], running: [], activeKey: null, actions: botActions },
    });
    render(<Host />);
    expect(document.body.textContent).not.toMatch(/还没有/);
    expect(document.querySelector(".crane-sb-empty")).toBeNull();
    expect(screen.getByRole("button", { name: /^空项目/ })).toBeInTheDocument();
    expect(document.querySelector('[data-project="p2"] .crane-sb-row')).toBeNull();
  });
});
