/**
 * iter-1203「群聊并入项目」(user, 2026-12-03): 项目和群聊本质一样. The column keeps only Bot and 项目 (plus 会话 for whatever
 * is filed nowhere); a session with members (a room, still run by the rooms engine) is a row inside its project;
 * 「云栖台」 sits under 项目; no 「新建群聊」 anywhere — a new session picks one Bot or several members instead.
 */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { buildSidebar } from "../features/sidebar/model.ts";
import { RowMenu } from "../features/sidebar/RowMenu.tsx";
import { RoomMembersBar, memberCandidates } from "../modes/bot/RoomMembersBar.tsx";
import { useAppStore } from "../store/app-store.ts";
import type { BotItem, RoomItem } from "../lib/types/bot.ts";

const NOW = Date.now();
const bots = [
  { id: "g", name: "Grok", kind: "platform", presetId: "grok", lastActivityAt: NOW },
  { id: "d", name: "Dot", kind: "api", lastActivityAt: NOW - 5 },
];

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code" } as never);
  useSidebarSources.setState({
    code: { threads: [{ key: "coder/a", roleId: "coder", sessionId: "a", title: "修登录", updated: NOW - 100, running: false, projectId: "p1" }],
      projects: [{ id: "p1", name: "网关" }], roles: [], activeKey: null, actions: {} },
    bot: { bots, rooms: [{ id: "r1", title: "发布会", members: ["g", "d"], created: NOW - 10, updated: NOW, projectId: "p1" }], running: [], activeKey: null,
      actions: { moveToProject: vi.fn() } },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useSidebarSources.setState({ code: null, bot: null }); });

describe("iter-1203 the column has only Bot and 项目; 群聊 is gone", () => {
  it("shows the Bot and 项目 sections and no 群聊 section, and lists the session with members inside its project", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    const sections = [...nav.querySelectorAll("section[data-section]")].filter((s) => !s.hasAttribute("hidden")).map((s) => s.getAttribute("aria-label"));
    expect(sections).toEqual(["Bot", "项目"]);
    expect(nav.querySelector('section[data-section="room"]')).toBeNull();
    expect(within(nav).queryByText("群聊")).toBeNull();
    const project = nav.querySelector('[data-project="p1"]')!;
    expect(within(project as HTMLElement).getByText("发布会")).toBeInTheDocument();
    expect(within(project as HTMLElement).getByText("修登录")).toBeInTheDocument();
  });

  it("puts 「云栖台」 right under the 项目 section", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    const entry = within(nav).getByTestId("compute-library-row");
    expect(nav.querySelector('section[data-section="code"]')?.nextElementSibling).toBe(entry);
    expect(within(entry).getByRole("button", { name: /云栖台/ })).toBeInTheDocument();
  });

  it("offers no 「新建群聊」 in the 「+」 menu (新建会话 · 添加 Bot · 添加项目 only)", () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.click(screen.getAllByRole("button", { name: "新建" })[0]);
    const menu = screen.getByRole("menu", { name: "新建" });
    expect(menu).not.toHaveTextContent("群聊");
    expect([...menu.querySelectorAll('[role^="menuitem"]')].map((item) => item.textContent?.replace("Ctrl+N", "").trim())).toEqual(["新建会话", "添加 Bot", "添加项目"]);
  });

  it("the list model has no groups; an unfiled room (an old client's) falls back to 会话, a filed one sits in its project", () => {
    const model = buildSidebar({ threads: [], projects: [{ id: "p1", name: "网关" }], bots, now: NOW,
      rooms: [{ id: "r1", title: "A", members: ["g"], created: NOW, projectId: "p1" }, { id: "r2", title: "B", members: ["g", "d"], created: NOW }] });
    expect(Object.keys(model).sort()).toEqual(["bots", "projects", "recents"]);
    expect(model.projects[0].entries.map((e) => e.key)).toEqual(["room:r1"]);
    expect(model.recents.map((e) => e.key)).toEqual(["room:r2"]);
  });

  it("a session with members moves between projects but is never moved out of one", () => {
    const entry = buildSidebar({ threads: [], projects: [{ id: "p1", name: "网关" }, { id: "p2", name: "官网" }], bots, now: NOW,
      rooms: [{ id: "r1", title: "A", members: ["g"], created: NOW, projectId: "p1" }] }).projects.find((g) => g.project.id === "p1")!.entries[0];
    const trigger = { current: document.createElement("button") };
    render(<RowMenu entry={entry} projects={[{ id: "p1", name: "网关" }, { id: "p2", name: "官网" }]} actions={{ moveToProject: vi.fn() }}
      triggerRef={trigger} onClose={() => {}} onRename={() => {}} />);
    fireEvent.click(screen.getByRole("menuitem", { name: /移到项目/ }));
    expect(screen.getByRole("menuitemradio", { name: /官网/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "移出项目" })).toBeNull();
  });
});

describe("iter-1203 a project session shows its members and 「添加成员」", () => {
  const room = { id: "r1", title: "发布会", members: ["g", "coder"], created: NOW, projectId: "p1" } as unknown as RoomItem;
  it("shows the members' faces and adds a Bot or Code role through PATCH /api/rooms/:id", async () => {
    const calls: Array<[string, string, string]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([String(url), init?.method ?? "GET", String(init?.body ?? "")]);
      return Response.json(String(url).endsWith("/api/roles") ? [{ id: "coder", name: "码匠" }, { id: "writer", name: "文书" }] : {});
    }));
    const changed = vi.fn();
    render(<RoomMembersBar room={room} bots={bots as unknown as BotItem[]} roleNames={{ coder: "码匠" }} onChanged={changed} />);
    const bar = screen.getByTestId("room-members-bar");
    expect(bar).toHaveAccessibleName("成员 2 位");
    expect(bar.querySelectorAll(".crane-room-face")).toHaveLength(2);
    fireEvent.click(within(bar).getByRole("button", { name: /添加成员/ }));
    const item = await screen.findByRole("menuitem", { name: /文书/ });
    expect(screen.queryByRole("menuitem", { name: /码匠/ })).toBeNull(); // already a member
    fireEvent.click(item);
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(calls.find(([, method]) => method === "PATCH")).toEqual(["/api/rooms/r1", "PATCH", JSON.stringify({ members: ["g", "coder", "writer"] })]);
  });

  it("offers roles and Crane-run Bots that are not members yet (platform Bots without a role cannot join)", () => {
    const list = memberCandidates({ members: ["coder"] }, [...bots, { id: "n", name: "Native", kind: "api", transport: "native" }] as unknown as BotItem[],
      [{ id: "coder", name: "码匠" }, { id: "writer", name: "文书" }]);
    expect(list.map((item) => item.id)).toEqual(["writer", "n"]);
  });
});
