import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { DESKTOP_CASCADE_QUERY, isInSubmenuTriangle } from "../components/ui/Menu.tsx";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { useAppStore } from "../store/app-store.ts";
import { NavSlotsContext, useNavSlots, selectedKindOf, ADD_BOT_EVENT, ADD_PROJECT_EVENT, NEW_ROOM_EVENT, NEW_THREAD_EVENT, SHOW_CODE_VIEW_EVENT } from "../lib/nav-slots.ts";
import { createPortal } from "react-dom";
import { showCodeView } from "../features/sidebar/code-view.ts";
import { useSidebarSources } from "../features/sidebar/sources.ts";

// The real workspaces are heavy; these stand-ins portal a list into the shell slots exactly as the real ones do,
// and report whether they were asked to draw the main area.
vi.mock("../modes/agent/AgentModeWorkspace.tsx", () => ({
  AgentModeWorkspace: () => {
    const slots = useNavSlots();
    return <>
      {slots?.code && createPortal(<div data-testid="code-list">threads:{slots.search}</div>, slots.code)}
      <main data-testid="code-main">Code thread view</main>
    </>;
  },
}));
vi.mock("../modes/bot/BotModeWorkspace.tsx", () => ({
  BotModeWorkspace: ({ active }: { active?: boolean }) => {
    const slots = useNavSlots();
    return <>
      {slots?.bot && createPortal(<div data-testid="bot-list">bots:{slots.search}</div>, slots.bot)}
      {active && <main data-testid="bot-main">Bot stage</main>}
    </>;
  },
}));
vi.mock("../components/FlowDownKit.tsx", () => ({ EvaluationRunnerModal: () => null, CommandPaletteModal: () => null, SettingsModal: () => null }));
vi.mock("../components/BotPoolModal.tsx", () => ({ BotPoolModal: () => null }));
vi.mock("../components/QuotaConsoleModal.tsx", () => ({ QuotaConsoleModal: () => null }));
vi.mock("../lib/api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api.ts")>()),
  connectEventBus: () => () => {},
}));

