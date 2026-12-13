import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { BotPoolModal } from "../components/BotPoolModal.tsx";
import { FILTER_KEY, readSessionFilter } from "../features/sidebar/filter.ts";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import type { BotItem } from "../lib/types/bot.ts";
import { BotAccountsSection } from "../modes/bot/BotAccountsSection.tsx";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { BotModeWorkspace } from "../modes/bot/BotModeWorkspace.tsx";
import { BotPoolSource } from "../modes/bot/BotPoolSource.tsx";
import { useAppStore } from "../store/app-store.ts";

const bot: BotItem = { id: "demo", name: "测试 Bot", kind: "platform", presetId: "p", transport: "native", partition: "test" };
const platform = { id: "p", name: "演示平台" };
const empty = { platforms: [platform, { id: "q", name: "第二平台" }], accounts: [], summary: { totalAccounts: 0, signedIn: 0, withProxy: 0 } };
const fixture = {
  ...empty,
  accounts: ["signed-in", "expired", "unknown"].map((status, id) => ({
    status, id: String(id), platformId: "p", displayName: "测试账号 " + id, hasProxy: false, botIds: [bot.id],
  })),
  summary: { totalAccounts: 3, signedIn: 1, withProxy: 0 },
};
const unavailable = () => Response.json({ error: "服务暂不可用" }, { status: 503 });
const action = (name: string) => screen.getByRole("button", { name });
const search = () => screen.getByRole("searchbox", { name: "搜索对话" });

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code", sideOpen: true, navigationOpen: false, workbenchOpen: false, botPoolOpen: false,
    pendingDeletes: [], pendingNavigation: null, openOverlayCount: 0, botPoolSummary: null });
  useSidebarSources.setState({
    code: { threads: [], projects: [{ id: "p", name: "示例项目" }], roles: [], activeKey: null, actions: {} },
    bot: { bots: [], rooms: [], running: [], activeKey: null, actions: {} },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  useSidebarSources.setState({ code: null, bot: null });
});

describe("Conversation navigation", () => {
  it("clears search and both narrowing filters in one step without changing grouping or the stored folds", () => {
    localStorage.setItem(FILTER_KEY, JSON.stringify({ group: "recent", status: "failed", env: "worktree" }));
    localStorage.setItem("crane_shell_collapsed", '["bot"]');
    render(<UnifiedShell><div /></UnifiedShell>);
    fireEvent.change(search(), { target: { value: "超长查询词".repeat(150) } });
    fireEvent.keyDown(search(), { key: "Escape", isComposing: true });
    expect(search()).not.toHaveValue("");
    expect(screen.getByTestId("sidebar-search-empty")).toHaveTextContent("没有匹配的对话");
    expect(action("Bot")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(action("Bot"));
    fireEvent.click(action("清除搜索和筛选"));
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue("");
    expect(readSessionFilter()).toEqual({ group: "recent", status: "all", env: "all" });
    expect(localStorage.getItem("crane_shell_collapsed")).toBe('["bot"]');
    expect(screen.queryByTestId("sidebar-search-empty")).toBeNull();
  });

  it("allows keyboard access to project actions; a bad count cannot enable deletion and can be retried in place", async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ count: -1 })).mockResolvedValueOnce(Response.json({
      projectId: "p", projectName: "示例项目", count: 2, revision: "a".repeat(64), rooms: [{ id: "1", title: "周会" }, { id: "2", title: "月报" }], sessions: [], botSessions: [],
    }));
    vi.stubGlobal("fetch", request);
    render(<UnifiedShell><div /></UnifiedShell>);
    const project = screen.getByRole("button", { name: /^示例项目/ });
    project.focus();
    fireEvent.keyDown(project, { key: "ArrowRight" });
    expect(action("在 示例项目 新建会话")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(action("删除项目 示例项目")).toHaveFocus();
    fireEvent.click(document.activeElement!);
    const dialog = await screen.findByTestId("project-delete-confirm");
    await within(dialog).findByText(/会话数量无效/);
    expect(within(dialog).queryByRole("button", { name: "删除" })).toBeNull();
    fireEvent.click(action("重新统计"));
    await within(dialog).findByText(/同时删除项目内的 2 个会话（可在回收区恢复）/);
    expect(action("删除")).toBeEnabled();
    fireEvent.click(action("取消"));
    expect(request.mock.calls.map(([, init]) => init.method ?? "GET")).toEqual(["GET", "GET"]);
  });

  it("distinguishes unavailable and genuinely empty Bot conversations, then opens the existing add flow", async () => {
    let online = false;
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots") return online ? Response.json({ bots: [], presets: [] }) : unavailable();
      if (path === "/api/rooms") return Response.json([]);
      return Response.json({});
    }));
    render(<BotModeWorkspace />);
    const stage = within(screen.getByRole("main"));
    expect(stage.getByRole("status")).toHaveTextContent("正在读取对话");
    await stage.findByText("Bot 列表加载失败");
    expect(stage.queryByText("还没有 Bot 对话")).toBeNull();
    online = true;
    fireEvent.click(stage.getByRole("button", { name: "重试" }));
    await stage.findByText("还没有 Bot 对话");
    fireEvent.click(stage.getByRole("button", { name: "添加 Bot" }));
    expect(await screen.findByRole("dialog", { name: "添加 Bot" })).toBeInTheDocument();
  });

  it("keeps a successful Bot source visible beside a failed room source, then removes just the error", async () => {
    let online = false;
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/bots") return Response.json({ bots: [bot], presets: [] });
      if (path === "/api/rooms") return online ? Response.json([]) : unavailable();
      return Response.json({ messages: [] });
    }));
    render(<UnifiedShell><BotModeWorkspace active={false} /></UnifiedShell>);
    const list = within(screen.getByTestId("unified-sidebar"));
    expect(await list.findByText("群聊列表加载失败")).toBeInTheDocument();
    expect(list.getByRole("button", { name: /^测试 Bot/ })).toBeVisible();
    online = true;
    fireEvent.click(list.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(list.queryByRole("alert")).toBeNull());
    expect(list.getByRole("button", { name: /^测试 Bot/ })).toBeVisible();
  });
});

