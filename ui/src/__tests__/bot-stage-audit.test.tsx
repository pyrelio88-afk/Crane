import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { BotModeWorkspace } from "../modes/bot/BotModeWorkspace.tsx";
import { BotWorkbench } from "../modes/bot/BotWorkbench.tsx";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import type { BotItem, RoomItem } from "../lib/types/bot.ts";
import { publishRoomActivity } from "../modes/bot/room-activity.ts";
import { BENCH_DRAWER_QUERY, DRAWER_QUERY } from "../lib/layout.ts";
import { NavSlotsContext } from "../lib/nav-slots.ts";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";
import { streamStore } from "../stream/stream-store.ts";

const bot: BotItem = { id: "audit-bot", kind: "persona", name: "审阅员", transport: "native", partition: "audit" };
const room: RoomItem = { id: "audit-room", title: "审阅群聊", members: [bot.id], mode: "manual", created: 1 };
const quote = { id: "q1", sourceLabel: "规范", text: "要复核的内容" };
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const base = { pendingQuotes: [], onRemoveQuote: vi.fn(), onClearQuotes: vi.fn() };
// iter-1203 群聊并入项目: rooms are no longer listed by the Bot list (standalone or not); the shell lists them inside their
// projects from the Bot workspace's published sidebar source, so these checks read that source instead of the old 群聊 list.
const inShell = (ui: React.ReactElement) => <NavSlotsContext.Provider value={{ code: null, bot: document.createElement("div"), search: "" }}>{ui}</NavSlotsContext.Provider>;
const publishedRooms = () => (useSidebarSources.getState().bot?.rooms ?? []) as Array<RoomItem & { last?: { text: string } }>;
/**
 * What `probe` returns at the first DOM mutation after which `ready` holds: the state another surface (the shell
 * sidebar) sees in the same frame the user first sees the stage, before any later task can catch it up.
 */
function atFirstPaint<T>(ready: () => boolean, probe: () => T): { value?: T; seen: boolean } {
  const out: { value?: T; seen: boolean } = { seen: false };
  const mo = new MutationObserver(() => { if (!out.seen && ready()) { out.seen = true; out.value = probe(); mo.disconnect(); } });
  mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  return out;
}
const hasHeading = (name: string) => [...document.querySelectorAll("h1,h2,h3,[role=heading]")].some((h) => h.textContent === name);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.CraneDesktop;
  useAppStore.setState({ workbenchOpen: false, navigationOpen: false, openOverlayCount: 0, approvals: [] });
});