const json = (path: string) => {
  if (path === "/api/settings") return Response.json({ values: { language: "zh-CN" } });
  if (path === "/api/approvals") return Response.json([]);
  return Response.json({});
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("crane_token", "test-device");
  useAppStore.setState({
    mode: "code", paired: false, approvals: [], quotas: null, botPoolSummary: null, current: { code: null, bot: null },
    returnTo: null, quotaOpen: false, botPoolOpen: false, paletteOpen: false, settingsOpen: false, openOverlayCount: 0, sideOpen: true,
  });
  vi.stubGlobal("fetch", vi.fn(async (path: string) => json(path)));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("RB2 one shell", () => {
  it("has one topbar with no Code/Bot switch; it names the selected object, centred", () => {
    useAppStore.getState().setCurrentConversation("code", { target: { kind: "code", roleId: "c", sessionId: "s" }, label: "修复登录" });
    render(<TopBar />);
    expect(screen.queryByRole("button", { name: /切换工作台/ })).toBeNull();
    expect(screen.queryByRole("menuitemradio")).toBeNull();
    expect(screen.queryByText("Code", { selector: "button span" })).toBeNull();
    expect(screen.getByTestId("topbar-title")).toHaveTextContent("修复登录");
    expect(screen.getByTestId("topbar-title")).toHaveClass("crane-topbar-title");
    // RB2b S1: visibly only a breadcrumb; the stage header keeps the title.
    expect(screen.getByTestId("topbar-title").querySelector("[aria-hidden]")).toHaveTextContent(/^会话$/);
  });

  // Spec §4: Bot → 项目 → 会话, one head/row component for all (iter-1203 群聊并入项目: the 群聊 section is gone, a room is a
  // session with members inside its project; was four sections). The R2a Bot 库 section and the 已归档 row are gone.
  it("one column with exactly three sections Bot → 项目 → 会话 (no 群聊), each collapsible, collapse remembered", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    const heads = [...nav.querySelectorAll<HTMLButtonElement>(".crane-shell-section-head")];
    expect(heads.map((b) => b.textContent)).toEqual(["Bot", "项目", "会话"]);
    expect(heads.map((b) => b.getAttribute("aria-expanded"))).toEqual(["true", "true", "true"]);
    // Lean column (2026-12-03): with nothing in them, 项目 / 会话 show no head at all; Bot always does. No 群聊 section.
    expect(["bot", "code", "loose"].map((id) => nav.querySelector(`section[data-section="${id}"]`)?.hasAttribute("hidden"))).toEqual([false, true, true]);
    expect(nav.querySelector('section[data-section="room"]')).toBeNull();
    // iter-1203: the Bot 库 row left the Bot section; 算力舱 + Bot 库 are one entry right after 项目 (群聊并入项目).
    expect(within(nav.querySelector('[data-section="bot"]') as HTMLElement).queryByTestId("bot-library-row")).toBeNull();
    const compute = within(nav).getByTestId("compute-library-row");
    expect(compute).toHaveTextContent("云栖台");
    expect(nav.querySelector('section[data-section="code"]')?.nextElementSibling).toBe(compute);
    expect(nav.querySelector('[data-slot="library"]')).toBeNull();
    expect(nav.querySelector('[data-slot="bot-host"]')).toHaveAttribute("hidden");
    fireEvent.click(heads[1]);
    expect(heads[1]).toHaveAttribute("aria-expanded", "false");
    expect(nav.querySelector('[data-slot="code"]')).toHaveAttribute("hidden");
    expect(JSON.parse(localStorage.getItem("crane_shell_collapsed") ?? "[]")).toEqual(["code"]);
    fireEvent.click(heads[2]);
    expect(nav.querySelector('[data-slot="loose"]')).toHaveAttribute("hidden");
    expect(screen.queryByText("最近", { selector: ".crane-shell-section-head span" })).toBeNull();
  });

  // iter-1203: 新建群聊 is gone from 「+」; a session with one Bot or several members is created from 新建会话 (see
  // iter1203-sidebar-no-rooms.test.tsx) — the flow (NEW_ROOM_EVENT) still exists, just not as a 「+」 item.
  it("one 「+」 menu: 新建会话 / 添加 Bot / 添加项目, each opening its existing flow (no 新建群聊)", () => {
    const seen: string[] = [];
    const listen = (name: string) => { const fn = () => seen.push(name); window.addEventListener(name, fn); return () => window.removeEventListener(name, fn); };
    const offs = [listen(NEW_THREAD_EVENT), listen(ADD_BOT_EVENT), listen(NEW_ROOM_EVENT)];
    render(<UnifiedShell><div /></UnifiedShell>);
    const plus = screen.getByRole("button", { name: "新建" });
    // Spec §4: one 「+」 for every flow and no other create control in the column (the Bot head's own 「+」 is gone).
    const creates = screen.getAllByRole("button", { name: /^新建$|新建线程|添加 Bot$|新建房间/ });
    expect(creates).toEqual([plus]);
    fireEvent.click(plus);
    const menu = screen.getByRole("menu", { name: "新建" });
    // 添加项目 joins the three flows: the 项目 head that carried it is hidden while there is no project.
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent?.replace("Ctrl+N", "").trim())).toEqual(["新建会话", "添加 Bot", "添加项目"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /新建会话/ }));
    expect(screen.queryByRole("menu", { name: "新建" })).toBeNull();
    fireEvent.click(plus); fireEvent.click(screen.getByRole("menuitem", { name: /添加 Bot/ }));
    expect(screen.queryByRole("menuitem", { name: /群聊/ })).toBeNull();
    const offProject = listen(ADD_PROJECT_EVENT);
    fireEvent.click(plus); fireEvent.click(screen.getByRole("menuitem", { name: /添加项目/ }));
    offProject();
    expect(seen).toEqual([NEW_THREAD_EVENT, ADD_BOT_EVENT, ADD_PROJECT_EVENT]);
    offs.forEach((off) => off());
  });

  // RB2b S2: collapsing the column leaves a slim rail with the 「+」 and a slot for the Bot avatars.
  it("collapsed column shows a slim rail with the 「+」 menu", () => {
    useAppStore.setState({ sideOpen: false });
    render(<UnifiedShell><div /></UnifiedShell>);
    const rail = document.querySelector('[data-pane="shell-rail"]') as HTMLElement;
    expect(rail).not.toBeNull();
    fireEvent.click(within(rail).getByRole("button", { name: "新建" }));
    expect(within(rail).getAllByRole("menuitem").map((i) => i.textContent?.replace("Ctrl+N", "").trim())).toEqual(["新建会话", "添加 Bot", "添加项目"]);
    expect(rail.querySelector(".crane-shell-rail-slot")).not.toBeNull();
  });

  it("opens the desktop Bot source submenu with the keyboard and keeps focus in the parent on Escape", () => {
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: media === DESKTOP_CASCADE_QUERY, addEventListener() {}, removeEventListener() {} }));
    const onAddBot = vi.fn();
    window.addEventListener(ADD_BOT_EVENT, onAddBot, { once: true });
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    const item = screen.getByRole("menuitem", { name: "添加 Bot" });
    item.focus();
    fireEvent.keyDown(item, { key: "ArrowRight" });
    expect(screen.getByRole("menuitem", { name: "使用订阅" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(item).toHaveFocus();
    expect(screen.queryByRole("menu", { name: "添加 Bot" })).toBeNull();
    expect(screen.getByRole("menu", { name: "新建" })).toBeInTheDocument();
    fireEvent.keyDown(item, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("menuitem", { name: "使用 API" }));
    expect(onAddBot).toHaveBeenCalledWith(expect.objectContaining({ detail: { source: "api" } }));
  });

  it("holds the pointer corridor for both submenu directions and rejects outward motion", () => {
    const origin = { x: 100, y: 40 };
    expect(isInSubmenuTriangle({ x: 130, y: 82 }, origin, { x: 150, top: 30, bottom: 130 })).toBe(true);
    expect(isInSubmenuTriangle({ x: 70, y: 82 }, origin, { x: 50, top: 30, bottom: 130 })).toBe(true);
    expect(isInSubmenuTriangle({ x: 130, y: 104 }, origin, { x: 150, top: 30, bottom: 130 })).toBe(false);
    expect(isInSubmenuTriangle({ x: 85, y: 40 }, origin, { x: 150, top: 30, bottom: 130 })).toBe(false);
  });

  it("settings are one entry at the bottom of the column; 算力舱 and Bot 库 are one entry under 项目 (iter-1203)", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: /云栖台/ }));
    const pools = screen.getByRole("menu", { name: "云栖台" });
    expect(within(pools).getAllByRole("menuitem").map((i) => i.textContent?.trim())).toEqual(["Code 算力舱", "Bot 账号与平台"]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const menu = screen.getByRole("menu", { name: "设置" });
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent?.replace(/Ctrl\+,/, "").trim())).toEqual(["设置", "手机同步", "加密备份"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^设置/ }));
    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("the filter popover offers 已归档 always and 延后 only while a session is snoozed; each opens the Code list's view", async () => {
    const seen: unknown[] = [];
    const onView = (event: Event) => seen.push((event as CustomEvent).detail?.view);
    window.addEventListener(SHOW_CODE_VIEW_EVENT, onView);
    useSidebarSources.setState({ code: { threads: [{ key: "c/s", roleId: "c", sessionId: "s", title: "稍后", updated: 1, running: false, snoozedUntil: Date.now() + 60_000 }],
      projects: [], roles: [], activeKey: null, actions: {} }, bot: null });
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: "筛选与分组" }));
    fireEvent.click(await screen.findByRole("button", { name: "延后" }));
    expect(seen).toEqual(["snoozed"]);
    act(() => useSidebarSources.setState({ code: null }));
    fireEvent.click(screen.getByRole("button", { name: "筛选与分组" }));
    expect(await screen.findByRole("button", { name: "已归档" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "延后" })).toBeNull();
    window.removeEventListener(SHOW_CODE_VIEW_EVENT, onView);
  });

  it("opens the devices settings directly from 手机同步", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "手机同步" }));
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(useAppStore.getState().settingsEntry).toBe("devices");
  });

  it("the main area renders by the selected object; both lists stay in the column; selection persists", async () => {
    render(<App />);
    expect(await screen.findByTestId("code-main")).toBeInTheDocument();
    // the unified list and both workspaces' remaining parts are in the one column, whatever is selected
    expect(screen.getByTestId("unified-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("code-list").closest('[data-slot="code-extras"]')).not.toBeNull();
    expect(screen.getByTestId("bot-list").closest('[data-slot="bot-host"]')).toHaveAttribute("hidden");
    const codeStage = document.querySelector('[data-mode-stage="code"][data-selected-kind]')!;
    expect(codeStage).not.toHaveAttribute("inert");
    expect(screen.queryByTestId("bot-main")).toBeNull();

    act(() => useAppStore.getState().openConversation({ kind: "bot", botId: "b1" }));
    expect(await screen.findByTestId("bot-main")).toBeInTheDocument();
    expect(codeStage).toHaveAttribute("inert");
    expect(codeStage).toHaveClass("hidden");
    // the Code thread stays mounted (scroll, draft, stream, terminal survive)
    expect(screen.getByTestId("code-main")).toBeInTheDocument();
    expect(localStorage.getItem("crane_ui_mode")).toBe("bot");
    expect(JSON.parse(localStorage.getItem("crane_bot_conversation") ?? "null")).toEqual({ kind: "bot", id: "b1" });

    act(() => useAppStore.getState().openConversation({ kind: "room", roomId: "r1" }));
    expect(useAppStore.getState().mode).toBe("bot");
    expect(selectedKindOf({ kind: "room" })).toBe("room");
    act(() => useAppStore.getState().openConversation({ kind: "code", roleId: "c", sessionId: "s" }));
    await waitFor(() => expect(screen.queryByTestId("bot-main")).toBeNull());
    expect(codeStage).not.toHaveAttribute("inert");
    expect(localStorage.getItem("crane_ui_mode")).toBe("code");
  });

  it("the one search box filters every section", async () => {
    render(<App />);
    await screen.findByTestId("code-list");
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索对话" }), { target: { value: "grok" } });
    expect(screen.getByTestId("code-list")).toHaveTextContent("threads:grok");
    expect(screen.getByTestId("bot-list")).toHaveTextContent("bots:grok");
  });

  it("Ctrl+1 / Ctrl+2 no longer switch modes", async () => {
    render(<App />);
    await screen.findByTestId("code-main");
    fireEvent.keyDown(window, { key: "2", ctrlKey: true });
    expect(useAppStore.getState().mode).toBe("code");
  });

  it("opens the global command palette and toggles the shared sidebar with physical shortcut keys", async () => {
    render(<App />);
    await screen.findByTestId("code-main");
    fireEvent.keyDown(window, { ctrlKey: true, code: "KeyB", key: "и" });
    expect(screen.getByRole("button", { name: "显示侧栏" })).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(window, { ctrlKey: true, code: "KeyB", key: "и", repeat: true });
    expect(screen.getByRole("button", { name: "显示侧栏" })).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(window, { ctrlKey: true, shiftKey: true, code: "KeyP", key: "З" });
    expect(useAppStore.getState().paletteOpen).toBe(true);
  });

  it("opens Bot and room details with Ctrl+J and leaves Ctrl+Backquote to Code", async () => {
    useAppStore.setState({ workbenchOpen: false, workbenches: { code: false, bot: false } });
    render(<App />);
    await screen.findByTestId("code-main");
    for (const target of [{ kind: "bot", botId: "b1" }, { kind: "room", roomId: "r1" }] as const) {
      act(() => {
        useAppStore.getState().openConversation(target);
        useAppStore.getState().toggleWorkbench(false);
      });
      await screen.findByTestId("bot-main");
      const details = screen.getByRole("button", { name: "切换右侧工作台抽屉" });
      fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote", key: "Dead" });
      expect(details).toHaveAttribute("aria-expanded", "false");
      fireEvent.keyDown(window, { ctrlKey: true, code: "KeyJ", key: "j" });
      expect(details).toHaveAttribute("aria-expanded", "true");
      expect(useAppStore.getState().workbenches.code).toBe(false);
    }
  });
});

