import React from "react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BotPoolModal } from "../components/BotPoolModal.tsx";
import { BotAccountsSection } from "../modes/bot/BotAccountsSection.tsx";
import { useAppStore } from "../store/app-store.ts";
import { signInPlatformAccount, type PlatformLoginDriver } from "../lib/bot-pool.ts";
// jsdom gives src/version.ts an http: import.meta.url; the version string is irrelevant to the pool.
vi.mock("../../../src/version.ts", () => ({ CRANE_VERSION: "0.0.0-test", CRANE_USER_AGENT: "Crane/0.0.0-test" }));
import { BotAccountStore } from "../../../src/bot-accounts.ts";
import { PLATFORM_BOT_PRESETS } from "../../../src/bots.ts";

// The UI talks to a real BotAccountStore in an isolated temp home (synthetic accounts only), through the same
// routes and view rules as src/server.ts, so the number on screen is checked against the store's own summary().
let home = "";
let store: BotAccountStore;
const calls: string[] = [];
function route(url: string, method: string, body: any) {
  const m = url.match(/\/api\/bot-accounts(?:\/([^/]+))?(?:\/([^/]+))?$/);
  if (!m) return {};
  const [, aid, action] = m;
  if (!aid && method === "GET") return {
    accounts: store.list().filter((a) => a.status !== "pending").map((a) => ({ ...a, bots: [] })),
    summary: store.summary(),
    platforms: PLATFORM_BOT_PRESETS.map((p) => ({ id: p.presetId, name: p.name, url: p.url, accentColor: p.accentColor })),
  };
  if (aid === "login") { const s = store.beginLogin(body); return { account: s.account, loginUrl: s.loginUrl, partition: s.partition }; }
  if (action === "complete") return store.completeLogin(aid);
  if (action === "cancel") return { ok: store.cancelLogin(aid) };
  return {};
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "crane-r2-count-"));
  store = new BotAccountStore(home);
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push(`${method} ${url}`);
    const out = route(url, method, body);
    return { ok: true, status: 200, text: async () => JSON.stringify(out), json: async () => out };
  }));
  useAppStore.setState({ mode: "bot", botPoolOpen: false, botPoolSummary: null, openOverlayCount: 0 });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); rmSync(home, { recursive: true, force: true }); });

const emptyPool = async () => {
  await screen.findByRole("heading", { name: "还没有平台登录账号" });
  expect(useAppStore.getState().botPoolSummary).toMatchObject({ totalAccounts: 0, signedIn: 0 });
  expect(within(screen.getByTestId("bot-pool")).queryAllByRole("listitem")).toHaveLength(0);
};
const poolRows = () => within(screen.getByTestId("bot-pool")).getAllByRole("listitem");
const cookieHint: PlatformLoginDriver = { kind: "mock", open: async () => ({ signedIn: true, windowClosed: true }) };

describe("R2 · Bot 算力舱 account count follows the real state chain", () => {
  it("cookie hint alone never counts: pending until confirmed, then UI = store = 1", async () => {
    useAppStore.setState({ botPoolOpen: true });
    render(<BotPoolModal driver={cookieHint} />);
    await emptyPool();
    fireEvent.click(screen.getByRole("button", { name: "登录平台账号" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /登录窗口/ })); });
    expect(await screen.findByRole("button", { name: "确认已登录" })).toBeInTheDocument();
    expect(store.list().map((a) => a.status)).toEqual(["pending"]);
    expect(store.summary().totalAccounts).toBe(0);
    expect(calls.some((c) => c.includes("/complete"))).toBe(false);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认已登录" })); });
    await waitFor(() => expect(poolRows().filter((row) => row.textContent?.includes("已登录"))).toHaveLength(1));
    expect(poolRows()).toHaveLength(store.summary().totalAccounts);
    expect(screen.getByTestId("bot-pool").querySelector(".crane-botpool-stat")).toBeNull();
    expect(useAppStore.getState().botPoolSummary).toMatchObject({ totalAccounts: 1, signedIn: 1 });
  });

  it("「没有登录」 and closing without cookies both drop the reservation; nothing is counted", async () => {
    useAppStore.setState({ botPoolOpen: true });
    const { unmount } = render(<BotPoolModal driver={cookieHint} />);
    await emptyPool();
    fireEvent.click(screen.getByRole("button", { name: "登录平台账号" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /登录窗口/ })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "没有登录" })); });
    await waitFor(() => expect(store.list()).toHaveLength(0));
    unmount();
    const closed: PlatformLoginDriver = { kind: "mock", open: async () => ({ signedIn: false, windowClosed: true }) };
    const out = await signInPlatformAccount({ id: "grok", name: "Grok", url: "https://grok.com", accentColor: "#000" }, { driver: closed });
    expect(out.state).toBe("cancelled");
    expect(store.list()).toHaveLength(0);
  });

  it("leaving the panel while the confirmation is open discards the pending account", async () => {
    useAppStore.setState({ botPoolOpen: true });
    const { unmount } = render(<BotPoolModal driver={cookieHint} />);
    await emptyPool();
    fireEvent.click(screen.getByRole("button", { name: "登录平台账号" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /登录窗口/ })); });
    await screen.findByRole("button", { name: "确认已登录" });
    unmount();
    await waitFor(() => expect(store.list()).toHaveLength(0));
  });

  it("inspector 「登录账号」 handles the confirm branch and the open panel re-reads on bot_accounts_updated", async () => {
    const bot = { id: "g1", kind: "platform", presetId: "grok", name: "Grok Bot", transport: "webview" } as any;
    useAppStore.setState({ botPoolOpen: true });
    render(<><BotAccountsSection bot={bot} driver={cookieHint} /><BotPoolModal /></>);
    await emptyPool();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "登录账号" })); });
    const group = await screen.findByRole("group", { name: "确认登录" });
    expect(screen.queryByText("登录窗口已关闭，没有检测到登录")).toBeNull();
    await act(async () => { fireEvent.click(within(group).getByRole("button", { name: "确认已登录" })); });
    expect(store.summary()).toMatchObject({ totalAccounts: 1, signedIn: 1 });
    // what App does on the server's bot_accounts_updated event
    act(() => { useAppStore.getState().requestWorkspaceRefresh(); });
    await waitFor(() => expect(poolRows().filter((row) => row.textContent?.includes("已登录"))).toHaveLength(1));
    expect(screen.getByText("1 个已登录")).toBeInTheDocument();
  });
});
