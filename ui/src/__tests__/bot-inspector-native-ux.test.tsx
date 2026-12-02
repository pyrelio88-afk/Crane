import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BotWorkbench, GlideTabs } from "../modes/bot/BotWorkbench.tsx";
import { resetDemoEnvironmentCache } from "../modes/bot/inspector-model.ts";
import type { BotItem } from "../lib/types/bot.ts";
import type { BotAccountItem } from "../lib/bot-pool.ts";

const bot: BotItem = {
  id: "test-web-inspector",
  name: "调研",
  kind: "platform",
  presetId: "grok",
  transport: "webview",
  url: "https://grok.com/workbench?private=test",
  partition: "persist:crane-bot-test-web-inspector",
};

const handlers = { onMountsChanged: () => {}, onBotsChanged: () => {}, onQuoteToChat: () => {} };

function mockAPI(accounts: BotAccountItem[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url === "/api/bot-accounts"
    ? { accounts, platforms: [], summary: { totalAccounts: accounts.length, signedIn: 0, withProxy: 0, platforms: [] } }
    : { demo: false }))));
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetDemoEnvironmentCache(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows the website hostname and a clear isolated versus system-browser action", () => {
  mockAPI();
  render(<BotWorkbench {...handlers} activeBot={bot} activeRoom={null} />);
  const tabs = screen.getByRole("tablist");
  const web = within(tabs).getByRole("tab", { name: "网页" });
  fireEvent.click(screen.getByRole("button", { name: "查看网页连接" }));
  expect(web).toHaveFocus();
  expect(web).toHaveAttribute("aria-selected", "true");
  const panel = screen.getByRole("tabpanel", { name: "网页" });
  expect(within(panel).getByText("grok.com")).toBeInTheDocument();
  expect(panel).not.toHaveTextContent("private=test");
  expect(panel).not.toHaveTextContent(bot.partition);
  expect(within(panel).queryByRole("button", { name: "打开原生页面" })).toBeNull();
  expect(within(panel).getByRole("link", { name: "在系统浏览器打开" })).toHaveAttribute("href", bot.url);
});

it("keeps a proxy-protected link in the isolated native view and reveals it past the narrow drawer", () => {
  mockAPI();
  const onClose = vi.fn();
  const onOpenWebview = vi.fn();
  const protectedBot = { ...bot, webProxyProtected: true };
  render(<BotWorkbench {...handlers} activeBot={protectedBot} activeRoom={null} sheet={{ role: "dialog", "aria-modal": true, tabIndex: -1 }} onClose={onClose} onOpenWebview={onOpenWebview} />);
  fireEvent.click(screen.getByRole("tab", { name: "网页" }));
  const drawer = screen.getByRole("dialog", { name: "Bot 详情" });
  expect(within(drawer).queryByRole("link", { name: "在系统浏览器打开" })).toBeNull();
  fireEvent.click(within(drawer).getByRole("button", { name: "打开原生页面" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onOpenWebview.mock.invocationCallOrder[0]);
});

it("keeps an absent quota balance unknown", async () => {
  mockAPI([{
    id: "account", platformId: "grok", displayName: "测试账号", partition: "persist:test-account", status: "unknown",
    source: "botark", botIds: [bot.id], hasProxy: false, proxyFailClosed: true, quota: { label: "周期额度", limit: 100 },
  }]);
  render(<BotWorkbench {...handlers} activeBot={bot} activeRoom={null} />);
  const quota = await screen.findByRole("region", { name: "套餐与额度" });
  expect(within(quota).getByText(/剩余额度未知/)).toBeInTheDocument();
  expect(within(quota).queryByRole("progressbar")).toBeNull();
});

it("keeps navigation outside section scrolling and opens a changed tab at its beginning", () => {
  mockAPI();
  render(<BotWorkbench {...handlers} activeBot={bot} activeRoom={null} />);
  const tabs = screen.getByRole("tablist");
  const panel = screen.getByRole("tabpanel", { name: "概览" });
  const sectionScroll = panel.closest<HTMLElement>("[data-inspector-scroll]")!;
  expect(sectionScroll).not.toContainElement(tabs);
  sectionScroll.scrollTop = 176;
  fireEvent.click(within(tabs).getByRole("tab", { name: "网页" }));
  expect(sectionScroll.scrollTop).toBe(0);
  expect(screen.getByRole("tabpanel", { name: "网页" })).toBeInTheDocument();
});

it("tracks the selected tab when the inspector is resized and supports Home and End", () => {
  let left = 48;
  let width = 72;
  let remeasure: (() => void) | undefined;
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(() => left);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(() => width);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { remeasure = callback; }
    observe = vi.fn();
    disconnect = vi.fn();
  });
  const onChange = vi.fn();
  render(<GlideTabs tabs={[{ id: "overview", label: "概览" }, { id: "computer", label: "网页" }, { id: "library", label: "资料库" }]}
    active="computer" onChange={onChange} />);
  const thumb = screen.getByRole("tablist").querySelector<HTMLElement>(".crane-glide-thumb");
  expect(thumb?.style.transform).toBe("translateX(48px)");
  expect(thumb?.style.width).toBe("72px");
  left = 58;
  width = 90;
  act(() => remeasure?.());
  expect(thumb?.style.transform).toBe("translateX(58px)");
  expect(thumb?.style.width).toBe("90px");
  fireEvent.keyDown(screen.getByRole("tab", { name: "网页" }), { key: "Home" });
  expect(onChange).toHaveBeenLastCalledWith("overview");
  expect(screen.getByRole("tab", { name: "概览" })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole("tab", { name: "概览" }), { key: "End" });
  expect(onChange).toHaveBeenLastCalledWith("library");
  expect(screen.getByRole("tab", { name: "资料库" })).toHaveFocus();
});
