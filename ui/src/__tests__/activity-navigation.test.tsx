import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPaletteModal } from "../components/CommandPaletteModal.tsx";
import { ActivityBar } from "../features/sidebar/ActivityBar.tsx";
import { DEFAULT_FILTER } from "../features/sidebar/filter.ts";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";

beforeEach(() => {
  useAppStore.setState({ paletteOpen: true, openOverlayCount: 1, pendingDeletes: ["dev/gone"] });
  const base = { roleId: "dev", updated: 10, running: true, projectId: "p", title: "发布" };
  useSidebarSources.setState({
    code: { projects: [{ id: "p", name: "Atlas" }], roles: [], actions: {}, activeKey: null,
      threads: [
        { ...base, key: "dev/a", sessionId: "a", pendingApprovals: 1 },
        { ...base, key: "dev/b", sessionId: "b", failed: true, running: false },
        { ...base, key: "dev/c", sessionId: "c", snoozedUntil: Date.now() + 60000 },
        { ...base, key: "dev/gone", sessionId: "gone" },
      ] },
    bot: { actions: {}, activeKey: null, running: ["b::s"], unread: ["b"], rooms: [],
      bots: [{ id: "b", name: "助手", kind: "platform", derivedSessions: [
        { id: "s", botId: "b", title: "检查", updatedAt: 20 },
      ] }] },
  });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
});
afterEach(() => {
  cleanup();
  useSidebarSources.setState({ code: null, bot: null });
  useAppStore.setState({ pendingDeletes: [], paletteOpen: false, openOverlayCount: 0, pendingNavigation: null });
  vi.unstubAllGlobals();
});

it("counts only visible sessions and toggles status without changing grouping", () => {
  const change = vi.fn();
  const { rerender } = render(<ActivityBar search="" filter={DEFAULT_FILTER} onChange={change} />);
  fireEvent.click(screen.getByRole("button", { name: /需处理\s*2/ }));
  expect(change).toHaveBeenCalledWith({ status: "attention" });
  expect(screen.getByRole("button", { name: /运行中\s*1/ })).toBeEnabled();
  rerender(<ActivityBar search="atlas" filter={{ ...DEFAULT_FILTER, status: "attention" }} onChange={change} />);
  fireEvent.click(screen.getByRole("button", { name: /需处理\s*1/ }));
  expect(change).toHaveBeenLastCalledWith({ status: "all" });
  expect(screen.getByRole("button", { name: /失败\s*1/ })).toBeEnabled();
});

it("keeps a derived Bot session distinct and ignores IME confirmation", () => {
  render(<CommandPaletteModal />);
  fireEvent.click(screen.getByRole("button", { name: /运行中/ }));
  const input = screen.getByRole("combobox");
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toHaveTextContent("检查");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(useAppStore.getState().paletteOpen).toBe(true);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(useAppStore.getState().pendingNavigation?.target).toEqual({ kind: "bot", botId: "b", sessionId: "s" });
});

it("filters by project and routes approvals without a history request", () => {
  render(<CommandPaletteModal />);
  fireEvent.click(screen.getByRole("button", { name: /需处理/ }));
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "Ａtlas 发布" } });
  expect(screen.getByRole("option")).toHaveTextContent("Atlas · Code · 1 项待审批");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(useAppStore.getState().pendingNavigation?.target).toEqual({ kind: "code", roleId: "dev", sessionId: "a" });
  expect(fetch).not.toHaveBeenCalled();
});

it("offers retry when history fails and keeps local results available", async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json([{ title: "历史发布" }]));
  render(<CommandPaletteModal />);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "发布" } });
  fireEvent.click(await screen.findByRole("button", { name: "重试" }));
  expect(screen.getAllByText("发布")).toHaveLength(2);
  expect(await screen.findByText("历史发布")).toBeInTheDocument();
});
