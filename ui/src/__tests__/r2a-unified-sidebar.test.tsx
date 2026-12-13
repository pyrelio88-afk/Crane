// R2a (ADR-0007): the unified sidebar — pure list builder, persisted folding (old keys), rows, row menu, keyboard.
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSidebar, type BotInput, type CodeThreadInput, type RoomInput } from "../features/sidebar/model.ts";
import { useSidebarSource, useSidebarSources, type SourceActions } from "../features/sidebar/sources.ts";
import { useSidebarFolding } from "../features/sidebar/ui-state.ts";
import { UnifiedSidebar } from "../features/sidebar/UnifiedSidebar.tsx";
import { botSidebarActions } from "../modes/bot/sidebar-actions.ts";
import { useAppStore } from "../store/app-store.ts";

const NOW = Date.UTC(2026, 5, 1, 2, 0, 0);
const projects = [
  { id: "p1", name: "网关", monogram: "网" },
  { id: "p2", name: "官网改版" },
  { id: "p3", name: "空项目" },
];
const threads: CodeThreadInput[] = [
  { key: "coder/a", roleId: "coder", sessionId: "a", title: "修复登录页", updated: NOW - 60_000, running: true, projectId: "p1" },
  { key: "coder/b", roleId: "coder", sessionId: "b", title: "Fix flaky test", updated: NOW - 120_000, running: false, pendingApprovals: 1 },
  { key: "coder/c", roleId: "coder", sessionId: "c", title: "延后的会话", updated: NOW, running: false, snoozedUntil: NOW + 60_000 },
  { key: "coder/d", roleId: "coder", sessionId: "d", title: "项目已删除", updated: NOW - 300_000, running: false, failed: true, projectId: "gone" },
];
const bots: BotInput[] = [
  // Old records: no projectId / pinned, legacy avatar specs — must read as plain 「最近」 entries, avatar passed through.
  { id: "grok", name: "测试 Grok", kind: "platform", presetId: "grok", avatar: "hebao:squircle:yellow", updatedAt: NOW - 30_000 },
  { id: "dot", name: "Synthetic Dot", kind: "api", presetId: "dot", avatar: "botark:star:orange", projectId: "p2", lastActivityAt: NOW - 10_000,
    derivedSessions: [
      { id: "sub-1", botId: "dot", title: "整理需求", updatedAt: NOW - 5_000, projectId: "p1", pinned: true },
      { id: "sub-2", botId: "dot", title: "随手问", updatedAt: NOW - 900_000 },
    ] },
  { id: "persona", name: "人格", kind: "persona", updatedAt: NOW },
  { id: "old", name: "已归档", kind: "api", archivedAt: 1, updatedAt: NOW },
  { id: "role-bot", name: "码匠 Bot", kind: "api", roleId: "coder", avatar: "crane:blob:blue", updatedAt: NOW - 400_000 },
];
const rooms: RoomInput[] = [
  // iter-1203 群聊并入项目: a room is a session with members inside a project (r1); r2 is an old client's unfiled one.
  { id: "r1", title: "发布会", members: ["grok", "coder", "stranger"], created: NOW - 1_000_000, updated: NOW - 50_000, running: true, projectId: "p1" },
  { id: "r2", title: "周会", members: ["dot"], created: NOW - 2_000_000, pinned: true },
];
const roles = [{ id: "coder", runtime: { kind: "external", agent: "claude-code" } }, { id: "writer", runtime: "chat" }];
const build = (extra: Partial<Parameters<typeof buildSidebar>[0]> = {}) =>
  buildSidebar({ threads, projects, bots, rooms, roles, now: NOW, ...extra });
const ids = (entries: Array<{ key: string }>) => entries.map((entry) => entry.key);

