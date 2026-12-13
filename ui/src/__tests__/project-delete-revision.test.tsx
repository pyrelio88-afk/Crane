import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastStack } from "../components/InlineFeedback.tsx";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";

const original = "1".repeat(64), replacement = "2".repeat(64);
const contents = (revision = original, title = "周会") => ({
  projectId: "p", projectName: "测试", revision, count: 1, rooms: [{ id: title, title }], sessions: [], botSessions: [],
});
const one = { rooms: 1, sessions: 0, botSessions: 0 };
const deleted = () => Response.json({ ok: true, deleted: one, trashRevision: "f".repeat(64) });
const conflict = (code = "project_contents_changed") => Response.json({ ok: false, code }, { status: 409 });
const request = vi.fn<typeof fetch>();
const methods = () => request.mock.calls.map(([, init]) => init?.method ?? "GET");
const matches = () => request.mock.calls.filter(([, init]) => init?.method === "DELETE")
  .map(([, init]) => new Headers(init?.headers).get("If-Match"));
const button = (name: string) => screen.getByRole("button", { name });
const toast = () => useAppStore.getState().toasts.at(-1)!;
const open = (name = "测试") => {
  render(<><button id="crane-nav-trigger">侧栏</button><ToastStack /><UnifiedShell><div /></UnifiedShell></>);
  const opener = button(`删除项目 ${name}`);
  opener.focus();
  fireEvent.click(opener);
  return screen.getByTestId("project-delete-confirm");
};
const remove = async () => {
  await waitFor(() => expect(button("删除")).toBeEnabled());
  button("删除").focus();
  fireEvent.click(button("删除"));
};
function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code", navigationOpen: false, sideOpen: true, toasts: [], paletteOpen: false });
  useSidebarSources.setState({ code: { projects: [{ id: "p", name: "测试" }], threads: [], roles: [], activeKey: null, actions: {} } });
  vi.stubGlobal("fetch", request.mockReset());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useSidebarSources.setState({ code: null, bot: null });
  useAppStore.setState({ toasts: [], paletteOpen: false, projectTrashOpen: false, openOverlayCount: 0 });
});