describe("Transcript recovery", () => {
  it("retries one failed Bot conversation without globally reloading other workspaces", async () => {
    const calls = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(Response.json({ messages: [] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/messages") ? calls() : Response.json({})));
    const before = useAppStore.getState().workspaceRevision;
    render(<BotStage bot={bot} pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} />);
    await screen.findByText("对话记录加载失败。");
    const transcript = action("重新加载").closest('[tabindex="-1"]');
    fireEvent.click(action("重新加载"));
    await screen.findByText("和 测试 Bot 开始对话");
    expect(transcript).toHaveFocus();
    expect(calls).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().workspaceRevision).toBe(before);
  });

  it("keeps existing text and restores typing focus when mentioning from a genuinely empty room", async () => {
    const room = { id: "empty", title: "讨论", members: [bot.id], created: 1 };
    const fetch = vi.fn(async (url: string) => Response.json(url.includes("/events?stream=0") ? { entries: [] } : room));
    vi.stubGlobal("fetch", fetch);
    render(<RoomStage room={room} bots={[bot]} pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} onRefreshRoom={vi.fn()} />);
    const actions = within(await screen.findByRole("region", { name: "讨论室已就绪" }));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "未发送" } });
    fireEvent.click(actions.getByRole("button", { name: "@测试 Bot" }));
    expect(input).toHaveValue("@测试 Bot 未发送");
    expect(input).toHaveFocus();
    fireEvent.click(actions.getByRole("button", { name: "请全员发言" }));
    expect(input).toHaveValue("@所有人 @测试 Bot 未发送");
    expect(input).toHaveFocus();
    expect(fetch.mock.calls.some(([url]) => url.endsWith("/messages"))).toBe(false);
  });

  it("never labels an unreadable room as ready; retry leaves the draft intact and offers the unloaded part again", async () => {
    const room = { id: "r", title: "讨论", members: ["demo"], created: 1 };
    const read = vi.fn().mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(Response.json({ entries: [{ id: 2, from: "user", text: "较新的消息", ts: 2 }], oldestId: 2, hasMore: true }))
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ entries: [{ id: 1, from: "user", text: "清晨的消息", ts: 1 }] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/events?stream=0") ? read() : Response.json(room)));
    render(<RoomStage room={room} bots={[bot]} pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} onRefreshRoom={vi.fn()} />);
    expect(screen.getByText("正在读取讨论记录…")).toBeInTheDocument();
    await screen.findByText(/讨论记录读取失败/);
    expect(screen.queryByText("讨论室已就绪")).toBeNull();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "未发送的草稿" } });
    fireEvent.click(action("重新加载"));
    await screen.findByText("较新的消息");
    expect(input).toHaveValue("未发送的草稿");
    fireEvent.click(action("加载更早消息"));
    await screen.findByText(/更早消息读取失败/);
    expect(screen.getByText("较新的消息")).toBeInTheDocument();
    fireEvent.click(action("重试加载更早消息"));
    await screen.findByText("清晨的消息");
    expect(screen.queryByText(/更早消息读取失败/)).toBeNull();
    expect(input).toHaveValue("未发送的草稿");
  });
});

