import { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TopBar } from "../components/TopBar.tsx";
import { buildSidebar } from "../features/sidebar/model.ts";
import { BotModeWorkspace } from "../modes/bot/BotModeWorkspace.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { useAppStore, type PendingApprovalItem } from "../store/app-store.ts";

const botId = "bot-east";
const bot = { id: botId, name: "便签助手", kind: "api" as const, partition: "local", transport: "native" as const,
  derivedSessions: ["sub-a", "sub-b"].map(id => ({ id, botId, title: "同名校样", scope: "session:" + id, createdAt: 1, updatedAt: 1 })) };
const stage = (sessionIdOverride?: string) => <BotStage bot={bot} sessionIdOverride={sessionIdOverride}
  pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} />;
const request = (requestId: string, sessionId: string, owner = botId): PendingApprovalItem => ({
  requestId, roleId: "bot-" + owner, botId: owner, sessionId, risk: "write", reason: "合成校样",
  call: { id: "call", name: "write_file", args: { path: requestId + ".txt" } },
});
const a = request("first", "sub-a"), b = request("second", "sub-b");
const main = request("main", "bot-bot-east"), other = request("other", "sub-b", "west");
const deck = () => screen.queryByRole("region", { name: "工具执行就地审批" });
const queue = (...items: PendingApprovalItem[]) => act(() => useAppStore.getState().setApprovals(items));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    Response.json(url.includes("/messages") ? { messages: [], running: false } : { models: [] })));
});
afterEach(() => {
  cleanup();
  useAppStore.setState({ approvals: [], pendingNavigation: null, approvalReturnEl: null });
  vi.unstubAllGlobals();
});

it("presents only the selected conversation's actual arguments, even for identical titles and call IDs", async () => {
  queue(a, other, b, main);
  const view = render(stage("sub-b"));
  await screen.findByRole("textbox", { name: "Bot 消息" });
  function expectCard(item: PendingApprovalItem) {
    const card = deck()!;
    fireEvent.click(within(card).getByRole("button", { name: "查看参数" }));
    expect(JSON.parse(card.querySelector("pre")!.textContent!)).toEqual(item.call.args);
    expect(card).not.toHaveTextContent("队列");
  }
  expectCard(b);
  queue(other, a, main);
  expect(deck()).toBeNull();
  expect(document.querySelector('[aria-label="工具执行就地审批"]')).toBeNull();
  view.rerender(stage("sub-a"));
  expectCard(a);
  view.rerender(stage());
  expectCard(main);
  queue(a, b, other);
  expect(deck()).toBeNull();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/api/approvals/"))).toBe(false);
});

it("projects pending attention without converting or inventing running sessions", () => {
  const input = { bots: [bot], projects: [], rooms: [], threads: [], running: [botId, botId + "::sub-a"], now: 1 };
  const pending = buildSidebar({ ...input, approvals: [a, b, main] });
  expect(pending.bots[0]).toMatchObject({ attention: "needsYou", running: true });
  expect(pending.recents.map(row => row.attention)).toEqual(["needsYou", "needsYou"]);
  const partial = buildSidebar({ ...input, approvals: [other, request("missing", "")] });
  expect(partial.bots[0].attention).toBe("running");
  expect(partial.recents.map(row => row.attention)).toEqual(["running", "idle"]);
});

it("keeps the badge global and opens its first exact thread, including the canonical main log", () => {
  queue(b, a, other);
  render(<TopBar />);
  fireEvent.click(screen.getByRole("button", { name: "3 项待审批" }));
  expect(useAppStore.getState().pendingNavigation?.target).toStrictEqual({ kind: "bot", botId, sessionId: "sub-b" });
  queue(main, b);
  fireEvent.click(screen.getByRole("button", { name: "2 项待审批" }));
  expect(useAppStore.getState().pendingNavigation?.target).toStrictEqual({ kind: "bot", botId });
  expect(useAppStore.getState().approvals).toEqual([main, b]);
});

it("scopes refreshed Hermes cards to their actual session on every render of the chat and inspector", async () => {
  const previous = useAppStore.getState();
  const hermesBot = { ...bot, kind: "platform", presetId: "hermes" };
  const sessions = [{ id: "root" }, { id: "sub-a" }, { id: "sub-b" }];
  const snapshot = {
    configuration: { baseUrl: "https://example.invalid", sessionId: "root" }, sessions,
    approvals: [
      { id: "a", sessionId: "sub-a", command: "sample-sub-a", description: "校样" },
      { id: "main", sessionId: "root", command: "sample-root", description: "校样" },
      { id: "unknown", command: "sample-unknown", description: "校样" },
      { id: "b", sessionId: "sub-b", command: "sample-sub-b", description: "校样" },
    ],
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") throw new Error("render must be read-only");
    if (url === "/api/bots") return Response.json({ bots: [hermesBot] });
    if (url === "/api/rooms") return Response.json([]);
    if (url.endsWith("/hermes")) return Response.json(snapshot);
    return Response.json({ messages: [], models: [], accounts: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  useAppStore.setState({ mode: "bot", workbenchOpen: true, workbenches: { ...previous.workbenches, bot: true } });
  localStorage.setItem("crane_bot_conversation", JSON.stringify({ kind: "bot", id: botId, sessionId: "sub-b" }));
  const mismatches: string[] = [];
  const checkFrame = () => {
    const label = document.querySelector(".crane-bc-session")?.textContent;
    for (const el of document.querySelectorAll("main pre, aside pre, aside code")) {
      const value = el.textContent ?? "";
      if (value.startsWith("sample-") && value !== "sample-" + label) mismatches.push(value);
    }
  };
  const view = render(<Profiler id="workspace" onRender={checkFrame}><BotModeWorkspace /></Profiler>);
  try {
    await screen.findByRole("button", { name: "切换会话 · sub-b" });
    const select = (sessionId?: string) => act(() => useAppStore.getState().openConversation({ kind: "bot", botId, sessionId }));
    const expectCard = (id: string) => {
      expect(within(screen.getByRole("main")).getByText("sample-" + id)).toBeInTheDocument();
      expect(within(screen.getByRole("complementary", { name: "Bot 详情" })).getAllByText("sample-" + id).length).toBeGreaterThan(0);
    };
    expectCard("sub-b");
    select("sub-a");
    expectCard("sub-a");
    select();
    expectCard("root");
    expect(screen.queryAllByText("sample-unknown")).toHaveLength(0);
    expect(mismatches).toEqual([]);
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  } finally {
    view.unmount();
    localStorage.clear();
    useAppStore.setState(previous);
  }
});
