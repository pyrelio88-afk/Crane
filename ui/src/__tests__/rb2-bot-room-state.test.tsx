// RB2 / BU-09、BU-10（/workspace/crane/audit/ui/BUG-AUDIT-UI.md 第二部分）
// - BU-09：停止后的回合以「已停止」终态显示（保留已流出的部分），不再卡在「送达状态待确认」；换设备读到的转写同样带「已停止」。
// - BU-10：群聊调度方式三处同一取值：缺 mode 的旧群聊顶栏、工作台都读作「自动接力」。
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import { roomMode } from "../modes/bot/room-mode.ts";
import type { BotItem, RoomItem } from "../lib/types/bot.ts";

const bot: BotItem = { id: "rb2-bot", kind: "api", name: "停止测试员", transport: "native", partition: "rb2" };
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const base = { pendingQuotes: [], onRemoveQuote: vi.fn(), onClearQuotes: vi.fn() };

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("RB2 Bot turn state and room mode", () => {
  it("BU-09: a stopped turn ends as 已停止 with its partial reply, never as 送达状态待确认", async () => {
    let sent = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/chat")) {
        sent = true;
        const body = JSON.parse(String(init?.body ?? "{}"));
        return new Response([
          `data: {"type":"accepted","requestId":"${body.requestId}"}`,
          'data: {"type":"delta","text":"一二三"}',
          `data: {"type":"done","text":"一二三","status":"cancelled","requestId":"${body.requestId}"}`,
          "",
        ].join("\n\n"));
      }
      if (url.includes("/messages")) {
        return response({ messages: sent
          ? [{ id: "u1", type: "user", text: "数到三百", ts: 1, status: "cancelled" }, { id: "u1:reply", type: "assistant", text: "一二三", ts: 2, status: "cancelled" }]
          : [] });
      }
      return response({});
    }));
    render(<BotStage {...base} bot={bot} />);
    const composer = await screen.findByRole("textbox", { name: "Bot 消息" });
    fireEvent.change(composer, { target: { value: "数到三百" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    // the live reply is replaced by the reloaded transcript row; both carry the stopped state
    await waitFor(() => expect(screen.getByText("已停止")).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText("数到三百")).toHaveLength(1));
    expect(screen.getByText("已停止")).toBeInTheDocument();
    expect(screen.getByText("一二三")).toBeInTheDocument();
    expect(screen.queryByText("送达状态待确认")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新核对" })).toBeNull();
  });

  it("BU-09: a cancelled turn read from the server transcript (another device) is marked 已停止", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/messages")
      ? response({ messages: [
        { id: "a", type: "user", text: "换设备看", ts: 1, status: "cancelled" },
        { id: "a:reply", type: "assistant", text: "", ts: 2, status: "cancelled" },
      ] })
      : response({})));
    render(<BotStage {...base} bot={bot} />);
    expect(await screen.findByText("换设备看")).toBeInTheDocument();
    expect(await screen.findByText(/已停止/)).toBeInTheDocument();
    expect(screen.getByText(/未产生回复/)).toBeInTheDocument();
  });

  it("BU-10: roomMode reads a room without mode as auto relay", () => {
    expect(roomMode({})).toBe("auto");
    expect(roomMode({ mode: undefined })).toBe("auto");
    expect(roomMode({ mode: "manual" })).toBe("manual");
    expect(roomMode({ mode: "auto" })).toBe("auto");
  });

  it("BU-10: an older room without mode shows 自动接力 in the room top bar, matching the workbench", async () => {
    const room: RoomItem = { id: "rb2-room", title: "旧群聊", members: ["a", "b"], created: 1 };
    vi.stubGlobal("fetch", vi.fn(async () => response({ entries: [], running: false })));
    render(<RoomStage room={room} bots={[
      { id: "a", kind: "api", name: "甲", transport: "native", partition: "a" },
      { id: "b", kind: "api", name: "乙", transport: "native", partition: "b" },
    ]} pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} onRefreshRoom={() => {}} />);
    const bar = await screen.findByRole("toolbar", { name: "群聊顶栏" });
    await waitFor(() => expect(bar).toHaveTextContent("自动接力"));
    expect(bar).not.toHaveTextContent("手动 @");
  });
});