describe("Bot accounts and channel permission states", () => {
  it("counts only signed-in accounts and never labels a failed lookup as an empty account", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(Response.json(fixture)));
    render(<BotAccountsSection bot={bot} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("服务暂不可用");
    expect(screen.queryByText("尚未关联账号")).toBeNull();
    fireEvent.click(action("重试"));
    await screen.findByText("1 个已登录");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByText("需重新登录")).toBeInTheDocument();
  });

  it("renders a single login entry, an optional proxy and a roving platform picker without any writes", async () => {
    const request = vi.fn(async (path: string, _init?: RequestInit) => Response.json(path === "/api/bot-accounts" ? empty : { clis: [] }));
    vi.stubGlobal("fetch", request);
    useAppStore.setState({ botPoolOpen: true });
    render(<BotPoolModal />);
    await screen.findByText("还没有平台登录账号");
    fireEvent.click(action("登录平台账号"));
    expect(screen.queryByText("还没有平台登录账号")).toBeNull();
    const radios = screen.getAllByRole("radio");
    expect(radios[0]).toHaveFocus();
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    expect(radios[1]).toHaveFocus();
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(radios[0].tabIndex).toBe(-1);
    const proxy = screen.getByLabelText("专用代理（可选）");
    expect(proxy.closest("details")).not.toHaveAttribute("open");
    expect(proxy).toHaveAttribute("type", "password");
    expect(request.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("does not allow a late stale response to replace new rows, or a refresh failure to erase them", async () => {
    let resolveOld!: (r: Response) => void;
    const old = new Promise<Response>((resolve) => { resolveOld = resolve; });
    const read = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(Response.json(fixture))
      .mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(Response.json(fixture));
    vi.stubGlobal("fetch", vi.fn((path: string) => path === "/api/bot-accounts" ? read() : Promise.resolve(Response.json({ clis: [] }))));
    useAppStore.setState({ botPoolOpen: true });
    render(<BotPoolModal />);
    act(() => useAppStore.getState().refreshWorkspace());
    await screen.findByText("测试账号 0");
    await act(async () => resolveOld(Response.json(empty)));
    expect(screen.getByText("测试账号 0")).toBeInTheDocument();
    fireEvent.click(action("刷新账号列表"));
    expect(await screen.findByRole("alert")).toHaveTextContent("显示上次结果");
    expect(screen.getByText("测试账号 0")).toBeInTheDocument();
    fireEvent.click(action("重试"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("never converts a failed permissions read into a grant prompt; retry reveals only closed channels", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(Response.json({ providers: [], closed: [{ id: "a", name: "专属通道" }] }));
    vi.stubGlobal("fetch", fetch);
    const onChange = vi.fn();
    render(<BotPoolSource botId="demo" value={{ provider: "", credential: "", model: "" }}
      busy={false} onChange={onChange} setBusy={vi.fn()} onError={vi.fn()} onNotice={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在读取渠道");
    expect(await screen.findByRole("alert")).toHaveTextContent("渠道列表加载失败");
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(action("重试"));
    expect(await screen.findByRole("button", { name: "对此 Bot 放行 专属通道" })).toBeEnabled();
    expect(screen.getByText(/默认不对 Bot 开放/)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([, init]) => init.method ?? "GET")).toEqual(["GET", "GET"]);
  });
});
