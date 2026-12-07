// Bot 功能回归（Linux 轮 botflows）
// - 群聊成员缺模型 / Key / 登录、或已归档：错误行带「去配置 / 恢复 Bot」，点了打开那个 Bot 的运行配置或直接恢复。
// - 检查器里 Bot 名称可就地重命名：空白名当场拦下、重名显示服务端原因且输入框保持打开、合法名去首尾空白后保存，Esc 不保存。
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import { BotNameHeading } from "../modes/bot/BotNameHeading.tsx";
import { fixMemberIssue } from "../modes/bot/room-members.tsx";
import { useAppStore } from "../store/app-store.ts";
import type { BotItem, RoomItem } from "../lib/types/bot.ts";

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const bots: BotItem[] = [
  { id: "a", kind: "api", name: "写作助手", transport: "native", partition: "a" },
  { id: "b", kind: "api", name: "缺 Key", transport: "native", partition: "b" },
];
const room: RoomItem = { id: "bf-room", title: "缺配置群聊", members: ["a", "b", "c"], created: 1 };

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("room member that could not answer", () => {
  const entries = [
    { id: 1, ts: 1, from: "user", text: "@所有人 说一句" },
    { id: 2, ts: 2, from: "a", text: "「写作助手」还没有配置模型或连接端点，这次没有回复。", status: "error", issue: { botId: "a", missing: "model" } },
    { id: 3, ts: 3, from: "c", text: "「旧 Bot」已归档，恢复后可以继续参与群聊。", status: "error", issue: { botId: "c", missing: "archived" } },
    { id: 4, ts: 4, from: "b", text: "upstream 500", status: "error" },
  ];

  it("shows which Bot, what is missing, and one action that fixes it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ entries, running: false })));
    const onFixMember = vi.fn();
    render(<RoomStage room={room} bots={bots} pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} onRefreshRoom={() => {}}
      onFixMember={onFixMember} />);
    expect(await screen.findByText("「写作助手」还没有配置模型或连接端点，这次没有回复。")).toBeInTheDocument();
    expect(screen.getByText("upstream 500")).toBeInTheDocument(); // a plain error stays a plain line, no fake action
    expect(screen.getAllByRole("button", { name: "去配置" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "去配置" }));
    expect(onFixMember).toHaveBeenLastCalledWith({ botId: "a", missing: "model" });
    fireEvent.click(screen.getByRole("button", { name: "恢复 Bot" }));
    expect(onFixMember).toHaveBeenLastCalledWith({ botId: "c", missing: "archived" });
  });

  it("drops the restore button once that Bot is no longer archived", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ entries, running: false })));
    render(<RoomStage room={room} bots={[...bots, { id: "c", kind: "api", name: "旧 Bot", transport: "native", partition: "c" }]}
      pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} onRefreshRoom={() => {}} onFixMember={() => {}} />);
    expect(await screen.findByText("「旧 Bot」已归档，恢复后可以继续参与群聊。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复 Bot" })).toBeNull();
    expect(screen.getByRole("button", { name: "去配置" })).toBeInTheDocument();
  });

  it("去配置 opens that Bot and asks for its run configuration; 恢复 Bot un-archives it in place", async () => {
    const openConversation = vi.spyOn(useAppStore.getState(), "openConversation");
    const openConfiguration = vi.fn();
    const onRestored = vi.fn();
    await fixMemberIssue({ botId: "a", missing: "api-key" }, openConfiguration, onRestored);
    expect(openConversation).toHaveBeenCalledWith({ kind: "bot", botId: "a" });
    expect(openConfiguration).toHaveBeenCalledWith("a");
    const fetchMock = vi.fn(async () => response({ id: "c" }));
    vi.stubGlobal("fetch", fetchMock);
    await fixMemberIssue({ botId: "c", missing: "archived" }, openConfiguration, onRestored);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/bots/c");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ archived: false });
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(openConfiguration).toHaveBeenCalledTimes(1);
  });
});

describe("inspector rename", () => {
  const bot = { id: "a", name: "写作助手" };

  it("keeps the heading named by the Bot and edits it in place", () => {
    render(<BotNameHeading bot={bot} />);
    expect(screen.getByRole("heading", { name: "写作助手" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "写作助手" }));
    expect(screen.getByRole("textbox", { name: "Bot 名称" })).toHaveValue("写作助手");
  });

  it("refuses a blank name without a request, shows a duplicate's reason, saves a trimmed valid name", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { name } = JSON.parse(String(init?.body ?? "{}"));
      return name === "缺 Key"
        ? response({ error: "已有名为「缺 Key」的 Bot，请换一个名称" }, 409)
        : response({ id: "a", name });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRenamed = vi.fn();
    render(<BotNameHeading bot={bot} onRenamed={onRenamed} />);
    fireEvent.click(screen.getByRole("button", { name: "写作助手" }));
    const input = screen.getByRole("textbox", { name: "Bot 名称" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("请输入新的 Bot 名称")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "缺 Key" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("已有名为「缺 Key」的 Bot，请换一个名称")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Bot 名称" })).toHaveAttribute("aria-invalid", "true");
    expect(onRenamed).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("textbox", { name: "Bot 名称" }), { target: { value: "  研究助理 " } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Bot 名称" }), { key: "Enter" });
    await waitFor(() => expect(onRenamed).toHaveBeenCalledTimes(1));
    const last = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
    expect(last[0]).toBe("/api/bots/a");
    expect(JSON.parse(String(last[1].body))).toEqual({ name: "研究助理" });
    expect(screen.queryByRole("textbox", { name: "Bot 名称" })).toBeNull();
  });

  it("Escape cancels without saving, even when the closing field blurs", () => {
    const fetchMock = vi.fn(async () => response({}));
    vi.stubGlobal("fetch", fetchMock);
    render(<BotNameHeading bot={bot} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "写作助手" }), { key: "F2" });
    const input = screen.getByRole("textbox", { name: "Bot 名称" });
    fireEvent.change(input, { target: { value: "不要保存" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "写作助手" })).toBeInTheDocument();
  });
});
