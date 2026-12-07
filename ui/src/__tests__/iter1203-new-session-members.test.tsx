/**
 * iter-1203「群聊并入项目」补测（merge 子代理遗留）:
 *  1. 「新建会话」对话框里的「Code 角色 / Bot·多成员」切换：点「Bot / 多成员」关掉本对话框，并发出 NEW_ROOM_EVENT，detail 带当前选中的 projectId。
 *  2. 成员对话框（NEW_ROOM_EVENT 打开的「新建会话 · Bot / 多成员」）在项目里只选 1 位成员即可创建：POST /api/rooms 带 1 个成员与 projectId
 *     （事件带 projectId 时预选该项目；不带时回落到第一个项目）。
 */
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewSessionKind } from "../components/NewSessionKind.tsx";
import { NEW_ROOM_EVENT } from "../lib/nav-slots.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function captureNewRoom() {
  const seen: Array<{ projectId?: string }> = [];
  const listener = (event: Event) => { seen.push((event as CustomEvent<{ projectId?: string }>).detail); };
  window.addEventListener(NEW_ROOM_EVENT, listener);
  return { seen, stop: () => window.removeEventListener(NEW_ROOM_EVENT, listener) };
}

describe("iter-1203 NewSessionKind 切换", () => {
  it("「Code 角色」is the checked radio; 「Bot / 多成员」 closes this dialog and emits NEW_ROOM_EVENT with the projectId", () => {
    const capture = captureNewRoom();
    const onSwitch = vi.fn();
    render(<NewSessionKind projectId="p1" onSwitch={onSwitch} />);
    const group = screen.getByRole("radiogroup", { name: "会话成员" });
    expect(within(group).getByRole("radio", { name: "Code 角色" })).toHaveAttribute("aria-checked", "true");
    const members = within(group).getByRole("radio", { name: "Bot / 多成员" });
    expect(members).toHaveAttribute("aria-checked", "false");
    fireEvent.click(members);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(capture.seen).toEqual([{ projectId: "p1" }]);
    capture.stop();
  });

  it("an empty projectId (默认工作区) is sent as undefined, not an empty string", () => {
    const capture = captureNewRoom();
    render(<NewSessionKind projectId="" onSwitch={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Bot / 多成员" }));
    expect(capture.seen).toHaveLength(1);
    expect(capture.seen[0].projectId).toBeUndefined();
    capture.stop();
  });

  it("inside ProjectSidebar's 新建会话 dialog the switch carries the project picked in 「关联项目」 and closes the dialog", async () => {
    const { ProjectSidebar } = await import("../modes/agent/ProjectSidebar.tsx");
    const capture = captureNewRoom();
    render(<ProjectSidebar
      projects={[{ id: "p1", name: "Crane", color: "#d9381e", monogram: "CR", repos: ["/repo"], primaryRepo: "/repo", scripts: [] },
        { id: "p2", name: "官网", color: "#1e6fd9", monogram: "GW", repos: ["/site"], primaryRepo: "/site", scripts: [] }] as any}
      threads={[]} roles={[{ id: "coder", name: "码匠" }] as any} activeThreadKey={null as any}
      onSelectThread={() => {}} onCloseThread={() => {}} onRestoreClosedThread={() => {}} hasClosedThreads={false} onTogglePin={() => {}} onSnoozeThread={() => {}}
      onCreateThread={async () => {}} onProjectCreated={() => {}} onRunScript={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "新建线程" }));
    const dialog = screen.getByRole("dialog", { name: "新建会话" });
    fireEvent.change(within(dialog).getByRole("combobox", { name: "关联项目" }), { target: { value: "p2" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Bot / 多成员" }));
    expect(capture.seen).toEqual([{ projectId: "p2" }]);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建会话" })).toBeNull());
    capture.stop();
  });
});

describe("iter-1203 成员对话框：项目里只选 1 位成员", () => {
  async function openMemberDialog(projectId: string | undefined) {
    const { BotRosterSidebar } = await import("../modes/bot/BotRosterSidebar.tsx");
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST" && path.endsWith("/api/rooms")) {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        return Response.json({ id: "room-new", title: body.title ?? "新会话", members: body.members, created: 1, projectId: body.projectId });
      }
      if (path.endsWith("/api/roles")) return Response.json([{ id: "coder", name: "码匠" }]);
      if (path.endsWith("/api/projects")) return Response.json([{ id: "p1", name: "网关" }, { id: "p2", name: "官网" }]);
      return Response.json({});
    }));
    const onSelect = vi.fn();
    const onRefresh = vi.fn();
    render(<BotRosterSidebar
      bots={[{ id: "dot", kind: "api", name: "Dot", transport: "native", partition: "persist:crane-bot-dot" }] as any}
      presets={[]} rooms={[]} selection={null} onSelect={onSelect} onRefresh={onRefresh} />);
    act(() => { window.dispatchEvent(new CustomEvent(NEW_ROOM_EVENT, { detail: { projectId } })); });
    const dialog = await screen.findByRole("dialog", { name: "新建会话 · Bot / 多成员" });
    // wait for /api/roles and /api/projects to land (the member grid and 所属项目 select)
    await within(dialog).findByText("码匠");
    await within(dialog).findByRole("combobox", { name: "所属项目" });
    return { dialog, posts, onSelect, onRefresh };
  }

  it("with the project preselected by NEW_ROOM_EVENT, one checked member is enough: POST /api/rooms carries 1 member and the projectId", async () => {
    const { dialog, posts, onSelect } = await openMemberDialog("p2");
    expect(within(dialog).getByRole("combobox", { name: "所属项目" })).toHaveValue("p2");
    const submit = within(dialog).getByRole("button", { name: "创建会话" });
    expect(submit).toBeDisabled();
    expect(dialog).toHaveTextContent("再选 1 位成员");
    fireEvent.click(within(within(dialog).getByRole("group", { name: "成员" })).getByRole("checkbox", { name: /Dot/ }));
    expect(dialog).toHaveTextContent("已选 1 位");
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ members: ["dot"], projectId: "p2" });
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith({ kind: "room", id: "room-new" }));
  });

  it("without a projectId in the event it falls back to the first project, so one member still works", async () => {
    const { dialog, posts } = await openMemberDialog(undefined);
    await waitFor(() => expect(within(dialog).getByRole("combobox", { name: "所属项目" })).toHaveValue("p1"));
    fireEvent.click(within(within(dialog).getByRole("group", { name: "成员" })).getByRole("checkbox", { name: /码匠/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "创建会话" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ members: ["coder"], projectId: "p1" });
  });
});
