import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ProjectTrashDialog from "../features/sidebar/ProjectTrashDialog.tsx";
import { offerProjectRestore, openProjectTrash } from "../features/sidebar/project-recovery.ts";
import { useAppStore } from "../store/app-store.ts";

const first = "a".repeat(64), next = "b".repeat(64);
const item = { kind: "code", title: "首屏", state: "pending" };
const detached = { ...item, state: "detached", canRestoreDetached: true };
const row = { projectId: "p", name: "测试", deletedAt: 123456, revision: first, state: "deleted", items: [item] };
const list = (...projects: unknown[]) => Response.json({ projects, unreadable: 0 });
const request = vi.fn<typeof fetch>();
const methods = () => request.mock.calls.map(([, init]) => init?.method ?? "GET");
const match = (n: number) => new Headers(request.mock.calls[n][1]?.headers).get("If-Match");
const button = (name: string) => screen.getByRole("button", { name });
const open = () => {
  act(() => openProjectTrash());
  render(<ProjectTrashDialog />);
  return within(screen.getByRole("dialog", { name: "项目回收区" }));
};
function slow() {
  let resolve!: (result: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { resolve, promise };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", request.mockReset());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAppStore.setState({ projectTrashOpen: false, openOverlayCount: 0, toasts: [], pendingNavigation: null });
});

