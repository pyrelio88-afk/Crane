import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProjectSidebar, threadMatchesSearch } from "../modes/agent/ProjectSidebar.tsx";
import { buildSidebar, normalizeSearch } from "../features/sidebar/model.ts";
import { useAppStore } from "../store/app-store.ts";

const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const base = {
  projects: [{ id: "p1", name: "网关", color: "#2563eb", monogram: "网", primaryRepo: "/r", repos: ["/r"], scripts: [] }],
  roles: [{ id: "c", name: "码匠" }], activeThreadKey: null, hasClosedThreads: false,
  onSelectThread: () => {}, onCloseThread: () => {}, onRestoreClosedThread: () => {}, onTogglePin: () => {}, onSnoozeThread: () => {},
  onCreateThread: async () => {}, onProjectCreated: () => {}, onRunScript: () => {},
} as any;
// Threads without a project land in 「其他」, the group QA's fixture used.
const threads = [
  { key: "c/a", roleId: "c", sessionId: "a", title: "终端输出乱码", updated: Date.now(), running: false },
  { key: "c/b", roleId: "c", sessionId: "b", title: "Fix Login Page", updated: Date.now() - 1000, running: false },
  { key: "c/c", roleId: "c", sessionId: "c", title: "写文档", updated: Date.now() - 2000, running: false, projectId: "p1" },
  { key: "c/d", roleId: "c", sessionId: "d", title: "跑测试", updated: Date.now() - 3000, running: true },
] as any;
const rows = () => [...document.querySelectorAll(".crane-thread-row")].map((row) => row.getAttribute("data-thread-key"));

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code" });
  vi.stubGlobal("fetch", vi.fn(async () => ok({ prs: [] })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("R18-F1 thread search", () => {
  it("normalizes case, width and spaces; words may appear in any order", () => {
    expect(normalizeSearch("  ＦＩＸ　Login ")).toBe("fix login");
    expect(threadMatchesSearch(threads[1], "login fix")).toBe(true);
    expect(threadMatchesSearch(threads[1], "ｌｏｇｉｎ")).toBe(true);
    expect(threadMatchesSearch(threads[0], "乱码 终端")).toBe(true);
    expect(threadMatchesSearch(threads[0], "zzzzqq")).toBe(false);
    expect(threadMatchesSearch(threads[2], "网关", "网关")).toBe(true);
    expect(threadMatchesSearch({ ...threads[2], preview: "最后一条消息提到了缓存" }, "缓存")).toBe(true);
  });

  it("filters every group (其他 included), shows an empty state and clears", () => {
    render(<ProjectSidebar {...base} threads={threads} />);
    expect(rows()).toHaveLength(4);
    const box = screen.getByRole("searchbox", { name: "搜索线程" });
    fireEvent.change(box, { target: { value: "终端" } });
    expect(rows()).toEqual(["c/a"]);
    fireEvent.change(box, { target: { value: "LOGIN" } });
    expect(rows()).toEqual(["c/b"]);
    fireEvent.change(box, { target: { value: "zzzzqq" } });
    expect(rows()).toEqual([]);
    expect(screen.getByTestId("thread-search-empty").textContent).toContain("没有匹配「zzzzqq」的会话");
    fireEvent.click(within(screen.getByTestId("thread-search-empty")).getByRole("button", { name: "清除搜索" }));
    expect((box as HTMLInputElement).value).toBe("");
    expect(rows()).toHaveLength(4);
    fireEvent.change(box, { target: { value: "文档" } });
    expect(rows()).toEqual(["c/c"]);
    fireEvent.click(screen.getAllByRole("button", { name: "清除搜索" })[0]);
    expect(rows()).toHaveLength(4);
    fireEvent.change(box, { target: { value: "文档" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect((box as HTMLInputElement).value).toBe("");
  });
});

// R2a: the shell's sections are built by features/sidebar (buildSidebar); the same rules now hold there, for every kind.
describe("unified project and conversation sections", () => {
  const build = (items: any[], projects = base.projects, search = "") =>
    buildSidebar({ threads: items, projects, bots: [], rooms: [], search, now: Date.now() });
  const keys = (entries: Array<{ id: string }>) => entries.map((entry) => entry.id);

  it("keeps pinned and unpinned conversations in their own section; a dangling projectId falls back to 最近", () => {
    const items = [threads[0], { ...threads[1], pinned: true }, { ...threads[2], pinned: true }, { ...threads[3], projectId: "missing" }];
    const model = build(items);
    expect(model.projects.map((group) => [group.project.id, keys(group.entries)])).toEqual([["p1", ["c/c"]]]);
    expect(keys(model.recents)).toEqual(["c/b", "c/a", "c/d"]);
    expect(model.projects[0].entries[0].pinned).toBe(true);
  });

  it("finds projects by name when they are empty or have only a pinned conversation", () => {
    const projects = [...base.projects, { ...base.projects[0], id: "p2", name: "备用网关" }];
    const items = [{ ...threads[2], pinned: true }];
    expect(build(items, projects, "网关").projects.map((group) => [group.project.name, group.entries.length])).toEqual([["网关", 1], ["备用网关", 0]]);
    const narrowed = build(items, projects, "备用 网关");
    expect(narrowed.projects.map((group) => group.project.name)).toEqual(["备用网关"]);
    expect(narrowed.recents).toEqual([]);
  });
});

describe("R18-F1 thread rename / delete", () => {
  it("the 「…」 menu renames inline: Enter saves, Esc cancels", async () => {
    const onRename = vi.fn(async () => {});
    render(<ProjectSidebar {...base} threads={threads} onRenameThread={onRename} onDeleteThread={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix Login Page" }));
    const menu = screen.getByRole("menu", { name: "Fix Login Page 操作" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent?.trim())).toEqual(["重命名", "置顶", "归档", "删除…"]);
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.click(items[0]);
    const input = screen.getByRole("textbox", { name: "线程名称" }) as HTMLInputElement;
    expect(input.value).toBe("Fix Login Page");
    fireEvent.change(input, { target: { value: "登录页修复" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    expect(onRename).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "线程名称" })).toBeNull();

    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/b"]')!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "重命名" }));
    const again = screen.getByRole("textbox", { name: "线程名称" });
    fireEvent.change(again, { target: { value: "  登录页修复 " } });
    fireEvent.keyDown(again, { key: "Enter" });
    fireEvent.blur(again);
    await waitFor(() => expect(onRename).toHaveBeenCalledTimes(1));
    expect(onRename).toHaveBeenCalledWith("c/b", "登录页修复");
  });

  it("right-click opens the menu; Esc closes it; delete asks first with a danger button", async () => {
    const receipt = { roleId: "c", sessionId: "a", revision: "a".repeat(64) };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => url.endsWith("/sessions/a/removal")
      ? ok(init?.method === "DELETE" ? { ...receipt, ok: true } : { ...threads[0], ...receipt }) : ok({ prs: [] })));
    const onDelete = vi.fn(async () => {});
    render(<ProjectSidebar {...base} threads={threads} onRenameThread={vi.fn()} onDeleteThread={onDelete} />);
    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/a"]')!);
    expect(screen.getByRole("menu", { name: "终端输出乱码 操作" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/d"]')!);
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除…" })).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/a"]')!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除…" }));
    const confirm = await screen.findByTestId("thread-delete-confirm");
    expect(confirm.textContent).toContain("终端输出乱码");
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(onDelete).not.toHaveBeenCalled();

    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/a"]')!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除…" }));
    const danger = within(await screen.findByTestId("thread-delete-confirm")).getByRole("button", { name: "删除" });
    expect(danger.className).toContain("crane-ui-button--danger");
    await waitFor(() => expect(danger).toBeEnabled());
    fireEvent.click(danger);
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith("c/a"));
  });

  it("menu pin/archive items reuse the row actions", () => {
    const onPin = vi.fn(); const onClose = vi.fn();
    render(<ProjectSidebar {...base} threads={threads} onTogglePin={onPin} onCloseThread={onClose} onRenameThread={vi.fn()} />);
    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/c"]')!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "置顶" }));
    expect(onPin).toHaveBeenCalledWith("c/c");
    fireEvent.contextMenu(document.querySelector('[data-thread-key="c/c"]')!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "归档" }));
    expect(onClose).toHaveBeenCalledWith("c/c");
  });

  it("new-thread dialog focuses its first field, not the close button", async () => {
    render(<ProjectSidebar {...base} threads={threads} />);
    fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("关联项目"));
  });
});
