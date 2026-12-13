import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { BotWorkbench } from "../modes/bot/BotWorkbench.tsx";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { streamStore } from "../stream/stream-store.ts";
import { useAppStore, type PendingApprovalItem } from "../store/app-store.ts";
import type { BotItem } from "../lib/types/bot.ts";

const bot: BotItem = { id: "felt", kind: "api", name: "小鹤", partition: "local", transport: "native", avatarShape: "crane", avatarColor: "white" };
const base = { bot, pendingQuotes: [], onRemoveQuote: vi.fn(), onClearQuotes: vi.fn() };
const json = (body: unknown) => new Response(JSON.stringify(body));
const stage = (sessionIdOverride?: string) => <React.StrictMode><BotStage {...base} sessionIdOverride={sessionIdOverride} /></React.StrictMode>;

function fixture() {
  const chats: { requestId: string; stream: ReadableStreamDefaultController<Uint8Array> }[] = [];
  const actions: { url: string; body: unknown; reply: (response: Response) => void }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || "{}"));
    if (url.endsWith("/chat")) return new Response(new ReadableStream<Uint8Array>({
      start(stream) { chats.push({ requestId: body.requestId, stream }); },
    }));
    if (url.endsWith("/hermes/action") || url.includes("/api/approvals/") || url.endsWith("/cancel")) {
      return new Promise<Response>((reply) => actions.push({ url, body, reply }));
    }
    if (url.includes("/messages")) return json({ messages: [], running: false });
    return json({ models: [] });
  }));

  async function send() {
    const n = chats.length;
    const input = await screen.findByRole("textbox", { name: "Bot 消息" });
    fireEvent.change(input, { target: { value: "请整理笔记" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(chats).toHaveLength(n + 1));
    const { stream, requestId } = chats[n];
    const emit = (...frames: object[]) => act(async () => {
      stream.enqueue(new TextEncoder().encode(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("")));
    });
    const close = () => act(async () => { stream.close(); });
    return { requestId, emit, close, accept: () => emit({ type: "accepted", requestId }) };
  }
  return { send, actions, chats };
}

const face = () => document.querySelector(".crane-bot-turn-face");
const phase = (value: string) => expect(face()).toHaveAttribute("data-phase", value);

afterEach(() => {
  cleanup();
  useAppStore.getState().setApprovals([]);
  streamStore.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("BotStage receives its own /chat stream; the rig is never an action source", () => {
  it("only the foreground felt face can move; drafting parks it and no state fabricates online presence", async () => {
    const { actions, chats } = fixture();
    const { container } = render(<>
      <BotRosterSidebar bots={[bot]} presets={[]} rooms={[]} selection={null} onSelect={vi.fn()} onRefresh={vi.fn()} />
      {stage()}
      <BotWorkbench activeBot={bot} activeRoom={null} onMountsChanged={vi.fn()} onBotsChanged={vi.fn()} onQuoteToChat={vi.fn()} />
    </>);
    const hero = await screen.findByRole("button", { name: "与 小鹤 形象互动" });
    expect(container.querySelectorAll(".crane-avatar[data-status=online]")).toHaveLength(0);
    for (const region of [".crane-bc-top", ".crane-bi-hero", ".crane-bl-row-main"]) {
      expect(container.querySelector(region + " .crane-avatar")).toHaveAttribute("data-static", "true");
    }
    fireEvent.click(hero);
    expect(hero.querySelector(".crane-avatar")).toHaveAttribute("data-rev", "1");
    fireEvent.change(screen.getByRole("textbox", { name: "Bot 消息" }), { target: { value: "草稿" } });
    expect(hero).toHaveAttribute("aria-disabled", "true");
    expect(hero.querySelector(".crane-avatar")).toHaveAttribute("data-static", "true");
    fireEvent.click(hero);
    expect(hero.querySelector(".crane-avatar")).toHaveAttribute("data-rev", "1");
    expect(actions).toHaveLength(0);
    expect(chats).toHaveLength(0);
  });

  it("waits for the store commit, preserves reasoning, and revokes a queued cue if approval preempts it", async () => {
    const { send, actions } = fixture();
    render(stage("one"));
    const c = await send();
    phase("sending");
    await c.accept();
    await c.emit({ type: "thought", text: "整理中" }, { type: "delta", text: " " },
      { type: "delta", sessionId: "two", text: "别的会话" }, { type: "done", requestId: "other" });
    act(() => streamStore.flushNow());
    phase("waiting");
    expect(screen.getByText("整理中")).toBeInTheDocument();
    expect(screen.queryByText("别的会话")).toBeNull();
    expect(screen.queryByText(/正在生成/)).toBeNull();
    await c.emit({ type: "delta", text: "正文一" }, { type: "approval", approval: { id: "A", description: "示例" } });
    act(() => streamStore.flushNow());
    phase("decision");
    expect(document.querySelector(".crane-bot-turn-bubble")).toHaveTextContent("正文一");
    expect(actions).toHaveLength(0);
    const approve = screen.getByRole("button", { name: "允许一次" });
    fireEvent.click(approve); fireEvent.click(approve);
    expect(actions).toHaveLength(1);
    expect(actions[0].body).toEqual({ action: "approve", id: "A", allow: true, sessionId: "one" });
    phase("decision");
    await act(async () => actions[0].reply(new Response('{"error":"请重试"}', { status: 409 })));
    phase("decision");
    expect(screen.getByText("请重试")).toBeInTheDocument();
    fireEvent.click(approve);
    await act(async () => actions[1].reply(json({ ok: true })));
    phase("resuming");
    await c.emit({ type: "delta", text: "正文二" });
    act(() => streamStore.flushNow());
    phase("replying");
    expect(document.querySelector(".crane-bot-turn-bubble")).toHaveTextContent("正文二");
    await c.close();
  });

  it("binds native decisions to a streamed call, not just the Bot or global approval count", async () => {
    const { actions, send } = fixture();
    render(stage());
    const c = await send();
    await c.emit({ type: "tool_call", call: { id: "C", name: "demo" } });
    phase("tool");
    const approval: PendingApprovalItem = { requestId: "local", botId: bot.id, roleId: "bot-felt", sessionId: "bot-felt",
      call: { id: "C", name: "demo", args: {} }, risk: "read", reason: "测试" };
    act(() => useAppStore.getState().setApprovals([{ ...approval, sessionId: "child" }]));
    phase("tool");
    act(() => useAppStore.getState().setApprovals([approval]));
    phase("decision");
    expect(actions).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    phase("decision");
    expect(actions[0].url).toBe("/api/approvals/local");
    await act(async () => actions[0].reply(json({ ok: true })));
    phase("denied");
    await c.emit({ type: "tool_result", callId: "C", ok: false }, { type: "accepted", requestId: c.requestId },
      { type: "delta", text: "已保留原样" });
    act(() => streamStore.flushNow());
    phase("denied");
    expect(document.querySelector(".crane-bot-turn-bubble")).toHaveTextContent("已保留原样");
    await c.emit({ type: "done", requestId: c.requestId, status: "done", text: "已保留原样" });
    phase("denied");
    await c.close();
  });

  it("never applies a previous approval response to a replacement turn with the same approval ID", async () => {
    const { send, actions } = fixture();
    render(stage());
    const ask = { type: "approval", approval: { id: "A", description: "示例" } };
    const old = await send();
    await old.accept();
    await old.emit(ask);
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(actions).toHaveLength(1);
    await old.close();
    const current = await send();
    await current.accept();
    await current.emit(ask);
    await act(async () => actions[0].reply(json({ ok: true })));
    phase("decision");
    expect(screen.getByRole("button", { name: "允许一次" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await act(async () => actions[1].reply(json({ ok: true })));
    phase("denied");
    await current.close();
  });

  it("a previous child and hidden-tab backlog cannot animate the foreground reply", async () => {
    const { send } = fixture();
    const v = render(stage("child-A"));
    const old = await send();
    await old.accept();
    v.rerender(stage("child-B"));
    const current = await send();
    await old.emit({ type: "delta", text: "甲" }, { type: "approval", approval: { id: "A" } });
    await old.close();
    phase("sending");
    expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await current.accept();
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await current.emit({ type: "delta", text: "乙" });
    act(() => streamStore.flushNow());
    phase("replying");
    expect(face()).toHaveAttribute("data-static", "true");
    expect(document.querySelector(".crane-bot-turn-bubble")).toHaveTextContent("乙");
    expect(screen.queryByText("甲")).toBeNull();
    await current.close();
  });
});