describe("durable project recovery", () => {
  it("labels only the current readable room copy and confirms the reviewed batch, not a guaranteed original", async () => {
    const room = { kind: "room", state: "pending", title: "记录甲" };
    request.mockResolvedValueOnce(list({ ...row, state: "legacy", items: [room, { ...room, title: "记录乙" }], currentOnlyRooms: [1] }))
      .mockResolvedValueOnce(Response.json({ ok: true, restored: { rooms: 2, sessions: 0, botSessions: 0 } }))
      .mockResolvedValueOnce(list());
    const view = open();
    const rooms = within(await view.findByRole("list", { name: "测试的会话" })).getAllByRole("listitem");
    expect(view.getByText(/需核对群聊存档/)).toBeVisible();
    expect(rooms[0]).toHaveTextContent(/记录甲.*本次将尝试恢复/);
    expect(rooms[0]).not.toHaveTextContent(/当前存档/);
    expect(rooms[1]).toHaveTextContent(/记录乙.*尝试恢复当前存档.*无法核对是否与删除时一致/);
    expect(view.queryByRole("button", { name: "恢复项目 测试" })).toBeNull();
    fireEvent.click(button("核对恢复范围"));
    expect(button("取消")).toHaveFocus();
    expect(button("确认恢复")).toHaveAccessibleDescription(/尝试恢复全部 2 个会话.*1 个群聊.*当前存档.*无法核对是否与删除时一致/);
    fireEvent.click(button("取消"));
    expect(methods()).toEqual(["GET"]);
    fireEvent.click(button("核对恢复范围"));
    fireEvent.click(button("确认恢复"));
    await view.findByText("回收区没有项目");
    expect(methods()).toEqual(["GET", "POST", "GET"]);
    expect(match(1)).toBe('"' + first + '"');
  });

  it.each([0, 4])("requires explicit review of a legacy batch with %i attempted and no skipped items", async count => {
    const items = Array.from({ length: count }, (_, n) => ({ ...item, kind: "bot", title: "记录" + n }));
    request.mockResolvedValueOnce(list({ ...row, state: "legacy", items }))
      .mockResolvedValueOnce(Response.json({ ok: true, restored: { rooms: 0, sessions: 0, botSessions: count } }))
      .mockResolvedValueOnce(list());
    const view = open();
    await view.findByText(/旧版记录，需核对/);
    expect(view.queryByRole("button", { name: "恢复项目 测试" })).toBeNull();
    expect(view.queryAllByText("本次将尝试恢复")).toHaveLength(count);
    for (const i of items) expect(view.getByText(i.title)).toBeVisible();
    fireEvent.click(button("核对恢复范围"));
    expect(button("取消")).toHaveFocus();
    expect(button("确认恢复")).toHaveAccessibleDescription(count
      ? "恢复项目「测试」，尝试恢复全部 4 个会话。" : "只恢复项目「测试」，没有会话。");
    fireEvent.click(button("取消"));
    expect(button("核对恢复范围")).toHaveFocus();
    fireEvent.click(button("核对恢复范围"));
    expect(methods()).toEqual(["GET"]);
    fireEvent.click(button("确认恢复"));
    await view.findByText("回收区没有项目");
    expect(methods()).toEqual(["GET", "POST", "GET"]);
    expect(match(1)).toBe('"' + first + '"');
    expect(view.getByRole("status")).toHaveTextContent(count ? "已恢复项目「测试」及其中 4 个会话" : "已恢复项目「测试」");
  });

  it.each(["legacy", "deleted"])("shows the scope of a %s review on each namesake, not a promised result", async state => {
    request.mockResolvedValueOnce(list({ ...row, state, items: [
      { ...item, kind: "room", state: "unverified" }, { ...item, state: "detached" }, { ...item, kind: "bot" },
    ] }));
    const view = open();
    const listItems = within(await view.findByRole("list", { name: "测试的会话" })).getAllByRole("listitem");
    fireEvent.click(button("核对恢复范围"));
    expect(button("确认恢复")).toHaveAccessibleDescription(/及 1 个会话，跳过 2 个会话/);
    expect(listItems[0]).toHaveTextContent(/群聊 · 首屏.*本次跳过：归属无法核对/);
    expect(listItems[1]).toHaveTextContent(/Code · 首屏.*本次跳过：原工作区绑定已解除/);
    expect(listItems[2]).toHaveTextContent(/Bot · 首屏.*本次将尝试恢复/);
    expect(view.queryByRole("button", { name: /独立会话/ })).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("does not announce a reviewed batch for a conflict, a separate choice or a direct restore", async () => {
    request.mockResolvedValueOnce(list(row, { ...row, projectId: "q", revision: next, state: "conflict" },
      { ...row, projectId: "r", revision: "c".repeat(64), state: "partial", items: [detached] }));
    const view = open();
    await view.findByRole("button", { name: "恢复为独立会话" });
    expect(button("恢复项目 测试 · p")).toBeVisible();
    expect(view.queryByText(/本次将尝试恢复|本次跳过：/)).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("explains an omitted Bot session without offering a restore or assuming its archive is missing", async () => {
    const bot = { kind: "bot", title: "周报", state: "unavailable" };
    const partial = { ...row, state: "partial", items: [
      { ...bot, canRestoreDetached: true, canRestoreRoom: true, canRestoreBound: true, localReview: first },
      { ...bot, title: "日报", state: "active" },
    ] };
    request.mockResolvedValueOnce(list(partial)).mockResolvedValueOnce(list(partial));
    const view = open();
    const cue = "这里不能单独恢复，刷新只更新列表。请在原电脑查找会话存档，保留原件。";
    await view.findByText(cue);
    fireEvent.click(button("刷新回收区"));
    await waitFor(() => expect(methods()).toEqual(["GET", "GET"]));
    const items = within(await view.findByRole("list", { name: "测试的会话" })).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Bot · 周报" + cue);
    expect(items[1]).toHaveTextContent("Bot · 日报已有同一标识的会话，不覆盖");
    expect(view.queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(view.queryByText("在原电脑核对存档")).toBeNull();
  });

  it("offers only a literal local inspection command for valid indexed unresolved records, without a request", async () => {
    const old = { ...item, state: "unverified", localReview: next };
    request.mockResolvedValueOnce(list({ ...row, state: "partial", items: [
      old, { ...old, kind: "room", title: "新会话", state: "active" },
      { ...old, localReview: "not a reference", title: "旧会话" }, { ...old, kind: "bot", title: "机器人" },
    ] }));
    const view = open();
    const action = await view.findByText("在原电脑核对存档");
    expect(action).toHaveAccessibleName("在原电脑核对存档 首屏");
    fireEvent.click(action);
    const command = view.getByRole("textbox", { name: "本机核对命令" }) as HTMLTextAreaElement;
    expect(command).toHaveValue("crane inspect-archive " + next);
    command.focus();
    expect(command.selectionEnd - command.selectionStart).toBe(command.value.length);
    expect(command.readOnly).toBe(true);
    expect(view.getByText(/原系统账户/)).toBeVisible();
    expect(view.getByText(/不会恢复会话/)).toBeVisible();
    expect(methods()).toEqual(["GET"]);
  });

  it("withholds indistinguishable offline inspection targets", async () => {
    const old = { ...item, state: "unverified", localReview: next };
    request.mockResolvedValueOnce(list({ ...row, state: "partial", items: [old, { ...old, localReview: first }] }));
    const view = open();
    await view.findByText(/未随项目恢复 ·/);
    expect(view.queryByText("在原电脑核对存档")).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it.each([undefined, "", "z".repeat(64), "*", "a".repeat(63)])("does not post an unguarded Undo for %s", (revision) => {
    offerProjectRestore("/api/projects/p", "测试", 1, 1, revision);
    const toast = useAppStore.getState().toasts.at(-1)!;
    expect(toast.actionLabel).toBe("查看回收区");
    toast.onAction?.();
    expect(useAppStore.getState().projectTrashOpen).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it("exposes malformed, conflicting, and unreadable records without restore controls; retry only reloads", async () => {
    request.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({
      unreadable: 1, projects: [{ ...row, revision: "*" }, { ...row, items: [{ ...item, state: "unknown" }] }, { ...row, state: "conflict" }],
    }));
    const view = open();
    await view.findByText(/无法读取回收记录/);
    fireEvent.click(button("重试"));
    await view.findByText(/3 条回收记录无法读取/);
    expect(view.getByText(/不覆盖现有项目/)).toBeVisible();
    expect(view.queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(methods()).toEqual(["GET", "GET"]);
  });

  it("requires review and a fresh gesture after a 409, without resubmitting the old or newly loaded receipt", async () => {
    const read = slow(), write = slow();
    const old = { ...row, state: "legacy", items: [{ ...item, state: "unverified" }] };
    request.mockResolvedValueOnce(list(old)).mockReturnValueOnce(write.promise).mockReturnValueOnce(read.promise)
      .mockResolvedValueOnce(Response.json({ ok: true, restored: { sessions: 0, rooms: 0, botSessions: 0 }, missing: ["重命名"] }))
      .mockResolvedValueOnce(list({ ...old, state: "partial", items: [{ ...old.items[0], title: "重命名" }] }));
    const view = open();
    await view.findByText(/归属无法核对/);
    fireEvent.click(button("核对恢复范围"));
    expect(button("取消")).toHaveFocus();
    fireEvent.keyDown(button("取消"), { key: "Escape" });
    expect(button("核对恢复范围")).toHaveFocus();
    fireEvent.click(button("核对恢复范围"));
    expect(button("确认恢复")).toHaveAccessibleDescription(/跳过 1 个会话/);
    fireEvent.click(button("确认恢复"), { detail: 2 });
    expect(methods()).toEqual(["GET"]);
    fireEvent.click(button("确认恢复"));
    expect(view.getByRole("status")).toHaveFocus();
    expect(view.getByRole("status")).toHaveTextContent("正在恢复");
    fireEvent.click(button("刷新回收区"));
    expect(methods()).toEqual(["GET", "POST"]);
    expect(match(1)).toBe('"' + first + '"');
    await act(async () => write.resolve(Response.json({ code: "project_trash_changed" }, { status: 409 })));
    expect(view.getByRole("status")).toHaveTextContent("已变更");
    expect(view.queryByRole("button", { name: /恢复/ })).toBeNull();
    await act(async () => read.resolve(list({ ...old, revision: next, items: [{ ...old.items[0], title: "重命名" }] })));
    expect(view.getByRole("status")).toHaveFocus();
    expect(methods()).toEqual(["GET", "POST", "GET"]);
    fireEvent.click(button("核对恢复范围"));
    fireEvent.click(button("确认恢复"));
    await view.findByText(/0 个会话已归入，1 个未随项目恢复：重命名/);
    await view.findByText(/未随项目恢复 ·/);
    expect(match(3)).toBe('"' + next + '"');
    expect(view.queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(methods()).toEqual(["GET", "POST", "GET", "POST", "GET"]);
  });

  it("never turns an unavailable item into detached recovery and sends exactly the reviewed detached index and revision", async () => {
    request.mockResolvedValueOnce(list({ ...row, state: "partial", items: [{ ...item, state: "unavailable", canRestoreDetached: true, title: "旧稿" }, detached] }))
      .mockResolvedValueOnce(Response.json({ ok: true, roleId: "writer", sessionId: "s" })).mockResolvedValueOnce(list());
    const view = open();
    await view.findByText(/原工作区绑定已解除/);
    fireEvent.click(button("恢复为独立会话"));
    expect(button("确认恢复")).toHaveAccessibleDescription(/仅将「首屏」恢复为独立会话，不再关联项目或工作区/);
    expect(methods()).toEqual(["GET"]);
    fireEvent.click(button("确认恢复"));
    await view.findByText("回收区没有项目");
    expect(methods()).toEqual(["GET", "POST", "GET"]);
    expect(request.mock.calls[1][0]).toBe("/api/projects/p/restore-detached");
    expect(match(1)).toBe('"' + first + '"');
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({ index: 1 });
    fireEvent.click(button("打开独立会话"));
    expect(useAppStore.getState().pendingNavigation?.target).toEqual({ kind: "code", roleId: "writer", sessionId: "s" });
    expect(useAppStore.getState().openOverlayCount).toBe(0);
  });

  it.each([[undefined, undefined], ["甲", "甲"], ["甲", " "], ["甲  组", "甲 组"]])("withholds ambiguous detached choices: %s / %s", async (a, b) => {
    request.mockResolvedValueOnce(list({ ...row, state: "partial", items: [{ ...detached, context: a }, { ...detached, context: b }] }));
    const view = open();
    await view.findByText(/同名会话无法区分/);
    expect(view.queryByRole("button", { name: /恢复为独立会话/ })).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("distinguishes namesakes by the verified context in the visible list, confirmation, and result", async () => {
    request.mockResolvedValueOnce(list({ ...row, state: "partial", items: [{ ...detached, context: "甲组" }, { ...detached, context: "乙组" }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, roleId: "editor", sessionId: "s" })).mockResolvedValueOnce(list());
    const view = open();
    await view.findByText(/首屏 · 乙组/);
    expect(view.getByText(/首屏 · 甲组/)).toBeVisible();
    fireEvent.click(button("恢复为独立会话 首屏 · 乙组"));
    expect(button("确认恢复 首屏 · 乙组")).toHaveAccessibleDescription(/首屏 · 乙组/);
    fireEvent.click(button("确认恢复 首屏 · 乙组"));
    await view.findByText(/「首屏 · 乙组」已恢复为独立会话/);
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({ index: 1 });
    expect(match(1)).toBe('"' + first + '"');
    expect(methods()).toEqual(["GET", "POST", "GET"]);
  });

  it("links visibly equal project names and Bot session titles to their own review, result and partial record", async () => {
    const hit = { ...item, kind: "bot", context: "编辑甲（尾号 012abc）" };
    const lost = { ...hit, context: "尾号 def345", state: "unavailable" };
    const east = { ...row, projectId: "east", name: "北区  交付", items: [hit, lost] };
    const west = { ...east, projectId: "west", name: "北区 交付", revision: next };
    const write = slow();
    request.mockResolvedValueOnce(list(east, west)).mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(list(east, { ...west, state: "partial", items: [lost] }));
    const view = open();
    await view.findByRole("heading", { name: "北区 交付 · east" });
    const westRow = within(view.getByRole("listitem", { name: "北区 交付 · west" }));
    const [attempt, skip] = westRow.getAllByRole("listitem");
    expect(attempt).toHaveTextContent(/Bot 编辑甲（尾号 012abc） · 首屏.*本次将尝试恢复/);
    expect(skip).toHaveTextContent(/Bot 尾号 def345 · 首屏.*本次跳过/);
    const review = westRow.getByRole("button", { name: "核对恢复范围" });
    expect(review).toHaveAccessibleDescription(/北区 交付 · west/);
    fireEvent.click(review);
    expect(button("确认恢复")).toHaveAccessibleDescription(/北区 交付 · west/);
    fireEvent.click(button("确认恢复"));
    expect(view.getByRole("status")).toHaveTextContent("正在恢复「北区 交付 · west」");
    expect(request.mock.calls[1][0]).toBe("/api/projects/west/restore");
    expect(match(1)).toBe('"' + next + '"');
    await act(async () => write.resolve(Response.json({ ok: true, restored: { rooms: 0, sessions: 0, botSessions: 1 },
      missing: ["首屏"], missingBotContext: lost.context })));
    await view.findByText(/未随项目恢复 ·/);
    expect(view.getByRole("status")).toHaveTextContent(/北区 交付 · west.*未随项目恢复：首屏 · Bot 尾号 def345/);
    const partial = within(view.getByRole("listitem", { name: "北区 交付 · west" }));
    expect(partial.getByRole("listitem")).toHaveTextContent("Bot 尾号 def345 · 首屏");
    expect(partial.queryByRole("button")).toBeNull();
    expect(methods()).toEqual(["GET", "POST", "GET"]);
  });

  it("keeps a compact private project tag visible without changing the selected path", async () => {
    const projectId = "private-project-with-a-long-suffix";
    request.mockResolvedValueOnce(list({ ...row, name: "Ａ 组", projectId, projectTag: "012345abcd" },
      { ...row, name: "A 组", revision: next })).mockResolvedValueOnce(Response.json({
      ok: true, restored: { rooms: 0, sessions: 1, botSessions: 0 },
    })).mockResolvedValueOnce(list());
    const view = open();
    const action = await view.findByRole("button", { name: "恢复项目 Ａ 组 · 编号 012345abcd" });
    expect(view.queryByText(/private-project/)).toBeNull();
    fireEvent.click(action);
    await view.findByText("回收区没有项目");
    expect(view.getByRole("status")).toHaveTextContent("已恢复项目「Ａ 组 · 编号 012345abcd」");
    expect(request.mock.calls[1][0]).toBe("/api/projects/" + projectId + "/restore");
    expect(match(1)).toBe('"' + first + '"');
  });

  it("ignores malformed Bot display hints without changing the reviewed recovery", async () => {
    const bad = "not/a/display-label";
    request.mockResolvedValueOnce(list({ ...row, items: [{ ...item, kind: "bot", context: bad }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, restored: { rooms: 0, sessions: 0, botSessions: 0 },
        missing: ["首屏"], missingBotContext: bad })).mockResolvedValueOnce(list());
    const view = open();
    await view.findByText("首屏");
    expect(view.queryByText(/not\/a/)).toBeNull();
    fireEvent.click(button("恢复项目 测试"));
    await view.findByText("回收区没有项目");
    expect(view.getByRole("status")).toHaveTextContent("未随项目恢复：首屏。");
    expect(view.queryByText(/not\/a/)).toBeNull();
    expect(methods()).toEqual(["GET", "POST", "GET"]);
  });

  it("retires an unused quick Undo for exactly the restored project, not its namesake", async () => {
    offerProjectRestore("/api/projects/p", "测试", 1, 1, first);
    offerProjectRestore("/api/projects/q", "测试", 1, 1, next);
    request.mockResolvedValueOnce(list(row, { ...row, projectId: "q", revision: next }))
      .mockResolvedValueOnce(Response.json({ ok: true, restored: { rooms: 0, sessions: 1, botSessions: 0 } }))
      .mockResolvedValueOnce(list({ ...row, projectId: "q", revision: next }));
    const view = open();
    fireEvent.click(await view.findByRole("button", { name: "恢复项目 测试 · p" }));
    await view.findByText(/已恢复项目「测试 · p」/);
    expect(useAppStore.getState().toasts).toHaveLength(1);
    expect(request.mock.calls[1][0]).toBe("/api/projects/p/restore");
    expect(match(1)).toBe('"' + first + '"');
    expect(methods()).toEqual(["GET", "POST", "GET"]);
  });

  it("shares one in-flight restore with Undo and reports a lost response truthfully", async () => {
    const pending = slow();
    offerProjectRestore("/api/projects/p", "测试", 1, 1, first);
    const undo = useAppStore.getState().toasts.at(-1)!.onAction!;
    request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(list(row)).mockResolvedValueOnce(list());
    undo();
    const view = open();
    fireEvent.click(await view.findByRole("button", { name: "恢复项目 测试" }));
    expect(methods()).toEqual(["POST", "GET"]);
    await act(async () => pending.resolve(Response.json({ ok: true })));
    await view.findByText("回收区没有项目");
    expect(view.getByRole("status")).toHaveTextContent("无法确认恢复结果");
    expect(methods()).toEqual(["POST", "GET", "GET"]);
  });

  it("does not populate a reopened dialog with an obsolete successful response", async () => {
    const old = slow();
    request.mockReturnValueOnce(old.promise).mockResolvedValueOnce(list());
    const view = open();
    expect(view.getByRole("status")).toHaveTextContent("正在读取");
    act(() => useAppStore.getState().setModal("projectTrashOpen", false));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => openProjectTrash());
    await screen.findByText("回收区没有项目");
    await act(async () => old.resolve(list(row)));
    expect(screen.queryByRole("button", { name: /恢复项目/ })).toBeNull();
    expect(methods()).toEqual(["GET", "GET"]);
  });
});

describe("individual recovery of an omitted Room", () => {
  const room = { kind: "room", title: "派车讨论", state: "separate", canRestoreRoom: true };
  const partial = { ...row, state: "partial" };

  it("explains the next step without offering unverified, conflicting or ambiguous items", async () => {
    request.mockResolvedValueOnce(list({ ...partial, items: [
      { ...room, state: "unavailable", title: "原件" }, { ...room, state: "active", title: "已用" },
      { ...room, state: "unverified", title: "旧版" }, { ...room, canRestoreRoom: undefined, title: "无凭据" },
      { ...room, title: "同名  一" }, { ...room, title: "同名 一" },
    ] }));
    const view = open();
    await view.findByText(/找回原文件后刷新回收区/);
    expect(view.getByText(/不会覆盖/)).toBeVisible();
    expect(view.getByText(/无法核实是否为本次删除/)).toBeVisible();
    expect(view.getByText(/同名群聊无法区分/)).toBeVisible();
    expect(view.queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("requires consent for a distinct target and only navigates after success and explicit Open", async () => {
    request.mockResolvedValueOnce(list({ ...partial, items: [
      { ...room, context: "…abc123" }, { ...room, context: "…def456" },
    ] })).mockResolvedValueOnce(Response.json({ ok: true, roomId: "r2-def456" }))
      .mockResolvedValueOnce(list({ ...partial, revision: next, items: [room] }));
    const view = open();
    const suffix = " 派车讨论 · …def456";
    const action = "恢复为独立群聊" + suffix;
    fireEvent.click(await view.findByRole("button", { name: action }));
    expect(button("取消")).toHaveFocus();
    fireEvent.keyDown(button("取消"), { key: "Escape" });
    expect(button(action)).toHaveFocus();
    fireEvent.click(button(action));
    const confirm = button("确认恢复" + suffix);
    expect(confirm).toHaveAccessibleDescription(/派车讨论 · …def456.*不归入任何项目/);
    fireEvent.click(confirm, { detail: 2 });
    expect(methods()).toEqual(["GET"]);
    fireEvent.click(confirm);
    await view.findByText(/已单独恢复群聊「派车讨论 · …def456」，未归入任何项目/);
    expect(methods()).toEqual(["GET", "POST", "GET"]);
    expect(request.mock.calls[1][0]).toBe("/api/projects/p/restore-room");
    expect(match(1)).toBe('"' + first + '"');
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({ index: 1 });
    expect(useAppStore.getState().pendingNavigation).toBeNull();
    fireEvent.click(button("打开群聊"));
    expect(useAppStore.getState().pendingNavigation?.target).toEqual({ kind: "room", roomId: "r2-def456" });
    expect(useAppStore.getState().openOverlayCount).toBe(0);
  });

  it.each([409, 200])("reloads but never reposts or claims success on a stale or incomplete %s reply", async status => {
    request.mockResolvedValueOnce(list({ ...partial, items: [room] }))
      .mockResolvedValueOnce(Response.json(status === 409 ? { code: "project_trash_changed" } : { ok: true }, { status }))
      .mockResolvedValueOnce(list({ ...partial, revision: next, items: [{ ...room, state: "active" }] }));
    const view = open();
    fireEvent.click(await view.findByRole("button", { name: "恢复为独立群聊 派车讨论" }));
    fireEvent.click(button("确认恢复 派车讨论"));
    await view.findByText(/已有同一标识的群聊/);
    expect(view.getByRole("status")).toHaveTextContent(status === 409 ? /派车讨论.*已变更/ : /派车讨论.*无法确认/);
    expect(view.queryByRole("button", { name: /恢复|打开/ })).toBeNull();
    expect(methods()).toEqual(["GET", "POST", "GET"]);
  });
});

describe("Code history explanations only", () => {
  const missing = { ...item, state: "unavailable", history: "missing" };
  const changed = { ...missing, title: "配套记录", history: "changed" };
  const old = { ...missing, title: "旧存档", state: "unverified", history: "unverified" };

  it("states what to check before a partial decision, with no inferred action", async () => {
    request.mockResolvedValueOnce(list({ ...row, items: [missing, changed] }));
    const view = open();
    await view.findByText(/未找到完整的会话存档.*刷新回收区/);
    expect(view.getByText(/会话存档有变化或无法读取.*跳过此会话/)).toBeVisible();
    fireEvent.click(button("核对恢复范围"));
    expect(button("确认恢复")).toHaveAccessibleDescription(/跳过 2 个会话/);
    expect(view.queryByRole("button", { name: /恢复为独立/ })).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("does not promise another bulk restore for a consumed receipt, or treat history as an action flag", async () => {
    request.mockResolvedValueOnce(list({ ...row, state: "partial", items: [
      missing, changed, old, { ...item, state: "unavailable", title: "仍有绑定" },
      { ...missing, title: "另存", kind: "room" }, { ...changed, title: "重名", state: "active" },
    ] }));
    const view = open();
    await view.findByText(/旧存档缺少核对依据/);
    expect(view.getAllByText(/不能重复恢复整个项目/)).toHaveLength(3);
    expect(view.getAllByText(/未找到完整的会话存档/)).toHaveLength(1);
    expect(view.getAllByText(/会话存档有变化或无法读取/)).toHaveLength(1);
    expect(view.queryByText(/现在恢复项目/)).toBeNull();
    expect(view.queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });
});

describe("single Code recovery with the original binding", () => {
  const bound = { ...item, state: "bound", canRestoreBound: true };
  const partial = { ...row, state: "partial", targetName: "校订版" };

  it("withholds a missing, conflicted, ineligible or indistinguishable destination", async () => {
    request.mockResolvedValueOnce(list({ ...partial, items: [
      { ...bound, title: "旧记录", canRestoreBound: undefined }, { ...bound, title: "新记录", state: "active" },
      { ...bound, title: "变化", state: "unavailable", history: "changed" }, { ...bound, title: "有冲突", canRestoreDetached: true },
      { ...bound, title: "同名  一" }, { ...bound, title: "同名 一" },
    ] }, { ...partial, revision: next, targetName: undefined, items: [bound] }));
    const view = open();
    await view.findByText(/同名会话无法区分/);
    expect(view.getAllByText(/不要为恢复而解绑/)).toHaveLength(3);
    expect(view.getByText(/找回原存档后刷新回收区/)).toBeVisible();
    expect(view.queryByRole("button", { name: /恢复/ })).toBeNull();
    expect(methods()).toEqual(["GET"]);
  });

  it("checks the chosen namesake and current project only, then opens the recovered thread on request", async () => {
    request.mockResolvedValueOnce(list({ ...partial, items: [
      { ...bound, context: "…abc1" }, { ...bound, context: "…def2" },
    ] })).mockResolvedValueOnce(Response.json({ ok: true, projectId: "p", roleId: "writer", sessionId: "s" }))
      .mockResolvedValueOnce(list({ ...partial, revision: next, items: [bound] }));
    const view = open(), suffix = " 首屏 · …def2";
    const action = "恢复到原项目" + suffix;
    fireEvent.click(await view.findByRole("button", { name: action }));
    expect(button("取消")).toHaveFocus();
    fireEvent.keyDown(button("取消"), { key: "Escape" });
    expect(button(action)).toHaveFocus();
    fireEvent.click(button(action));
    const confirm = button("确认恢复" + suffix);
    expect(confirm).toHaveAccessibleDescription(/首屏 · …def2.*校订版 · p.*保留原绑定.*不改动工作区文件/);
    fireEvent.click(confirm, { detail: 2 });
    expect(methods()).toEqual(["GET"]);
    fireEvent.click(confirm);
    await view.findByText(/已将「首屏 · …def2」恢复到项目「校订版 · p」/);
    expect(methods()).toEqual(["GET", "POST", "GET"]);
    expect(request.mock.calls[1][0]).toBe("/api/projects/p/restore-bound");
    expect(match(1)).toBe('"' + first + '"');
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({ index: 1 });
    expect(useAppStore.getState().pendingNavigation).toBeNull();
    fireEvent.click(button("打开会话"));
    expect(useAppStore.getState().pendingNavigation?.target).toEqual({ kind: "code", roleId: "writer", sessionId: "s" });
  });

  it.each([409, 200])("never assumes a stale or wrong-project %s reply restored a bound item", async status => {
    request.mockResolvedValueOnce(list({ ...partial, items: [bound] }))
      .mockResolvedValueOnce(Response.json(status === 409 ? { code: "project_trash_changed" }
        : { ok: true, projectId: "other", roleId: "writer", sessionId: "s" }, { status }))
      .mockResolvedValueOnce(list({ ...partial, revision: next, items: [{ ...bound, canRestoreBound: undefined }] }));
    const view = open();
    fireEvent.click(await view.findByRole("button", { name: "恢复到原项目 首屏" }));
    fireEvent.click(button("确认恢复 首屏"));
    await view.findByText(/不要为恢复而解绑/);
    expect(view.getByRole("status")).toHaveTextContent(status === 409 ? /首屏.*已变更/ : /首屏.*无法确认/);
    expect(view.queryByRole("button", { name: /恢复|打开/ })).toBeNull();
    expect(methods()).toEqual(["GET", "POST", "GET"]);
  });
});
