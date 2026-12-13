import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NavSlotsContext } from "../lib/nav-slots.ts";
import { BotModeWorkspace } from "../modes/bot/BotModeWorkspace.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { ActivityBar } from "../features/sidebar/ActivityBar.tsx";
import { DEFAULT_FILTER } from "../features/sidebar/filter.ts";
import { useAppStore } from "../store/app-store.ts";
import { streamStore } from "../stream/stream-store.ts";
import { UnifiedSidebar } from "../features/sidebar/UnifiedSidebar.tsx";
import { useSidebarFolding } from "../features/sidebar/ui-state.ts";
import { setAppReduceMotion } from "../avatar/motionPrefs.ts";

afterEach(() => {
  cleanup();
  setAppReduceMotion(false);
  localStorage.clear();
  streamStore.clear();
  useAppStore.setState({ pendingNavigation: null, approvals: [], workbenchOpen: false });
  vi.unstubAllGlobals();
});

it.each(["done", "cancelled", "error"])("keeps the old run in the shell until its own %s, even with a new foreground Bot", async (terminal) => {
  const bots = ["east", "west"].map(id => ({ id, name: id, transport: "native", kind: "api", partition: id, avatarShape: "crane" }));
  const streams = new Map<string, { write: (event: object) => void; close: () => void }>();
  const json = (body: object) => new Response(JSON.stringify(body));
  const chats: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots") return json({ bots, presets: [] });
    if (url === "/api/rooms") return json([]);
    const id = url.split("/")[3];
    if (url.endsWith("/chat")) {
      chats.push(id);
      const { requestId } = JSON.parse(String(init?.body));
      return new Response(new ReadableStream({
        start(controller) {
          const write = (ev: object) => controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ requestId, ...ev }) + "\n\n"));
          streams.set(id, { write, close() { streams.delete(id); controller.close(); } });
          write({ type: "accepted" });
        },
      }));
    }
    if (url.includes("/messages")) return json({ messages: [], running: streams.has(id) });
    return json({ models: [] });
  }));
  const slots = { code: null, bot: document.createElement("div"), search: "" };
  render(<NavSlotsContext.Provider value={slots}>
    <BotModeWorkspace /><ActivityBar search="" filter={DEFAULT_FILTER} onChange={() => {}} />
  </NavSlotsContext.Provider>);
  const send = async (id: string) => {
    await screen.findByRole("button", { name: "与 " + id + " 形象互动" });
    const input = screen.getByRole("textbox", { name: "Bot 消息" });
    fireEvent.change(input, { target: { value: "本地合成 " + id } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("button", { name: "停止 Bot" });
  };
  const finish = async (id: string, status: string) => act(async () => {
    const turn = streams.get(id)!;
    turn.write(status === "error" ? { type: "error", text: "合成故障" } : { type: "done", status, text: "本地回复" });
    turn.close();
  });
  const running = () => useSidebarSources.getState().bot?.running;
  await send("east");
  expect(running()).toEqual(["east"]);
  act(() => useAppStore.getState().openConversation({ kind: "bot", botId: "west" }));
  await screen.findByRole("heading", { name: "west" });
  expect(running()).toEqual(["east"]);
  expect(screen.getByRole("button", { name: /运行中\s*1/ })).toBeEnabled();
  await send("west");
  expect(screen.getByRole("button", { name: /运行中\s*2/ })).toBeEnabled();
  await finish("east", terminal);
  await waitFor(() => expect(running()).toEqual(["west"]));
  expect(screen.getByRole("button", { name: /运行中\s*1/ })).toBeEnabled();
  await finish("west", "done");
  await waitFor(() => expect(running()).toEqual([]));
  expect(chats).toEqual(["east", "west"]);
});

function Sidebar() {
  const noop = () => {};
  return <UnifiedSidebar search="" folding={useSidebarFolding()}
    slots={{ code: noop, bot: noop, codeActions: noop, botActions: noop }} />;
}

it("returns to the exact accepted request without swaying the sidebar, resending or hiding the stop control", async () => {
  const bots = ["north", "south"].map(id => ({ id, name: id, transport: "native", kind: "api", partition: id, avatarShape: "crane" }));
  const response = (body: object) => new Response(JSON.stringify(body));
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let id = "";
  let running = false;
  const posts: string[] = [];
  const event = (data: object) => stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ requestId: id, ...data }) + "\n\n"));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots") return response({ bots, presets: [] });
    if (url === "/api/rooms") return response([]);
    if (url.endsWith("/chat")) {
      posts.push(url);
      id = JSON.parse(String(init?.body)).requestId;
      running = true;
      return new Response(new ReadableStream({ start(controller) {
        stream = controller;
        event({ type: "accepted" });
      } }));
    }
    if (url.endsWith("/reconcile")) return response({ running, record: { status: "accepted" } });
    return response({ models: [], messages: [], running: running && url.includes("/north/") });
  }));
  setAppReduceMotion(true);
  const slots = { code: null, bot: document.createElement("div"), search: "" };
  render(<NavSlotsContext.Provider value={slots}>
    <BotModeWorkspace /><Sidebar /><ActivityBar search="" filter={DEFAULT_FILTER} onChange={() => {}} />
  </NavSlotsContext.Provider>);
  await screen.findByRole("button", { name: "与 north 形象互动" });
  const input = screen.getByRole("textbox", { name: "Bot 消息" });
  fireEvent.change(input, { target: { value: "本地核验" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByRole("button", { name: "停止 Bot" });
  await waitFor(() => expect(document.querySelector(".crane-bot-turn-face")).toHaveAttribute("data-phase", "waiting"));
  fireEvent.click(screen.getByTitle("south"));
  await screen.findByRole("heading", { name: "south" });
  const row = screen.getByRole("button", { name: /north.*进行中/ });
  expect(row.querySelector(".crane-avatar")).toHaveAttribute("data-motion", "none");
  expect(screen.getByRole("button", { name: /运行中\s*1/ })).toBeEnabled();
  await act(async () => event({ type: "done", sessionId: "another", text: "不属于本轮" }));
  expect(screen.getByTitle("north · 进行中")).toBe(row);
  fireEvent.click(row);
  expect(await screen.findByText("已接收，处理中")).toHaveAttribute("role", "status");
  expect(screen.getByRole("button", { name: "停止 Bot" })).toBeEnabled();
  expect(screen.queryByText("送达状态待确认")).toBeNull();
  expect(screen.queryByText("不属于本轮")).toBeNull();
  running = false;
  await act(async () => { event({ type: "done", status: "done", text: "完成" }); stream.close(); });
  await waitFor(() => expect(useSidebarSources.getState().bot?.running).toEqual([]));
  expect(posts).toEqual(["/api/bots/north/chat"]);
});