describe("buildSidebar: one list from three separate stores", () => {
  it("one row per Bot under Bot; Code sessions, Bot conversations and sessions with members (rooms) go under projects, the rest under 会话; nothing twice", () => {
    const model = build();
    // Bot: every visible Bot in roster order (pinned first); the row is that Bot's own conversation.
    expect(ids(model.bots)).toEqual(["bot:grok", "bot:dot", "bot:role-bot"]);
    expect(model.projects.map((group) => [group.project.id, ids(group.entries)])).toEqual([
      ["p1", ["bot-session:dot::sub-1", "room:r1", "code:coder/a"]],
      // A Bot's own conversation is its Bot row only, even when an older build filed it under a project (no item twice).
      ["p2", []],
      ["p3", []],
    ]);
    // iter-1203: no 群聊 section any more (the model has no groups); an unfiled room falls back to 会话 like any conversation.
    expect("groups" in model).toBe(false);
    expect(ids(model.recents)).toEqual(["room:r2", "code:coder/b", "code:coder/d", "bot-session:dot::sub-2"]);
    const keys = [...model.bots, ...model.recents, ...model.projects.flatMap((group) => group.entries)].map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("hides persona and archived Bots, snoozed sessions and pending deletes; a dangling projectId falls back to 最近", () => {
    const model = build({ hidden: ["grok", "r1"] });
    const all = [...model.bots, ...model.recents, ...model.projects.flatMap((group) => group.entries)].map((entry) => entry.key);
    expect(all).not.toContain("bot:persona");
    expect(all).not.toContain("bot:old");
    expect(all).not.toContain("code:coder/c");
    expect(all).not.toContain("bot:grok");
    expect(all).not.toContain("room:r1");
    expect(ids(model.recents)).toContain("code:coder/d");
  });

  it("orders pinned first then most recent; projects by latest activity, empty ones last in their own order", () => {
    const model = build({ projects: [projects[2], projects[1], projects[0]], bots: [...bots, { id: "fav", name: "置顶 Bot", kind: "api", pinned: true }] });
    expect(ids(model.bots)).toEqual(["bot:fav", "bot:grok", "bot:dot", "bot:role-bot"]);
    // Projects with no conversation keep the order they were given (p2 now holds none: bot:dot stays under Bot).
    expect(model.projects.map((group) => group.project.id)).toEqual(["p1", "p3", "p2"]);
    expect(model.projects[0].entries[0].pinned).toBe(true);
    expect(model.recents[0].key).toBe("room:r2"); // iter-1203: the pinned unfiled room leads 会话 (was 群聊)
  });

  it("searches titles (any word order, full-width folded), project names and room members", () => {
    expect(ids(build({ search: "登录 修复" }).projects.flatMap((group) => group.entries))).toEqual(["code:coder/a"]);
    expect(ids(build({ search: "ＦＬＡＫＹ" }).recents)).toEqual(["code:coder/b"]);
    const byProject = build({ search: "官网" });
    expect(byProject.projects.map((group) => [group.project.id, ids(group.entries)])).toEqual([["p2", []]]);
    expect(byProject.recents).toEqual([]);
    expect(ids(build({ search: "空项目" }).projects.map((group) => ({ key: group.project.id })))).toEqual(["p3"]);
    expect(ids(build({ search: "grok" }).projects.flatMap((group) => group.entries))).toEqual(["room:r1"]); // by member name, inside its project
    expect(ids(build({ search: "grok" }).bots)).toEqual(["bot:grok"]);
  });

  it("speaks the one attention vocabulary and says who each row is with", () => {
    const model = build({ running: ["dot::sub-1", "grok"] });
    const find = (key: string) => [...model.bots, ...model.recents, ...model.projects.flatMap((group) => group.entries)].find((entry) => entry.key === key)!;
    expect(find("code:coder/a").attention).toBe("running");
    expect(find("code:coder/b").attention).toBe("needsYou");
    expect(find("code:coder/d").attention).toBe("error");
    expect(find("bot:grok").attention).toBe("running");
    expect(find("bot-session:dot::sub-1").attention).toBe("running");
    expect(find("bot:dot").attention).toBe("idle");
    expect(find("room:r1").attention).toBe("running");
    expect(find("code:coder/a").lead).toEqual({ type: "agent", brand: "claude-code" });
    expect(find("bot:grok").lead).toMatchObject({ type: "bot", presetId: "grok", face: { avatar: "hebao:squircle:yellow" } });
    expect(find("bot:dot").lead).toMatchObject({ type: "bot", presetId: undefined, face: { avatar: "botark:star:orange" } });
    const room = find("room:r1").lead;
    expect(room.type === "room" && room.faces.map((face) => face.name)).toEqual(["测试 Grok", "码匠 Bot", "stranger"]);
  });
});

describe("folding state: old storage keys, unchanged names", () => {
  function Probe() {
    const folding = useSidebarFolding();
    return <div>
      {(["bot", "code", "room", "loose"] as const).map((id) => <button key={id} type="button" data-open={folding.sectionOpen(id)} onClick={() => folding.toggleSection(id)}>{id}</button>)}
      <button type="button" data-folded={folding.projectFolded("p1")} onClick={() => folding.toggleProject("p1")}>p1</button>
    </div>;
  }
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  it("starts with all four sections open when nothing is saved (spec §4: no folded Bot 库 section any more)", () => {
    render(<Probe />);
    expect(["bot", "code", "room", "loose"].map((id) => screen.getByText(id).dataset.open)).toEqual(["true", "true", "true", "true"]);
  });

  it("reads what the old two-list column saved (crane_shell_collapsed, crane_code_collapsed_projects) and writes the same keys", () => {
    // "bot" meant the old Bot list section and still means the Bot section.
    // A saved "library" (the removed R2a Bot 库 section) is dropped like any unknown value.
    localStorage.setItem("crane_shell_collapsed", JSON.stringify(["room", "bot", "bogus", "library"]));
    localStorage.setItem("crane_code_collapsed_projects", JSON.stringify(["p1", 7]));
    render(<Probe />);
    expect(screen.getByText("room").dataset.open).toBe("false");
    expect(screen.getByText("bot").dataset.open).toBe("false");
    expect(screen.getByText("loose").dataset.open).toBe("true");
    expect(screen.getByText("p1").dataset.folded).toBe("true");
    fireEvent.click(screen.getByText("p1"));
    fireEvent.click(screen.getByText("loose"));
    expect(JSON.parse(localStorage.getItem("crane_code_collapsed_projects")!)).toEqual([]);
    expect(JSON.parse(localStorage.getItem("crane_shell_collapsed")!)).toEqual(["room", "bot", "loose"]);
  });
});

describe("UnifiedSidebar", () => {
  const codeActions = { togglePin: vi.fn(), archive: vi.fn(), rename: vi.fn() } satisfies SourceActions;
  const botActions = { togglePin: vi.fn(), moveToProject: vi.fn(), rename: vi.fn() } satisfies SourceActions;
  function Host({ search = "", activeCode = "coder/a" }: { search?: string; activeCode?: string | null }) {
    const folding = useSidebarFolding();
    const noop = () => {};
    return <UnifiedSidebar search={search} folding={folding} slots={{ code: noop, codeActions: noop, bot: noop, botActions: noop }}
      key={activeCode ?? "none"} />;
  }
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    useAppStore.setState({ mode: "code", pendingDeletes: [] });
    useSidebarSources.setState({
      code: { threads, projects, roles, activeKey: "coder/a", actions: codeActions },
      bot: { bots, rooms, running: [], activeKey: null, actions: botActions },
    });
  });
  afterEach(() => { cleanup(); useSidebarSources.setState({ code: null, bot: null }); });

  it("renders sections with real aria-expanded buttons, one row style for every kind, and status for screen readers", () => {
    render(<Host />);
    const head = screen.getByRole("button", { name: "项目", expanded: true });
    expect(head).toHaveAttribute("aria-controls");
    const row = screen.getByRole("button", { name: /^修复登录页/ });
    expect(row).toHaveAttribute("aria-current", "page");
    expect(row).toHaveTextContent("（进行中）");
    expect(row.closest(".crane-sb-row")).toHaveAttribute("data-kind", "code");
    expect(screen.getByRole("button", { name: /^整理需求/ }).closest(".crane-sb-row")).toHaveAttribute("data-kind", "bot-session");
    expect(screen.getByRole("button", { name: /^发布会/ }).closest(".crane-sb-row")).toHaveAttribute("data-kind", "room");
    expect(screen.getAllByLabelText("已置顶")).toHaveLength(2);
  });

  it("announces activity only on the running Bot or derived session and clears it on completion", () => {
    render(<Host />);
    const bot = screen.getByRole("button", { name: /^Synthetic Dot/ });
    const session = screen.getByRole("button", { name: /^整理需求/ });
    const source = useSidebarSources.getState().bot!;
    session.focus();
    for (const running of [["dot"], ["dot::sub-1"], []]) {
      act(() => useSidebarSources.setState({ bot: { ...source, running } }));
      for (const [row, key] of [[bot, "dot"], [session, "dot::sub-1"]] as const) {
        const busy = running.includes(key);
        expect(row.querySelectorAll('[data-attention="running"]')).toHaveLength(busy ? 1 : 0);
        if (busy) expect(row).toHaveAccessibleName(/进行中/);
        else expect(row).not.toHaveAccessibleName(/进行中/);
      }
      expect(session).toHaveFocus();
    }
  });

  it("opens the chosen conversation through the store (a derived Bot session keeps its session id)", () => {
    const open = vi.spyOn(useAppStore.getState(), "openConversation");
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: /^整理需求/ }));
    fireEvent.click(screen.getByRole("button", { name: /^发布会/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Fix flaky test/ }));
    expect(open.mock.calls.map(([target]) => target)).toEqual([
      { kind: "bot", botId: "dot", sessionId: "sub-1" }, { kind: "room", roomId: "r1" }, { kind: "code", roleId: "coder", sessionId: "b" },
    ]);
  });

  // R2b-1: 「移到项目…」 is a Submenu of the Menu primitive (it used to swap the menu's content in place with a 「返回」
  // item). Same choices and calls; ← / Esc take the place of 「返回」 and are asserted here.
  it("「移到项目…」 opens the project submenu; choosing files the conversation, 「移出项目」 sends it back to 会话", async () => {
    render(<Host />);
    fireEvent.click(within(document.querySelector('[data-project="p1"]')!).getByRole("button", { name: "更多操作 整理需求" }));
    // The row menu loads on first open (R2a bundle budget).
    const menu = await screen.findByRole("menu", { name: "整理需求 操作" });
    expect(within(menu).getAllByRole("menuitem").filter((item) => item.closest('[role="menu"]') === menu).map((item) => item.textContent?.trim())).toEqual(["重命名", "取消置顶", "移到项目…"]);
    const moveItem = within(menu).getByRole("menuitem", { name: /移到项目/ });
    fireEvent.click(moveItem);
    const list = screen.getByRole("menu", { name: "移到项目…" });
    expect(within(list).getByRole("menuitemradio", { name: /网关/ })).toHaveAttribute("aria-checked", "true");
    expect(document.activeElement).toBe(within(list).getAllByRole("menuitemradio")[0]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "移到项目…" })).toBeNull();
    expect(document.activeElement).toBe(moveItem);
    fireEvent.keyDown(moveItem, { key: "ArrowRight" });
    expect(document.activeElement).toBe(within(screen.getByRole("menu", { name: "移到项目…" })).getAllByRole("menuitemradio")[0]);
    fireEvent.click(within(screen.getByRole("menu", { name: "移到项目…" })).getByRole("menuitemradio", { name: /官网改版/ }));
    expect(botActions.moveToProject).toHaveBeenCalledWith(expect.objectContaining({ key: "bot-session:dot::sub-1" }), "p2");
    fireEvent.click(within(document.querySelector('[data-project="p1"]')!).getByRole("button", { name: "更多操作 整理需求" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /移到项目/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /移出项目/ }));
    expect(botActions.moveToProject).toHaveBeenLastCalledWith(expect.objectContaining({ key: "bot-session:dot::sub-1" }), null);
    // A Bot's own row is listed only under Bot, so it is never offered a move.
    fireEvent.click(within(document.querySelector('[data-section="bot"]') as HTMLElement).getByRole("button", { name: "更多操作 Synthetic Dot" }));
    expect(screen.queryByRole("menuitem", { name: /移到项目/ })).toBeNull();
  });

  // iter-1203 群聊并入项目: a session with members (room) now lives in a project, so it IS offered 移到项目… (between projects,
  // never out of one — see iter1203-sidebar-no-rooms.test.tsx); Code sessions are still filed by their working directory.
  it("Code sessions (filed by their working directory) are never offered a move; a session with members moves between projects", async () => {
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    await screen.findByRole("menu");
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(["重命名", "置顶", "归档"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    expect(codeActions.archive).toHaveBeenCalledWith(expect.objectContaining({ key: "code:coder/b" }));
    fireEvent.click(screen.getByRole("button", { name: "更多操作 发布会" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(["重命名", "置顶", "移到项目…", "删除"]); // iter-1203: rooms gained 删除 (user: 群聊无法删除) and, inside projects, 移到项目…
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("renames inline: Enter saves through the source, Esc cancels", async () => {
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 随手问" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "对话名称" });
    fireEvent.change(input, { target: { value: "需求澄清" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(botActions.rename).toHaveBeenCalledWith(expect.objectContaining({ key: "bot-session:dot::sub-2" }), "需求澄清");
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    fireEvent.change(screen.getByRole("textbox", { name: "对话名称" }), { target: { value: "x" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "对话名称" }), { key: "Escape" });
    expect(codeActions.rename).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^Fix flaky test/ })).toBeInTheDocument();
  });

  it("a folded project stays open while it holds the open conversation; others fold and remember it", () => {
    localStorage.setItem("crane_code_collapsed_projects", JSON.stringify(["p1", "p2"]));
    useSidebarSources.setState((state) => ({ code: { ...state.code!, threads: [...threads, { key: "coder/e", roleId: "coder", sessionId: "e", title: "官网首页", updated: NOW, running: false, projectId: "p2" }] } }));
    render(<Host />);
    expect(screen.getByRole("button", { name: /^网关/, expanded: true })).toBeInTheDocument();
    const p2 = screen.getByRole("button", { name: /^官网改版/ });
    expect(p2).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector('[data-project="p2"] .crane-sb-row')).toBeNull();
    fireEvent.click(p2);
    expect(within(document.querySelector('[data-project="p2"]')!).getByRole("button", { name: /^官网首页/ })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("crane_code_collapsed_projects")!)).toEqual(["p1"]);
  });

  it("arrow keys move between heads and rows; ←/→ fold and unfold; ← on a row goes to its group head; Home/End", () => {
    render(<Host />);
    const head = screen.getByRole("button", { name: "项目", expanded: true });
    const botHead = screen.getByRole("button", { name: "Bot", expanded: true });
    head.focus();
    fireEvent.keyDown(head, { key: "ArrowDown" });
    const project = screen.getByRole("button", { name: /^网关/ });
    expect(document.activeElement).toBe(project);
    fireEvent.keyDown(project, { key: "ArrowDown" });
    const first = document.activeElement as HTMLElement;
    expect(first).toHaveTextContent("整理需求");
    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(project);
    fireEvent.keyDown(project, { key: "ArrowLeft" });
    expect(project).toHaveAttribute("aria-expanded", "true"); // holds the open conversation: stays open
    fireEvent.keyDown(project, { key: "ArrowUp" });
    expect(document.activeElement).toBe(head);
    fireEvent.keyDown(head, { key: "ArrowUp" });
    expect(document.activeElement).toHaveTextContent("码匠 Bot"); // last Bot row sits right above 项目
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(head, { key: "ArrowLeft" });
    expect(head).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(head, { key: "ArrowRight" });
    expect(head).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(head, { key: "End" });
    // The last item of the column is now the last row of 会话 (no Bot 库 head after it).
    const navItems = [...document.querySelectorAll<HTMLElement>("[data-sb-nav]")].filter((item) => !item.closest("[hidden]"));
    expect(document.activeElement).toBe(navItems[navItems.length - 1]);
    expect(document.activeElement).toHaveTextContent("随手问");
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(botHead);
  });

  it("Bot is a section like the others, first: head + fold, no 「+」 of its own; one row per Bot (avatar, name, one-line preview, a dot only when busy)", () => {
    const withPreview = bots.map((bot) => bot.id === "role-bot" ? { ...bot, lastActivity: "## 结论\n**已完成** 第一步，见 [文档](https://example.com)" } : bot);
    useSidebarSources.setState((state) => ({ bot: { ...state.bot!, bots: withPreview, running: ["grok"], activeKey: "bot:dot" } }));
    useAppStore.setState({ mode: "bot" });
    const open = vi.spyOn(useAppStore.getState(), "openConversation");
    const added = vi.fn();
    window.addEventListener("crane:open-add-bot", added);
    render(<Host />);
    const heads = [...document.querySelectorAll<HTMLButtonElement>(".crane-shell-section-head")];
    expect(heads.map((head) => head.textContent)).toEqual(["Bot", "项目", "会话"]); // iter-1203: no 群聊 section
    const section = document.querySelector('[data-section="bot"]') as HTMLElement;
    const rows = [...section.querySelectorAll(".crane-sb-row")];
    expect(rows.map((row) => row.querySelector(".crane-sb-title")?.textContent)).toEqual(["测试 Grok", "Synthetic Dot", "码匠 Bot"]);
    expect(rows.every((row) => row.getAttribute("data-kind") === "bot" && row.querySelector('[data-lead="bot"]'))).toBe(true);
    expect(rows[0].querySelector('.crane-ui-status-dot[data-attention="running"]')).not.toBeNull();
    // Spec §4: no time and no 「空闲」 mark on a Bot row; the last message shows as one plain line (Markdown stripped).
    expect(rows.some((row) => row.querySelector(".crane-sb-time"))).toBe(false);
    expect(rows[2].querySelector(".crane-ui-status-dot")).toBeNull();
    expect(rows[2].querySelector(".crane-sb-preview")?.textContent).toBe("结论 已完成 第一步，见 文档");
    expect(rows[0].querySelector(".crane-sb-preview")).toBeNull();
    expect(rows[1]).toHaveAttribute("data-selected", "true");
    fireEvent.click(within(section).getByRole("button", { name: /^测试 Grok/ }));
    expect(open).toHaveBeenCalledWith({ kind: "bot", botId: "grok" });
    // The column's one 「+」 menu (UnifiedShell) is the only create entry: the Bot head has none.
    expect(within(section).queryByRole("button", { name: "添加 Bot" })).toBeNull();
    expect(added).not.toHaveBeenCalled();
    fireEvent.click(heads[0]);
    expect(heads[0]).toHaveAttribute("aria-expanded", "false");
    expect(section.querySelector('[data-slot="bot"]')).toHaveAttribute("hidden");
    window.removeEventListener("crane:open-add-bot", added);
  });

  it("searching opens folded sections and says so when nothing matches", () => {
    // iter-1203: the room 「发布会」 is a session in project p1, so folding 项目 (was 群聊) and searching for it reopens 项目.
    localStorage.setItem("crane_shell_collapsed", JSON.stringify(["code"]));
    const { rerender } = render(<Host />);
    expect(screen.getByRole("button", { name: "项目" })).toHaveAttribute("aria-expanded", "false");
    rerender(<Host search="发布" />);
    expect(screen.getByRole("button", { name: "项目" })).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector('[data-section="bot"] .crane-sb-row')).toBeNull(); // no Bot matches 「发布」
    rerender(<Host search="zzqq" />);
    expect(screen.getByTestId("sidebar-search-empty")).toHaveTextContent("没有匹配「zzqq」的对话");
  });
});

describe("sources and Bot row actions", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); useSidebarSources.setState({ code: null, bot: null }); });

  it("a workspace publishes its snapshot only when a field changed, calls the latest actions, and clears on unmount", () => {
    const first = vi.fn(), second = vi.fn();
    const list: CodeThreadInput[] = [];
    const none: never[] = [];
    function Publisher({ toggle, activeKey }: { toggle: () => void; activeKey: string | null }) {
      useSidebarSource("code", { threads: list, projects: none, roles: none, activeKey }, { togglePin: toggle });
      return null;
    }
    const seen: unknown[] = [];
    const off = useSidebarSources.subscribe((state) => seen.push(state.code));
    const { rerender, unmount } = render(<Publisher toggle={first} activeKey="a" />);
    rerender(<Publisher toggle={second} activeKey="a" />);
    expect(seen).toHaveLength(1);
    useSidebarSources.getState().code!.actions.togglePin!({} as never);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(useSidebarSources.getState().code!.actions.archive).toBeUndefined();
    rerender(<Publisher toggle={second} activeKey="b" />);
    expect(seen).toHaveLength(2);
    unmount();
    expect(useSidebarSources.getState().code).toBeNull();
    off();
  });

  it("Bot actions PATCH only optional fields on the record that owns the row, then reload", async () => {
    const calls: Array<[string, string]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push([url, String(init?.body)]); return Response.json({}); }));
    const revision = useAppStore.getState().workspaceRevision;
    const entry = (key: string) => [...build().bots, ...build().recents, ...build().projects.flatMap((group) => group.entries)].find((item) => item.key === key)!;
    await act(async () => {
      await botSidebarActions.moveToProject!(entry("bot:grok"), "p1");
      await botSidebarActions.togglePin!(entry("bot-session:dot::sub-1"));
      await botSidebarActions.togglePin!(entry("room:r2"));
      await botSidebarActions.rename!(entry("bot:grok"), "新名字");
      await botSidebarActions.moveToProject!(entry("bot-session:dot::sub-1"), null);
    });
    expect(calls.map(([url, body]) => [url.replace(/^.*?\/api/, "/api"), JSON.parse(body)])).toEqual([
      ["/api/bots/grok", { projectId: "p1" }],
      ["/api/bots/dot/sessions/sub-1", { pinned: false }],
      ["/api/rooms/r2", { pinned: false }],
      ["/api/bots/grok", { name: "新名字" }],
      ["/api/bots/dot/sessions/sub-1", { projectId: null }],
    ]);
    await waitFor(() => expect(useAppStore.getState().workspaceRevision).toBe(revision + 5));
  });
});