describe("RB2 re-hosted lists", () => {
  const base = {
    projects: [], roles: [{ id: "c", name: "码匠" }], activeThreadKey: null, hasClosedThreads: false,
    onSelectThread: () => {}, onCloseThread: () => {}, onRestoreClosedThread: () => {}, onTogglePin: () => {}, onSnoozeThread: () => {},
    onCreateThread: async () => {}, onProjectCreated: () => {}, onRunScript: () => {},
  } as any;
  const threads = [
    { key: "c/a", roleId: "c", sessionId: "a", title: "终端输出乱码", updated: Date.now(), running: false },
    { key: "c/b", roleId: "c", sessionId: "b", title: "Fix Login Page", updated: Date.now() - 1000, running: true },
  ] as any;
  const rows = () => [...document.querySelectorAll(".crane-thread-row")].map((row) => row.getAttribute("data-thread-key"));

  // R2a: inside the shell the Code list keeps only its dialogs, add-project and 已归档 / 延后; rows are the unified sidebar's.
  it("embedded thread list: no own frame, search, 新建会话 row or session rows; the status strip moved to the rows", () => {
    const { rerender } = render(<ProjectSidebar {...base} threads={threads} embedded externalSearch="" />);
    expect(document.querySelector("aside")).toBeNull();
    expect(screen.queryByRole("searchbox", { name: "搜索线程" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新建线程" })).toBeNull();
    expect(rows()).toHaveLength(0);
    expect(document.querySelector(".crane-code-status-strip")).toBeNull();
    rerender(<ProjectSidebar {...base} threads={threads} embedded externalSearch="login" />);
    expect(rows()).toHaveLength(0);
    // Standalone it is still the full list (until P4 removes the standalone host).
    rerender(<ProjectSidebar {...base} threads={threads} />);
    expect(rows()).toEqual(["c/a", "c/b"]);
  });

  it("embedded thread list: 添加项目 goes to the 项目 header (no filter there), 已归档 opens from the settings menu's request", () => {
    const code = document.createElement("div"), actions = document.createElement("div");
    document.body.append(code, actions);
    const archived = [{ key: "c/z", roleId: "c", sessionId: "z", title: "旧的归档会话", updated: 1, running: false }] as any;
    render(<NavSlotsContext.Provider value={{ code, bot: null, codeActions: actions, search: "" }}>
      <ProjectSidebar {...base} threads={threads} archivedThreads={archived} embedded externalSearch="" />
    </NavSlotsContext.Provider>);
    expect(within(actions).getByRole("button", { name: "添加项目" })).toBeInTheDocument();
    expect(within(actions).queryByRole("button", { name: "筛选与分组" })).toBeNull();
    // No 已归档 / 延后 footer row inside the shell (spec §4): the shell's settings menu asks for the view instead.
    expect(screen.queryByRole("button", { name: /已归档/ })).toBeNull();
    act(() => showCodeView("archived"));
    expect(rows()).toEqual(["c/z"]);
    expect(screen.getByRole("heading", { name: "已归档" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回会话列表" }));
    expect(rows()).toEqual([]);
    code.remove(); actions.remove();
  });

  // RB2b M2: only the list that owns the selection draws a selected row.
  it("a thread list that does not own the selection shows no selected row", () => {
    render(<ProjectSidebar {...base} threads={threads} activeThreadKey={null} embedded />);
    expect(document.querySelector('.crane-thread-row[data-selected="true"]')).toBeNull();
  });

  it("新建会话 from the shell and Ctrl+N with a Bot selected both open the existing new-thread flow", async () => {
    useAppStore.setState({ mode: "bot" });
    render(<ProjectSidebar {...base} threads={threads} embedded />);
    fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("关联项目"));
    cleanup();
    render(<ProjectSidebar {...base} threads={threads} embedded />);
    act(() => { window.dispatchEvent(new CustomEvent(NEW_THREAD_EVENT)); });
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("关联项目"));
  });

  it("embedded Bot list (Bot 库): avatar rows, platform badge on account Bots, no rooms (projects list them), search filters", () => {
    const bots = [
      { id: "g", name: "Grok", kind: "platform", presetId: "grok", transport: "webview" },
      { id: "m", name: "Muse", kind: "api", transport: "native" },
    ] as any;
    const rooms = [{ id: "r1", title: "发布会", members: ["g", "m"], created: 0 }] as any;
    const { rerender } = render(<BotRosterSidebar bots={bots} presets={[]} rooms={rooms} selection={null} onSelect={() => {}} onRefresh={() => {}}
      embedded externalSearch="" />);
    expect(document.querySelector("aside")).toBeNull();
    expect(screen.queryByRole("button", { name: "添加 Bot" })).toBeNull();
    expect(screen.queryByRole("contentinfo")).toBeNull();
    const badges = screen.getAllByTestId("bot-platform-badge");
    expect(badges).toHaveLength(1);
    expect(badges[0].closest(".crane-bl-row")?.textContent).toContain("Grok");
    expect(screen.queryByText("发布会")).toBeNull();
    rerender(<BotRosterSidebar bots={bots} presets={[]} rooms={rooms} selection={null} onSelect={() => {}} onRefresh={() => {}}
      embedded externalSearch="muse" />);
    expect(screen.queryByText("Grok")).toBeNull();
    expect(screen.getByText("Muse")).toBeInTheDocument();
    // iter-1203 群聊并入项目: standalone the roster no longer carries a 群聊 list either (nor its 新建房间 button).
    rerender(<BotRosterSidebar bots={bots} presets={[]} rooms={rooms} selection={null} onSelect={() => {}} onRefresh={() => {}} />);
    expect(screen.queryByText("发布会")).toBeNull();
    expect(screen.queryByRole("button", { name: "新建房间" })).toBeNull();
  });

  it("the session-with-members flow (NEW_ROOM_EVENT, sent by 新建会话 → Bot / 多成员) opens the member dialog", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
    render(<BotRosterSidebar bots={[]} presets={[]} rooms={[]} selection={null} onSelect={() => {}} onRefresh={() => {}} embedded />);
    act(() => { window.dispatchEvent(new CustomEvent(NEW_ROOM_EVENT)); });
    expect(await screen.findByTestId("bot-section-dialog")).toBeInTheDocument();
  });

  it("hides the collapsed unified navigation column completely beside the slim rail on desktop", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/system.css"), "utf8");
    expect(css).toMatch(/@media \(min-width: 761px\)\s*\{\s*\.crane-workspace\.crane-shell\[data-side-open="false"\] \.crane-navigation\s*\{\s*display:\s*none;\s*\}/);
  });
});
