/**
 * iter-1203 (user, 2026-12-04): 删除项目时项目里的会话一起删除（进回收区，可恢复），取代 BX-R09 的「退回最近」。
 * The project head's 删除项目 opens a confirm that states the server's count — 「将同时删除项目内的 N 个会话（可在回收区恢复）」 —
 * then DELETE /api/projects/:id; the toast's 恢复 posts /api/projects/:id/restore.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { cascadeLine } from "../features/sidebar/ProjectDeleteDialog.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";

const NOW = Date.now();
let calls: Array<{ url: string; method: string; ifMatch: string | null }> = [];

beforeEach(() => {
  localStorage.clear();
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    calls.push({ url, method, ifMatch: new Headers(init?.headers).get("If-Match") });
    if (url.endsWith("/api/projects/p1/contents")) return Response.json({ projectId: "p1", projectName: "官网", count: 3, revision: "a".repeat(64), rooms: [{ id: "r1", title: "周会", members: 2 }], sessions: [{ role: "w", id: "s1", title: "改版" }], botSessions: [{ botId: "g", id: "sub-1", title: "派生" }] });
    if (url.endsWith("/api/projects/p1") && method === "DELETE") return Response.json({ ok: true, trashRevision: "b".repeat(64), deleted: { rooms: 1, sessions: 1, botSessions: 1 } });
    if (url.endsWith("/api/projects/p1/restore") && method === "POST") return Response.json({ ok: true, restored: { rooms: 1, sessions: 1, botSessions: 1 } });
    return Response.json([]);
  }));
  useAppStore.setState({ mode: "code", quotaOpen: false, botPoolOpen: false, settingsOpen: false, toasts: [] } as never);
  useSidebarSources.setState({
    code: { threads: [{ key: "w/s1", roleId: "w", sessionId: "s1", title: "改版", updated: NOW, running: false, projectId: "p1" }], projects: [{ id: "p1", name: "官网" }], roles: [], activeKey: null, actions: {} },
    bot: { bots: [], rooms: [{ id: "r1", title: "周会", members: ["a", "b"], created: NOW, projectId: "p1" }], running: [], activeKey: null, actions: {} },
  } as never);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useSidebarSources.setState({ code: null, bot: null }); });

describe("iter-1203 删除项目连同其中的会话", () => {
  it("the confirm line names the count and the 回收区", () => {
    expect(cascadeLine(3)).toBe("将同时删除项目内的 3 个会话（可在回收区恢复）。");
    expect(cascadeLine(0)).toBe("项目内没有会话。");
    expect(cascadeLine(null)).toMatch(/统计/);
  });

  it("删除项目 → confirm with the server's count → DELETE; the toast's 恢复 restores from the 回收区", async () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    fireEvent.click(within(nav).getByRole("button", { name: "删除项目 官网", hidden: true }));
    const dialog = await screen.findByTestId("project-delete-confirm");
    await waitFor(() => expect(dialog.textContent).toContain("确定删除项目「官网」吗？将同时删除项目内的 3 个会话（可在回收区恢复）。"));
    expect(calls.some((c) => c.url.endsWith("/api/projects/p1/contents") && c.method === "GET")).toBe(true);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false); // nothing deleted before the confirm
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/projects/p1") && c.method === "DELETE")).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("project-delete-confirm")).toBeNull());
    const toast = useAppStore.getState().toasts.at(-1) as { message: string; actionLabel?: string; onAction?: () => void };
    expect(toast.message).toBe("已删除项目「官网」及其中 3 个会话");
    expect(toast.actionLabel).toBe("恢复");
    toast.onAction?.();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/projects/p1/restore") && c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.method === "POST")?.ifMatch).toBe('"' + "b".repeat(64) + '"');
  });

  it("取消 deletes nothing", async () => {
    render(<UnifiedShell><div /></UnifiedShell>);
    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    fireEvent.click(within(nav).getByRole("button", { name: "删除项目 官网", hidden: true }));
    const dialog = await screen.findByTestId("project-delete-confirm");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByTestId("project-delete-confirm")).toBeNull());
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});
