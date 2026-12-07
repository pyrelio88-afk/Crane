/**
 * 云栖台 iteration (2026-12-03) — 群聊无法删除（AUDIT #3）.
 * A room row's menu carries 「删除」: the row hides at once, a toast offers 撤销, and only after the undo window does
 * DELETE /api/rooms/:id go out (the server then moves the room to its 回收区). 撤销 inside the window sends nothing.
 * A room that is answering cannot be deleted (disabled, says why).
 */
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomInput } from "../features/sidebar/model.ts";
import { useSidebarSources, type SourceActions } from "../features/sidebar/sources.ts";
import { useSidebarFolding } from "../features/sidebar/ui-state.ts";
import { UnifiedSidebar } from "../features/sidebar/UnifiedSidebar.tsx";
import { undoDelete } from "../lib/deferred-delete.ts";
import { useAppStore } from "../store/app-store.ts";

const NOW = Date.now();
const botActions = { togglePin: vi.fn(), moveToProject: vi.fn(), rename: vi.fn() } satisfies SourceActions;

function Host() {
  const folding = useSidebarFolding();
  const noop = () => {};
  return <UnifiedSidebar search="" folding={folding} slots={{ code: noop, codeActions: noop, bot: noop, botActions: noop }} />;
}

function seed(rooms: RoomInput[]) {
  useAppStore.setState({ mode: "code", pendingDeletes: [], toasts: [] } as never);
  useSidebarSources.setState({
    code: { threads: [], projects: [], roles: [], activeKey: null, actions: {} },
    bot: { bots: [], rooms, running: [], activeKey: null, actions: botActions },
  });
}
// iter-1203 群聊并入项目: these rooms are unfiled (an old client's), so their rows sit under 会话 — no 群聊 section any more.
const roomSection = () => within(document.querySelector('[data-section="loose"]') as HTMLElement);

beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); useSidebarSources.setState({ code: null, bot: null }); useAppStore.setState({ pendingDeletes: [] }); });

describe("iter-1203 room row 删除 with undo", () => {
  it("hides the room at once and sends DELETE /api/rooms/:id only after the undo window", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${url}`); return Response.json({ ok: true }); }));
    seed([{ id: "r1", title: "发布会", members: ["a", "b"], created: NOW - 1000, updated: NOW - 500 }]);
    render(<Host />);
    fireEvent.click(roomSection().getByRole("button", { name: "更多操作 发布会" }));
    const remove = within(await screen.findByRole("menu")).getByRole("menuitem", { name: "删除" });
    expect(remove).toHaveAttribute("data-danger", "true");
    vi.useFakeTimers();
    fireEvent.click(remove);
    expect(useAppStore.getState().pendingDeletes).toContain("r1");
    expect(document.querySelector('[data-section="loose"]')?.textContent ?? "").not.toContain("发布会");
    const toast = (useAppStore.getState() as any).toasts.at(-1);
    expect(toast).toMatchObject({ message: "已删除「发布会」", actionLabel: "撤销" });
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(calls).toContain("DELETE /api/rooms/r1");
  });

  it("撤销 inside the window keeps the room and sends nothing", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${url}`); return Response.json({ ok: true }); }));
    seed([{ id: "r2", title: "复盘", members: ["a", "b"], created: NOW - 1000, updated: NOW - 500 }]);
    render(<Host />);
    fireEvent.click(roomSection().getByRole("button", { name: "更多操作 复盘" }));
    const item = within(await screen.findByRole("menu")).getByRole("menuitem", { name: "删除" });
    vi.useFakeTimers();
    fireEvent.click(item);
    act(() => { expect(undoDelete("r2", useAppStore.getState())).toBe(true); });
    expect(useAppStore.getState().pendingDeletes).not.toContain("r2");
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("a room that is answering cannot be deleted", async () => {
    seed([{ id: "r3", title: "进行中", members: ["a", "b"], created: NOW - 1000, updated: NOW - 500, running: true }]);
    render(<Host />);
    fireEvent.click(roomSection().getByRole("button", { name: "更多操作 进行中" }));
    const remove = within(await screen.findByRole("menu")).getByRole("menuitem", { name: "删除" });
    expect(remove).toBeDisabled();
    expect(remove).toHaveAttribute("title", "成员正在发言，先停止再删除"); // iter-1203: wording without 群聊
  });
});
