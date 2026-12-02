import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentThreadView } from "../modes/agent/AgentThreadView.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { useAppStore } from "../store/app-store.ts";

const thread = { key: "coder/demo", roleId: "coder", sessionId: "demo", title: "修复过期登录状态", running: false, updated: 0 };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.history.replaceState(null, "", "/"); });

describe("R13 material-led workspace behavior (not visual approval)", () => {
  it("keeps toolbar and transcript in one scroll surface, without duplicating messages", () => {
    render(<AgentThreadView thread={thread} running={false} events={[
      { id: 1, type: "user", text: "检查过期状态" }, { id: 2, type: "assistant", text: "先确认服务端状态，再决定是否刷新。" },
    ]} />);
    const toolbar = screen.getByRole("banner", { name: "线程工具栏" });
    const scroll = toolbar.closest(".crane-stream-log");
    expect(scroll).not.toBeNull();
    expect(scroll).toContainElement(screen.getByText("检查过期状态"));
    expect(screen.getAllByText("先确认服务端状态，再决定是否刷新。")).toHaveLength(1);
    expect(within(toolbar).getByRole("group", { name: "检查点工具" })).toBeInTheDocument();
    expect(within(toolbar).getByRole("group", { name: "工作区工具" })).toBeInTheDocument();
  });

  it("checkpoint action still submits once and shows confirmation in the scroll surface", async () => {
    const fetcher = vi.fn(async () => ({ ok: true, text: async () => "{}" }));
    vi.stubGlobal("fetch", fetcher);
    const refresh = vi.fn();
    render(<AgentThreadView thread={thread} events={[]} running={false} onCheckpointCaptured={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: "保存检查点" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(screen.getByText("已保存检查点")).toBeInTheDocument();
  });

  it("demo marker is explicit and absent for normal sessions", () => {
    useAppStore.setState({ mode: "code", openOverlayCount: 0 });
    const view = render(<TopBar />);
    expect(screen.queryByText("演示预览")).not.toBeInTheDocument();
    window.history.replaceState(null, "", "/?demo=1");
    view.rerender(<TopBar />);
    expect(screen.getByText("演示预览")).toBeInTheDocument();
    // Label turns on no routing and adds no image. RB2: the pools moved to the column's settings row,
    // so the bar keeps its palette and pane controls whatever object is selected.
    const topbar = screen.getByRole("banner");
    expect(topbar.querySelectorAll("img")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "搜索与命令" })).toBeInTheDocument();
    useAppStore.setState({ mode: "bot" });
    view.rerender(<TopBar />);
    expect(screen.getByRole("button", { name: "搜索与命令" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /算力舱/ })).toBeNull();
    expect(topbar.querySelectorAll("img")).toHaveLength(0);
  });

  it("Bot toolbar and composer stay outside the transcript scroll region", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ events: [], cards: [] }) })));
    render(<BotStage bot={{ id: "r13-demo", name: "演示 Bot", kind: "persona", roleId: "coder", transport: "native", partition: "persist:r13-demo" }}
      pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} />);
    const toolbar = screen.getByRole("toolbar", { name: "Bot 顶栏" });
    expect(toolbar.closest(".crane-stream-log")).toBeNull();
    expect(screen.getAllByRole("toolbar", { name: "Bot 顶栏" })).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Bot 消息" }).closest(".crane-stream-log")).toBeNull();
    expect(document.getElementById("crane-bot-workbench-trigger")).toBeNull();
    await waitFor(() => expect(within(toolbar).getByRole("button", { name: "更多 Bot 操作" })).toBeInTheDocument());
  });

  it("shows the persisted demo-environment badge without a query parameter", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ demo: true }) })));
    render(<TopBar />);
    await waitFor(() => expect(screen.getByText("演示预览")).toBeInTheDocument());
    expect(window.location.search).toBe("");
    expect(screen.getByText("演示预览").getAttribute("title")).toContain("CSS px");
  });

  it("running checkpoints stay disabled after the toolbar regrouping", () => {
    render(<AgentThreadView thread={thread} events={[]} running />);
    expect(screen.getByRole("button", { name: "保存检查点" })).toBeDisabled();
  });
});