describe("Bot stage audit", () => {
  it("preserves the roster portals when selection switches between Code and Bot", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots") return response({ bots: [{ ...bot, kind: "api" }], presets: [] });
      if (url === "/api/rooms") return response([room]);
      return response({ entries: [], messages: [] });
    }));
    const botSlot = document.body.appendChild(document.createElement("div"));
    // R2a: rooms are listed by the shell's unified sidebar, which this workspace feeds through its source.
    const slots = { code: null, bot: botSlot, search: "" };
    const workspace = (active: boolean) => <NavSlotsContext.Provider value={slots}><BotModeWorkspace active={active} /></NavSlotsContext.Provider>;
    const view = render(workspace(false));
    try {
      const botRow = await within(botSlot).findByRole("button", { name: bot.name });
      await waitFor(() => expect(useSidebarSources.getState().bot?.rooms.map((item) => item.id)).toEqual([room.id]));
      expect(botRow).not.toHaveAttribute("aria-current");
      expect(useSidebarSources.getState().bot?.activeKey).toBeNull();
      view.rerender(workspace(true));
      expect(await screen.findByRole("heading", { name: bot.name })).toBeInTheDocument();
      expect(botRow).toHaveAttribute("aria-current", "page");
      expect(useSidebarSources.getState().bot?.activeKey).toBe(`bot:${bot.id}`);
      expect(useSidebarSources.getState().bot?.rooms.map((item) => item.id)).toEqual([room.id]);
      view.rerender(workspace(false));
      expect(within(botSlot).getByRole("button", { name: bot.name })).toBe(botRow);
      expect(botRow).not.toHaveAttribute("aria-current");
      expect(useSidebarSources.getState().bot?.activeKey).toBeNull();
      expect(screen.queryByRole("heading", { name: bot.name })).not.toBeInTheDocument();
    } finally {
      view.unmount();
      botSlot.remove();
    }
    expect(useSidebarSources.getState().bot).toBeNull();
  });

  it("defaults imported account Bots to their native page and keeps history and explicit view choices accessible", async () => {
    const imported: BotItem = { ...bot, kind: "platform", transport: "webview", url: "https://example.test", migratedFrom: "botark", hasProxy: true };
    const preference = `crane_bot_view:${imported.id}`;
    const mount = vi.fn().mockResolvedValue({ ok: true });
    const hide = vi.fn();
    window.CraneDesktop = { botView: { mount, reload: vi.fn(), hide } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => response(url.endsWith("/messages")
      ? { messages: [{ id: 42, type: "assistant", text: "一条本机历史消息" }] } : {})));
    const onLocated = vi.fn();
    const view = render(<BotStage {...base} bot={imported} />);
    await waitFor(() => expect(mount).toHaveBeenCalledWith({ botId: imported.id, bounds: null }));
    expect(screen.queryByRole("link", { name: "在系统浏览器打开" })).toBeNull();
    view.rerender(<BotStage {...base} bot={imported} locateEventId={42} onLocated={onLocated} />);
    expect(await screen.findByText("一条本机历史消息")).toBeInTheDocument();
    // onLocated fires from useDeterministicScroll's passive locate effect, which can flush after findByText resolves.
    await waitFor(() => expect(onLocated).toHaveBeenCalledOnce());
    await waitFor(() => expect(hide).toHaveBeenCalledOnce());
    expect(localStorage.getItem(preference)).toBeNull();
    view.rerender(<BotStage {...base} bot={imported} />);
    expect(screen.getByRole("radio", { name: "对话视图" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "对话视图" }));
    view.unmount();
    render(<BotStage {...base} bot={imported} />);
    expect(screen.getByRole("radio", { name: "对话视图" })).toHaveAttribute("aria-checked", "true");
    expect(mount).toHaveBeenCalledOnce();
  });

  it("reserves one native-view overlay guard for the sidebar or inspector drawer", async () => {
    const webBot: BotItem = { ...bot, kind: "platform", transport: "webview", url: "https://example.test" };
    const mount = vi.fn().mockResolvedValue({ ok: true });
    window.CraneDesktop = { botView: { mount, reload: vi.fn(), hide: vi.fn() } };
    vi.stubGlobal("matchMedia", vi.fn((media: string) => ({
      matches: media === DRAWER_QUERY || media === BENCH_DRAWER_QUERY,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots") return response({ bots: [webBot], presets: [] });
      if (url === "/api/rooms") return response([]);
      return response({});
    }));
    const view = render(<BotModeWorkspace />);
    expect(await screen.findByRole("region", { name: /原生网页/ })).toBeInTheDocument();
    expect(useAppStore.getState().openOverlayCount).toBe(0);
    act(() => useAppStore.getState().toggleNavigation(true));
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    expect(screen.getByTestId("webview-occlusion-guard")).toBeInTheDocument();
    act(() => useAppStore.getState().toggleWorkbench(true));
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    act(() => useAppStore.getState().toggleWorkbench(false));
    expect(useAppStore.getState().openOverlayCount).toBe(0);
    expect(screen.queryByTestId("webview-occlusion-guard")).not.toBeInTheDocument();
    expect(mount).toHaveBeenCalledOnce();
    view.unmount();
  });

  it("loads the vault only on opening its tab and keeps the Bot and room roster usable on failure", async () => {
    let failVault!: (value: Response) => void;
    const vault = new Promise<Response>((resolve) => { failVault = resolve; });
    const vaultRequest = vi.fn().mockReturnValueOnce(vault).mockResolvedValue(response({ mounts: [] }));
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/vault/mounts") return vaultRequest();
      if (url === "/api/bots") return response({ bots: [{ ...bot, kind: "platform" }], presets: [] });
      if (url === "/api/rooms") return response([room]);
      return response({ entries: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ mode: "bot", workbenchOpen: false });
    // The rooms reach the sidebar in the same commit that shows the Bot (not one scheduler task later), whichever request lands first.
    const firstPaint = atFirstPaint(() => hasHeading(bot.name), () => publishedRooms().map((r) => r.title));
    render(inShell(<BotModeWorkspace />));
    expect(await screen.findByRole("heading", { name: bot.name })).toBeInTheDocument();
    expect(firstPaint).toEqual({ seen: true, value: [room.title] });
    expect(publishedRooms().map((r) => r.title)).toContain(room.title);
    expect(vaultRequest).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ workbenchOpen: true }));
    const library = await screen.findByRole("tab", { name: "资料库" });
    expect(vaultRequest).not.toHaveBeenCalled();
    fireEvent.click(library);
    expect(await screen.findByText("正在读取文件库…")).toBeInTheDocument();
    expect(vaultRequest).toHaveBeenCalledTimes(1);
    await act(async () => failVault(response({ error: "文件库离线" }, 503)));
    expect(await screen.findByText(/文件库加载失败/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: bot.name, level: 1 })).toBeInTheDocument();
    expect(publishedRooms().map((r) => r.title)).toContain(room.title);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("授权目录与文件")).toBeInTheDocument();
    expect(vaultRequest).toHaveBeenCalledTimes(2);
  });

  it("renders room summaries without per-room requests and keeps updates that arrive during loading", async () => {
    let completeRooms!: (value: Response) => void;
    const pendingRooms = new Promise<Response>((resolve) => { completeRooms = resolve; });
    const otherRoom = { ...room, id: "other-room", title: "其余群聊", last: { id: 8, ts: 2, from: "user", text: "另一条最后消息" } };
    const roomRequest = vi.fn(() => pendingRooms);
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/bots") return response({ bots: [{ ...bot, kind: "platform" }], presets: [] });
      if (url === "/api/rooms") return roomRequest();
      return response({ entries: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(inShell(<BotModeWorkspace />));
    await waitFor(() => expect(roomRequest).toHaveBeenCalledOnce());
    await act(async () => {
      publishRoomActivity({ roomId: room.id, last: { id: 2, from: "user", ts: 42, text: "响应返回前的新回复" }, running: true });
      publishRoomActivity({ roomId: room.id, running: false });
      completeRooms(response([{ ...room, last: { id: 1, from: "user", ts: 14, text: "旧回复" }, running: true }, otherRoom]));
    });
    const lastOf = (id: string) => publishedRooms().find((r) => r.id === id)?.last?.text;
    await waitFor(() => expect(lastOf(room.id)).toBe("响应返回前的新回复"));
    expect(lastOf(otherRoom.id)).toBe("另一条最后消息");
    expect(publishedRooms().some((r) => r.last?.text === "旧回复")).toBe(false);
    act(() => publishRoomActivity({ roomId: otherRoom.id, last: { id: 9, from: "user", ts: 90, text: "未打开房间的新回复" } }));
    expect(lastOf(otherRoom.id)).toBe("未打开房间的新回复");
    expect(fetchMock.mock.calls.map(([url]) => url).filter((url) => url.startsWith("/api/rooms"))).toEqual(["/api/rooms"]);
  });

  it("consumes room quotes after an acknowledged post even if Bot mode has remounted", async () => {
    let completePost!: (value: Response) => void;
    const post = new Promise<Response>((resolve) => { completePost = resolve; });
    localStorage.setItem("crane_bot_quotes", JSON.stringify({ [`room:${room.id}`]: [quote] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === `/api/rooms/${room.id}/messages`) return post;
      if (url === "/api/bots") return response({ bots: [], presets: [] });
      if (url === "/api/rooms") return response([room]);
      if (url === "/api/vault/mounts") return response({ mounts: [] });
      return response({ entries: [], running: false });
    }));
    const first = render(<BotModeWorkspace />);
    const send = await screen.findByRole("button", { name: "发送房间消息" });
    expect(screen.getByText("@引用 规范")).toBeInTheDocument();
    fireEvent.click(send);
    first.unmount();
    render(<BotModeWorkspace />);
    expect(await screen.findByText("@引用 规范")).toBeInTheDocument();
    await act(async () => completePost(response({ entry: { id: 1 }, targets: [] })));
    expect(screen.queryByText("@引用 规范")).toBeNull();
    expect(JSON.parse(localStorage.getItem("crane_bot_quotes")!)[`room:${room.id}`]).toEqual([]);
  });

  it("shows loading before the empty state and retries a failed history request", async () => {
    let failHistory!: (value: Response) => void;
    const delayedHistory = new Promise<Response>((resolve) => { failHistory = resolve; });
    const loadHistory = vi.fn().mockReturnValueOnce(delayedHistory).mockResolvedValueOnce(response({ messages: [] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/messages") ? loadHistory() : response({})));
    render(<BotStage {...base} bot={bot} />);
    expect(screen.getByText("正在读取对话记录…")).toBeInTheDocument();
    expect(screen.queryByText("和 审阅员 开始对话")).toBeNull();
    await act(async () => failHistory(response({ error: "history unavailable" }, 500)));
    expect(await screen.findByText("对话记录加载失败。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(await screen.findByText("和 审阅员 开始对话")).toBeInTheDocument();
    expect(screen.queryByText("对话记录加载失败。")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Bot 消息" })).toHaveAttribute("rows", "1");
  });

  it("opens a previously collapsed run configuration for a Bot configuration error", async () => {
    localStorage.setItem("crane_bot_inspector_sections_v1", JSON.stringify({ compute: false }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots") return response({ bots: [{ ...bot, kind: "api" }], presets: [] });
      if (url === "/api/rooms") return response([]);
      if (url.endsWith("/messages")) return response({ messages: [] });
      if (url.endsWith("/chat")) return new Response('data: {"type":"error","code":"bot_configuration_required","text":"先配置算力","deliveryStatus":"failed_not_accepted"}\n\n');
      return response({});
    }));
    render(<BotModeWorkspace />);
    const composer = await screen.findByRole("textbox", { name: "Bot 消息" });
    fireEvent.change(composer, { target: { value: "一次验证" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "去配置" }));
    const configuration = await screen.findByRole("button", { name: "算力承载与运行配置" });
    expect(configuration).toHaveAttribute("aria-expanded", "true");
  });

  it("opens the authorized library directly from the Bot composer", async () => {
    const vaultRequest = vi.fn(() => response({ mounts: [] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots") return response({ bots: [{ ...bot, kind: "api" }], presets: [] });
      if (url === "/api/rooms") return response([]);
      if (url.endsWith("/messages")) return response({ messages: [] });
      if (url === "/api/vault/mounts") return vaultRequest();
      return response({});
    }));
    render(<BotModeWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: "添加资料" }));
    fireEvent.click(screen.getByRole("button", { name: "添加资料库引用" }));
    expect(await screen.findByRole("tab", { name: "资料库" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("textbox", { name: "授权本地目录" })).toBeVisible();
    expect(vaultRequest).toHaveBeenCalledOnce();
  });

  it("keeps imported Hermes records readable without connecting and separates them from the live session", async () => {
    const imported = { ...bot, kind: "platform", presetId: "hermes", migratedFrom: "botark" } as const;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/messages?local=1")) return response({ messages: [{ id: 1, type: "assistant", text: "本机归档回复" }] });
      if (url.endsWith("/messages?sessionId=live-17")) return response({ messages: [{ id: "r1", type: "assistant", text: "Hermes 当前回复" }] });
      return response({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<BotStage {...base} bot={imported} />);
    expect(await screen.findByText("本机归档回复")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Hermes 会话" })).toBeDisabled();
    expect(screen.queryByRole("textbox", { name: "Bot 消息" })).not.toBeInTheDocument();

    view.rerender(<BotStage {...base} bot={imported} hermes={{ configuration: { baseUrl: "http://localhost:8642", sessionId: "live-17" } }} />);
    fireEvent.click(screen.getByRole("radio", { name: "Hermes 会话" }));
    expect(await screen.findByText("Hermes 当前回复")).toBeInTheDocument();
    expect(screen.queryByText("本机归档回复")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Bot 消息" })).toBeVisible();
  });

  it("synchronizes only the selected imported Bot and leaves existing history visible on failure", async () => {
    const imported = { ...bot, kind: "api", migratedFrom: "botark" } as const;
    let settle!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { settle = resolve; });
    const sync = vi.fn().mockReturnValueOnce(pending).mockImplementation(async () => response({ addedMessages: 2 }));
    const refresh = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === `/api/bots/${bot.id}/sync-botark` && init?.method === "POST") return sync();
      if (url.endsWith("/messages")) return response({ messages: [{ id: 1, type: "assistant", text: "之前保存的回复" }] });
      return response({ accounts: [], platforms: [] });
    }));
    render(<><BotStage {...base} bot={imported} /><BotWorkbench activeBot={imported} activeRoom={null}
      onMountsChanged={() => {}} onBotsChanged={refresh} onQuoteToChat={() => {}} /></>);
    const action = screen.getByRole("button", { name: "从 BotArk 同步" });
    expect(await screen.findByText("之前保存的回复")).toBeInTheDocument();
    fireEvent.click(action);
    fireEvent.click(action);
    expect(sync).toHaveBeenCalledOnce();
    await act(async () => settle(response({ error: "BotArk 数据暂不可用" }, 409)));
    expect(screen.getByText("BotArk 数据暂不可用")).toBeInTheDocument();
    expect(screen.getByText("之前保存的回复")).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
    fireEvent.click(action);
    expect(await screen.findByText("已从 BotArk 同步 2 条新消息")).toBeInTheDocument();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps Bot memory and approvals separate when a Bot borrows a Code persona", async () => {
    const attached = { ...bot, kind: "api", personaRoleId: "code-persona" } as const;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `/api/bots/${bot.id}/memory`) return response({ notes: "- Bot 专属记忆", enabled: true, facts: [], origin: "bot" });
      if (url.endsWith("/messages")) return response({ messages: [] });
      return response({ accounts: [], platforms: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const request = { sessionId: "sample", call: { id: "call", name: "read", args: {} }, risk: "read" } as const;
    useAppStore.setState({ approvals: [
      { ...request, requestId: "code", roleId: "code-persona", reason: "Code 审批" },
      { ...request, requestId: "code-collision", roleId: `bot-${bot.id}`, reason: "同名 Code 审批" },
      { ...request, requestId: "bot", roleId: `bot-${bot.id}`, botId: bot.id, reason: "当前 Bot 审批" },
    ] });

    render(<><BotStage {...base} bot={attached} /><BotWorkbench activeBot={attached} activeRoom={null}
      onMountsChanged={() => {}} onBotsChanged={() => {}} onQuoteToChat={() => {}} /></>);
    expect(screen.getAllByText("当前 Bot 审批").length).toBeGreaterThan(0);
    expect(screen.queryByText("Code 审批")).not.toBeInTheDocument();
    expect(screen.queryByText("同名 Code 审批")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "记忆" }));
    expect(await screen.findByText("Bot 专属记忆")).toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url).some((url) => url.includes("code-persona"))).toBe(false);
  });

  it("reports failed pin and export actions without pretending to change the conversation", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "PATCH"
      ? response({ error: "服务离线" }, 500) : response({})));
    const onBotUpdated = vi.fn();
    render(<BotStage {...base} bot={bot} onBotUpdated={onBotUpdated} />);
    const more = screen.getByRole("button", { name: "更多 Bot 操作" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("button", { name: "置顶" }));
    expect(await screen.findByText(/置顶失败/)).toBeInTheDocument();
    expect(onBotUpdated).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(more);
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("button", { name: "复制对话为 Markdown" }));
    expect(await screen.findByText(/复制对话失败/)).toBeInTheDocument();
    expect(screen.queryByText("已复制为 Markdown")).toBeNull();
  });

  it.each([
    { reason: undefined, message: "网页账号启动失败。请检查平台连接和网络设置。" },
    { reason: "后台网页仍在完成关闭。请稍后重试。", message: "后台网页仍在完成关闭。请稍后重试。" },
  ])("shows a failed native mount and retries it on refresh: $message", async ({ reason, message }) => {
    const mount = vi.fn().mockResolvedValueOnce({ ok: false, reason }).mockResolvedValueOnce({ ok: true });
    const reload = vi.fn();
    window.CraneDesktop = { botView: { mount, reload, hide: vi.fn() } };
    render(<BotStage {...base} bot={{ ...bot, transport: "webview", url: "https://example.com" }} />);
    expect(await screen.findByText(message)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "更多 Bot 操作" }));
    fireEvent.click(screen.getByRole("button", { name: "刷新网页" }));
    await waitFor(() => expect(mount).toHaveBeenCalledTimes(2));
    expect(reload).not.toHaveBeenCalled();
    expect(screen.queryByText(message)).toBeNull();
  });

  it("ignores stale native mount results without showing an error banner", async () => {
    const mount = vi.fn().mockResolvedValueOnce({ ok: false, stale: true, botId: bot.id, reason: "不应显示的过期错误" });
    window.CraneDesktop = { botView: { mount, reload: vi.fn(), hide: vi.fn() } };
    render(<BotStage {...base} bot={{ ...bot, transport: "webview", url: "https://example.com" }} />);
    await waitFor(() => expect(mount).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("不应显示的过期错误")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it.each([
    { label: "hibernation pending", outcome: { ok: false, blocked: true, reason: "后台网页仍在完成关闭。请稍后重试。" }, message: "后台网页仍在完成关闭。请稍后重试。" },
    { label: "blocked proxy", outcome: { ok: false, blocked: true, reason: "代理不可用，已断开（不会用本机真实 IP 连接）" }, message: "代理不可用，已断开（不会用本机真实 IP 连接）" },
  ])("retries a blocked native mount from the inline retry button ($label)", async ({ outcome, message }) => {
    const mount = vi.fn().mockResolvedValueOnce(outcome).mockResolvedValueOnce({ ok: true });
    const hide = vi.fn();
    window.CraneDesktop = { botView: { mount, reload: vi.fn(), hide } };
    render(<BotStage {...base} bot={{ ...bot, transport: "webview", url: "https://example.com", hasProxy: true }} />);
    expect(await screen.findByText(message)).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "重试" });
    fireEvent.click(retry);
    await waitFor(() => expect(mount).toHaveBeenCalledTimes(2));
    expect(hide).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(message)).toBeNull();
  });

  it("retries a rejected native mount from the inline retry button", async () => {
    const mount = vi.fn().mockRejectedValueOnce(new Error("代理服务暂时超时")).mockResolvedValueOnce({ ok: true });
    const hide = vi.fn();
    window.CraneDesktop = { botView: { mount, reload: vi.fn(), hide } };
    render(<BotStage {...base} bot={{ ...bot, transport: "webview", url: "https://example.com", hasProxy: true }} />);
    expect(await screen.findByText("代理服务暂时超时")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mount).toHaveBeenCalledTimes(2));
    expect(hide).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("代理服务暂时超时")).toBeNull();
  });

  it("keeps an uncertain delivery when an earlier conversation exchange has the same text", async () => {
    const key = `crane_bot_pending:${bot.id}:default`;
    localStorage.setItem(key, JSON.stringify([{
      requestId: "current-request", prompt: "重复的问题", rawText: "重复的问题", quotes: [], status: "sending", createdAt: 2,
    }]));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/reconcile")) return response({ error: "暂时不可用" }, 503);
      if (url.endsWith("/messages")) return response({ messages: [
        { id: 1, type: "user", text: "重复的问题" },
        { id: 2, type: "assistant", text: "上一次的回复" },
      ] });
      return response({});
    }));
    render(<BotStage {...base} bot={bot} />);
    expect(await screen.findByText("上一次的回复")).toBeInTheDocument();
    expect(await screen.findByText("送达状态待确认")).toBeInTheDocument();
    expect(localStorage.getItem(key)).toContain("current-request");
  });

  it("restores quote-only Bot deliveries without erasing unrelated drafts", async () => {
    localStorage.setItem(`crane_bot_pending:${bot.id}:default`, JSON.stringify([{
      requestId: "quote-only", prompt: `[引用 ${quote.sourceLabel}]\n${quote.text}`, rawText: "", quotes: [quote], status: "failed_not_accepted", createdAt: 2,
    }]));
    vi.stubGlobal("fetch", vi.fn(async () => response({})));
    const restore = vi.fn();
    render(<BotStage {...base} bot={bot} onRestoreQuotes={restore} />);
    const editor = screen.getByRole("textbox", { name: "Bot 消息" });
    const restoreButton = screen.getByRole("button", { name: "放回输入框" });
    fireEvent.change(editor, { target: { value: "正在编辑的新草稿" } });
    expect(restoreButton).toBeDisabled();
    fireEvent.click(restoreButton);
    expect(restore).not.toHaveBeenCalled();
    expect(screen.getByText("发送失败")).toBeInTheDocument();
    fireEvent.change(editor, { target: { value: "" } });
    fireEvent.click(restoreButton);
    expect(restore).toHaveBeenCalledWith([quote]);
    expect(screen.queryByText("发送失败")).toBeNull();
  });

  it("locks a pending room post and preserves mentions, text and quotes when it is rejected", async () => {
    let rejectPost!: (value: Response) => void;
    const post = vi.fn().mockReturnValueOnce(new Promise<Response>((resolve) => { rejectPost = resolve; }))
      .mockResolvedValueOnce(response({ entry: { id: 1 }, targets: [] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => url.endsWith("/messages")
      ? post(JSON.parse(String(init?.body))) : response({ entries: [], running: false })));
    const consume = vi.fn();
    render(<RoomStage {...base} room={room} bots={[bot]} pendingQuotes={[quote]} onConsumeQuotes={consume} onRefreshRoom={() => {}} />);
    const editor = screen.getByRole("textbox", { name: "群聊消息" });
    const send = screen.getByRole("button", { name: "发送房间消息" });
    fireEvent.change(editor, { target: { value: "@" } });
    fireEvent.click(screen.getByRole("button", { name: "@审阅员" }));
    fireEvent.click(send);
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(post).toHaveBeenCalledTimes(1);
    expect(send).toBeDisabled();
    expect(consume).not.toHaveBeenCalled();
    await act(async () => rejectPost(response({ error: "此房间正在接力" }, 409)));
    expect(await screen.findByText("此房间正在接力")).toBeInTheDocument();
    expect(editor).toHaveValue("@审阅员 ");
    expect(screen.getByText("@引用 规范")).toBeInTheDocument();
    fireEvent.click(send);
    await waitFor(() => expect(consume).toHaveBeenCalledWith([quote.id]));
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ mentionIds: [bot.id], text: expect.stringContaining(quote.text) }));
    expect(within(screen.getByRole("toolbar", { name: "会话顶栏" })).getByRole("status")).toHaveTextContent("手动 @");
  });

  it("leaves a newer room draft in place after sending the previous draft", async () => {
    let completePost!: (value: Response) => void;
    const post = new Promise<Response>((resolve) => { completePost = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/messages") ? post : response({ entries: [], running: false })));
    const view = () => render(<RoomStage {...base} room={room} bots={[bot]} onRefreshRoom={() => {}} />);
    const original = view();
    let editor = screen.getByRole("textbox", { name: "群聊消息" });
    expect(editor).toHaveAttribute("rows", "1");
    fireEvent.change(editor, { target: { value: "第一条" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    original.unmount();
    view();
    editor = screen.getByRole("textbox", { name: "群聊消息" });
    expect(screen.getByRole("button", { name: "发送房间消息" })).toBeDisabled();
    fireEvent.change(editor, { target: { value: "第二条" } });
    await act(async () => completePost(response({ entry: { id: 1 }, targets: [] })));
    expect(editor).toHaveValue("第二条");
    expect(localStorage.getItem(`crane_room_draft:${room.id}`)).toBe(JSON.stringify("第二条"));
    expect(screen.getByRole("button", { name: "发送房间消息" })).toBeEnabled();
  });

  it("applies each SSE delta once in Strict Mode and retires the completed turn", async () => {
    let emit: ((event: unknown) => void) | undefined;
    class FakeEventSource {
      onmessage: ((event: { data: string }) => void) | undefined;
      constructor() { emit = (event) => this.onmessage?.({ data: JSON.stringify(event) }); }
      close() {}
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/api/tickets")
      ? response({ ticket: "room-ticket" }) : response({ entries: [], running: false })));
    const delta = vi.spyOn(streamStore, "pushDelta");
    const clear = vi.spyOn(streamStore, "clear");
    render(<React.StrictMode><RoomStage {...base} room={room} bots={[bot]} onRefreshRoom={() => {}} /></React.StrictMode>);
    await waitFor(() => expect(emit).toBeTypeOf("function"));
    act(() => {
      emit!({ type: "speaking", role: bot.id });
      emit!({ type: "member", role: bot.id, event: { type: "delta", text: "刚收到这一个片段" } });
      streamStore.flushNow();
    });
    expect(delta).toHaveBeenCalledTimes(1);
    expect(screen.getByText("刚收到这一个片段")).toBeInTheDocument();
    const turnId = delta.mock.calls[0][0];
    act(() => emit!({ type: "entry", id: 1, from: bot.id, text: "最后一条", ts: 1 }));
    expect(await screen.findByText("最后一条")).toBeInTheDocument();
    expect(screen.queryByText("正在发言…")).toBeNull();
    expect(clear).toHaveBeenCalledWith(turnId);
  });

  it("keeps the latest directory and drops a file preview after its mount is revoked", async () => {
    let resolveOldListing!: (value: Response) => void;
    let resolvePreview!: (value: Response) => void;
    const oldListing = new Promise<Response>((resolve) => { resolveOldListing = resolve; });
    const preview = new Promise<Response>((resolve) => { resolvePreview = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/m1/files")) return oldListing;
      if (url.includes("/m2/files")) return response({ entries: [{ rel: "new.md", name: "new.md", kind: "file" }] });
      if (url.includes("/m2/read")) return preview;
      return response([]);
    }));
    const mounts = [
      { id: "m1", label: "第一目录", rootPath: "first", addedAt: 1 },
      { id: "m2", label: "第二目录", rootPath: "second", addedAt: 1 },
    ];
    const onQuoteToChat = vi.fn();
    const view = (vaultMountIds: string[]) => <BotWorkbench activeBot={null} activeRoom={{ ...room, vaultMountIds }}
      mounts={mounts} onMountsChanged={() => {}} onBotsChanged={() => {}} onQuoteToChat={onQuoteToChat} />;
    const rendered = render(view(["m1", "m2"]));
    fireEvent.click(screen.getByRole("tab", { name: "资料" }));
    fireEvent.click(screen.getByRole("button", { name: "第一目录" }));
    fireEvent.click(screen.getByRole("button", { name: "第二目录" }));
    const newFile = await screen.findByRole("button", { name: "new.md" });
    await act(async () => resolveOldListing(response({ entries: [{ rel: "old.md", name: "old.md", kind: "file" }] })));
    expect(newFile).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "old.md" })).toBeNull();
    fireEvent.click(newFile);
    rendered.rerender(view(["m1"]));
    await act(async () => resolvePreview(response({ rel: "new.md", mime: "text/markdown", text: "授权已经撤回" })));
    expect(screen.queryByRole("region", { name: "文件预览" })).toBeNull();
    expect(screen.queryByRole("button", { name: "引用到对话" })).toBeNull();
    expect(onQuoteToChat).not.toHaveBeenCalled();
  });

  it("shows an error when an authorized directory response omits the entry list", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/files") ? response({}) : response([])));
    render(<BotWorkbench activeBot={null} activeRoom={{ ...room, vaultMountIds: ["m1"] }}
      mounts={[{ id: "m1", label: "授权目录", rootPath: "first", addedAt: 1 }]}
      onMountsChanged={() => {}} onBotsChanged={() => {}} onQuoteToChat={() => {}} />);
    fireEvent.click(screen.getByRole("tab", { name: "资料" }));
    fireEvent.click(screen.getByRole("button", { name: "授权目录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("服务器没有返回文件列表");
  });
});