describe("Project review and recovery", () => {
  it.each([
    { ...contents(), revision: undefined }, { ...contents(), revision: "*" }, { ...contents(), revision: "a".repeat(63) },
    { ...contents(), projectName: undefined }, { ...contents(), projectName: "  " }, { ...contents(), projectName: 12 },
    { ...contents(), projectId: "elsewhere" }, { ...contents(), count: 0 },
  ])("never enables an unguarded delete for an invalid overview %#", async (bad) => {
    request.mockResolvedValueOnce(Response.json(bad));
    const dialog = within(open());
    await dialog.findByRole("alert");
    expect(button("重新统计")).toBeEnabled();
    expect(dialog.queryByRole("button", { name: /删除/ })).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("invalidates the old snapshot immediately; the same count needs a fresh click with the new revision", async () => {
    const read = deferred(), write = deferred();
    request.mockResolvedValueOnce(Response.json(contents())).mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(read.promise).mockResolvedValueOnce(deleted());
    const dialog = within(open());
    expect(button("取消")).toHaveFocus();
    await remove();
    expect(dialog.getByRole("status")).toHaveFocus();
    expect(dialog.getByRole("status")).toHaveTextContent("正在删除");
    fireEvent.click(button("删除"));
    expect(button("取消")).toBeDisabled();
    expect(button("关闭弹窗")).toBeDisabled();
    fireEvent.click(button("关闭弹窗"));
    expect(dialog.getByRole("status")).toHaveFocus();
    await act(async () => write.resolve(conflict()));
    expect(dialog.getByRole("alert")).toHaveFocus();
    expect(dialog.getByRole("alert")).toHaveTextContent("未删除");
    expect(button("关闭弹窗")).toBeEnabled();
    expect(button("确认删除")).toBeDisabled();
    expect(dialog.queryByText(/1 个会话/)).toBeNull();
    fireEvent.click(button("确认删除"));
    expect(methods()).toEqual(["GET", "DELETE", "GET"]);
    await act(async () => read.resolve(Response.json(contents(replacement, "发布会"))));
    expect(dialog.getByRole("alert")).toHaveTextContent("请重新确认");
    expect(dialog.getByRole("alert")).toHaveFocus();
    expect(dialog.getByRole("list", { name: "当前会话" })).toHaveTextContent("发布会");
    expect(button("确认删除")).toHaveAccessibleDescription(/1 个会话/);
    fireEvent.click(button("确认删除"), { detail: 2 });
    expect(matches()).toEqual([`"${original}"`]);
    fireEvent.click(button("确认删除"));
    await screen.findByRole("button", { name: "恢复" });
    expect(matches()).toEqual([`"${original}"`, `"${replacement}"`]);
    await waitFor(() => expect(button("侧栏")).toHaveFocus());
    act(() => useSidebarSources.setState({ code: null }));
    expect(button("侧栏")).toHaveFocus();
  });

  it("binds the new project name, stable ID, submit and undo label to the refreshed snapshot", async () => {
    const read = deferred();
    request.mockResolvedValueOnce(Response.json(contents())).mockResolvedValueOnce(conflict())
      .mockReturnValueOnce(read.promise).mockResolvedValueOnce(deleted());
    const dialog = within(open());
    await remove();
    await dialog.findByText(/项目内容已变更/);
    expect(dialog.queryByText(/测试/)).toBeNull();
    expect(button("确认删除")).toBeDisabled();
    await act(async () => read.resolve(Response.json({ ...contents(replacement), projectName: "年度预算" })));
    expect(dialog.getByText("确定删除项目「年度预算」吗？")).toBeVisible();
    expect(dialog.getByText("p")).toBeVisible();
    expect(dialog.queryByText(/测试/)).toBeNull();
    expect(button("确认删除")).toHaveAccessibleDescription(/年度预算/);
    expect(matches()).toEqual([`"${original}"`]);
    fireEvent.click(button("确认删除"));
    await screen.findByRole("button", { name: "恢复" });
    expect(matches()).toEqual([`"${original}"`, `"${replacement}"`]);
    expect(toast().message).toContain("已删除项目「年度预算 · p」");
    expect(toast().message).not.toContain("测试");
  });

  it("a name missing from a fresh snapshot cannot be replaced by the opening row", async () => {
    request.mockResolvedValueOnce(Response.json(contents())).mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(Response.json({ ...contents(replacement), projectName: undefined }));
    const dialog = within(open());
    await remove();
    await dialog.findByText(/无法确认项目名称/);
    expect(dialog.queryByText(/测试/)).toBeNull();
    expect(dialog.queryByRole("button", { name: /删除/ })).toBeNull();
    expect(button("重新统计")).toBeEnabled();
    expect(methods()).toEqual(["GET", "DELETE", "GET"]);
  });

  it("an already stale opener uses the first preview name even before a conflict", async () => {
    request.mockResolvedValueOnce(Response.json({ ...contents(), projectName: "年度预算" }));
    const dialog = within(open());
    await dialog.findByText("确定删除项目「年度预算」吗？");
    expect(button("确认删除")).toBeEnabled();
    expect(dialog.queryByText(/测试/)).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("includes the stable ID on both namesake action labels and omits it on distinct rows", () => {
    const projects = ["proj-483da201", "proj-483da202"].map(id => ({ id, name: "测试" }));
    useSidebarSources.setState({ code: { ...useSidebarSources.getState().code!, projects: [...projects, { id: "q", name: "月报" }] } });
    render(<UnifiedShell><div /></UnifiedShell>);
    for (const { id } of projects) {
      expect(button(`在 测试 · ${id} 新建会话`)).toBeInTheDocument();
      expect(button(`删除项目 测试 · ${id}`)).toBeInTheDocument();
      expect(screen.getByText(id)).toBeVisible();
    }
    expect(screen.queryByText("q")).toBeNull();
    expect(button("删除项目 月报")).toBeInTheDocument();
  });

  it("keeps a failed re-read closed to deletion, supports in-place retry, then returns to the opener on cancel", async () => {
    request.mockResolvedValueOnce(Response.json(contents())).mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(Response.json({ error: "离线" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...contents(replacement), count: 0, rooms: [] }));
    const dialog = within(open());
    await remove();
    await dialog.findByText(/离线/);
    expect(dialog.getByRole("alert")).toHaveFocus();
    expect(dialog.queryByRole("button", { name: /删除/ })).toBeNull();
    button("重新统计").focus();
    fireEvent.click(button("重新统计"));
    await dialog.findByText(/项目内没有会话/);
    expect(dialog.getByRole("alert")).toHaveFocus();
    expect(button("确认删除")).toBeEnabled();
    fireEvent.click(button("取消"));
    await waitFor(() => expect(button("删除项目 测试")).toHaveFocus());
    expect(methods()).toEqual(["GET", "DELETE", "GET", "GET"]);
  });

  it("distinguishes namesakes, cancels an obsolete read, and never applies it to the reopened project", async () => {
    const pending = deferred();
    useSidebarSources.setState({ code: { ...useSidebarSources.getState().code!, projects: [{ id: "p", name: "测试" }, { id: "q", name: "测试" }] } });
    request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json({ ...contents(replacement), projectId: "q" }))
      .mockResolvedValueOnce(conflict("project_mutation_in_progress"));
    open("测试 · p");
    fireEvent.click(button("取消"));
    await waitFor(() => expect(screen.queryByTestId("project-delete-confirm")).toBeNull());
    fireEvent.click(button("删除项目 测试 · q"));
    const dialog = within(screen.getByTestId("project-delete-confirm"));
    expect(dialog.getByText("q")).toBeVisible();
    await act(async () => pending.resolve(Response.json(contents())));
    await remove();
    await dialog.findByText(/项目正在更新/);
    expect(dialog.getByRole("alert")).toHaveFocus();
    expect(button("重新统计")).toBeEnabled();
    expect(request.mock.calls.map(([url]) => url)).toEqual(["/api/projects/p/contents", "/api/projects/q/contents", "/api/projects/q"]);
    expect(matches()).toEqual([`"${replacement}"`]);
  });

  it("does not offer a blind retry after partial moves or a lost reply", async () => {
    request.mockResolvedValueOnce(Response.json(contents()))
      .mockResolvedValueOnce(Response.json({ ok: false, moved: one, error: "写入中断" }, { status: 500 }))
      .mockResolvedValueOnce(Response.json(contents())).mockRejectedValueOnce(new TypeError("network"));
    const dialog = within(open());
    await remove();
    await dialog.findByText(/已有 1 个会话移入回收区/);
    expect(dialog.getAllByRole("button")).toEqual([button("关闭")]);
    fireEvent.click(button("关闭"));
    await waitFor(() => expect(screen.queryByTestId("project-delete-confirm")).toBeNull());
    fireEvent.click(button("删除项目 测试"));
    await remove();
    await screen.findByText(/无法确认删除结果/);
    expect(screen.queryByRole("button", { name: "重新统计" })).toBeNull();
    expect(methods()).toEqual(["GET", "DELETE", "GET", "DELETE"]);
  });

  it("names the omitted item and offers its trash listing, not another restore; rapid activation makes only one request", async () => {
    const restore = deferred();
    request.mockResolvedValueOnce(Response.json(contents())).mockResolvedValueOnce(deleted()).mockReturnValueOnce(restore.promise);
    open();
    await remove();
    const action = await screen.findByRole("button", { name: "恢复" });
    const replay = toast().onAction;
    action.focus();
    fireEvent.click(action);
    expect(button("侧栏")).toHaveFocus();
    expect(toast().message).toContain("正在恢复");
    replay?.();
    await act(async () => restore.resolve(Response.json({ ok: true, restored: { ...one, rooms: 0 }, missing: ["周会"] })));
    expect(toast()).toMatchObject({ tone: "warning", durationMs: 0 });
    expect(toast().message).toContain("0 个会话已归入，1 个未随项目恢复");
    expect(screen.queryByRole("button", { name: /重试|恢复/ })).toBeNull();
    replay?.();
    expect(toast().message).toContain("周会");
    fireEvent.click(button("查看回收区"));
    expect(useAppStore.getState().paletteOpen).toBe(false);
    expect(useAppStore.getState().projectTrashOpen).toBe(true);
    expect(new Headers(request.mock.calls[2][1]?.headers).get("If-Match")).toBe('"' + "f".repeat(64) + '"');
    expect(methods()).toEqual(["GET", "DELETE", "POST"]);
    expect(request.mock.calls[2][0]).toBe("/api/projects/p/restore");
  });

  it("retries restore only on explicit activation after a known no-op and reports the actual success", async () => {
    request.mockResolvedValueOnce(Response.json(contents())).mockResolvedValueOnce(deleted())
      .mockResolvedValueOnce(conflict("project_mutation_in_progress")).mockResolvedValueOnce(Response.json({ ok: true, restored: one }));
    open();
    await remove();
    fireEvent.click(await screen.findByRole("button", { name: "恢复" }));
    const retry = await screen.findByRole("button", { name: "重试恢复" });
    expect(methods()).toEqual(["GET", "DELETE", "POST"]);
    fireEvent.click(retry);
    await screen.findByText("已恢复项目「测试」及其中 1 个会话");
    expect(methods()).toEqual(["GET", "DELETE", "POST", "POST"]);
  });
});
