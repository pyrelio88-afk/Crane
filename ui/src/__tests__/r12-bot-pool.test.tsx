import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TopBar } from "../components/TopBar.tsx";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { BotPoolModal } from "../components/BotPoolModal.tsx";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { CommandPaletteModal } from "../components/FlowDownKit.tsx";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { useAppStore } from "../store/app-store.ts";
import type { PlatformLoginDriver } from "../lib/bot-pool.ts";

const pool = {
  accounts: [
    { id: "bacc_1", platformId: "grok", displayName: "Elio Grok", handle: "@elio", partition: "persist:crane-bot-account-bacc_1", status: "signed-in", source: "login",
      botIds: ["g1"], bots: [{ id: "g1", name: "Grok Bot" }], hasProxy: true, proxyLabel: "socks5://10.0.0.1:1080", proxyFailClosed: true, quota: { label: "今日剩余", remaining: 12, limit: 50 } },
    { id: "bacc_2", platformId: "muse", displayName: "Muse 2", partition: "persist:crane-bot-account-bacc_2", status: "expired", source: "botark", botIds: [], hasProxy: false, proxyFailClosed: true },
  ],
  summary: { totalAccounts: 2, signedIn: 1, withProxy: 1, platforms: ["grok", "muse"] },
  platforms: [{ id: "grok", name: "Grok Bot", url: "https://grok.com", accentColor: "#111" }, { id: "muse", name: "Meta Muse", url: "https://muse.ai", accentColor: "#7c3aed" }],
};

let calls: Array<{ url: string; method: string; body?: any }> = [];
function stubApi() {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    let out: unknown = {};
    if (url.endsWith("/api/bot-accounts") && method === "GET") out = pool;
    else if (url.endsWith("/api/bot-accounts/login") && body?.accountId === "bacc_2") {
      out = { account: pool.accounts[1], loginUrl: "https://muse.ai", partition: pool.accounts[1].partition };
    } else if (url.endsWith("/api/bot-accounts/login")) {
      out = { account: { ...pool.accounts[0], id: "bacc_new", status: "pending", hasProxy: Boolean(body?.proxyUrl) }, loginUrl: "https://grok.com", partition: "persist:crane-bot-account-bacc_new" };
    } else if (url.includes("/bacc_2/complete")) out = { ...pool.accounts[1], status: "signed-in" };
    else if (url.includes("/complete")) out = { ...pool.accounts[0], id: "bacc_new" };
    else if (url.includes("/import")) out = { ...pool.accounts[0], id: "bacc_new" };
    else if (url.includes("/cancel")) out = { ok: true };
    else if (url.includes("/provider-instances")) out = { instances: [] };
    else if (url.includes("/quotas/unified")) out = { at: 0, summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 }, bars: [] };
    else if (url.includes("/subagent-routing")) out = { mode: "idle-first", poolTags: [] };
    else if (url.includes("/pool")) out = { providers: [], presets: [] };
    else if (!url.includes("/api/bot-accounts")) out = { enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(out), json: async () => out };
  }));
}

beforeEach(() => {
  localStorage.clear();
  stubApi();
  useAppStore.setState({ mode: "code", quotaOpen: false, botPoolOpen: false, openOverlayCount: 0, botPoolSummary: null, quotas: null });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("R12 two pools, one button per mode", () => {
  // RB2 (replaces "Code mode: the TopBar account button opens the Code pool" and "Bot mode: the same slot
  // opens the Bot pool"): both pools sit in one entry (iter-1203: 「云栖台」（算力舱 + Bot 库） under 群聊), each item opening only its own pool.
  it("one settings row: 「Code 算力舱」 opens only the Code pool, from any selected object", () => {
    useAppStore.setState({ mode: "bot" });
    render(<><TopBar /><UnifiedShell><div /></UnifiedShell><QuotaConsoleModal /><BotPoolModal /></>);
    expect(screen.queryByRole("button", { name: "Code 算力舱与额度" })).toBeNull();
    expect(screen.queryByText(/Code 算力舱与额度 \(Ctrl\+U\)/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /云栖台/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Code 算力舱/ }));
    expect(useAppStore.getState().quotaOpen).toBe(true);
    expect(useAppStore.getState().botPoolOpen).toBe(false);
    // M1: the dialog itself renders with a Bot selected, not just the store flag.
    expect(screen.getByText(/Code 算力舱与额度 \(Ctrl\+U\)/)).toBeInTheDocument();
    expect(screen.queryByTestId("bot-pool")).toBeNull();
  });

  it("one settings row: 「Bot 账号与平台」 opens only the Bot pool and shows the sign-in count", () => {
    useAppStore.setState({ mode: "code", botPoolSummary: { totalAccounts: 2, signedIn: 1, withProxy: 1 } });
    render(<><UnifiedShell><div /></UnifiedShell><BotPoolModal /></>);
    const row = screen.getByRole("button", { name: /云栖台/ });
    expect(row).toHaveTextContent("1/2");
    fireEvent.click(row);
    const item = screen.getByRole("menuitem", { name: /Bot 账号与平台/ });
    expect(item).toHaveAttribute("data-pool", "bot");
    fireEvent.click(item);
    expect(useAppStore.getState().botPoolOpen).toBe(true);
    expect(useAppStore.getState().quotaOpen).toBe(false);
    // M1: the Bot pool dialog renders with a thread selected.
    expect(screen.getByTestId("bot-pool")).toBeInTheDocument();
    // No stale pop-up later: closing it and selecting a Bot keeps it closed.
    act(() => useAppStore.getState().setModal("botPoolOpen", false));
    act(() => useAppStore.getState().openConversation({ kind: "bot", botId: "g1" }));
    expect(useAppStore.getState().botPoolOpen).toBe(false);
  });

  // RB2 (replaces "enforces strict dual-mode isolation on setMode, setModal, openConversation, and openOverlayCount"):
  // no isolation to enforce any more — the overlay count stays exact and selection only closes the palette.
  it("keeps openOverlayCount exact across pools, selection and the palette", () => {
    useAppStore.setState({ mode: "code", quotaOpen: false, botPoolOpen: false, paletteOpen: false, openOverlayCount: 0 });
    useAppStore.getState().setModal("botPoolOpen", true);
    expect(useAppStore.getState().botPoolOpen).toBe(true);
    useAppStore.getState().setModal("quotaOpen", true);
    useAppStore.getState().setModal("pluginsOpen", true);
    expect(useAppStore.getState().openOverlayCount).toBe(3);
    useAppStore.getState().setModal("botPoolOpen", false);
    useAppStore.getState().setModal("pluginsOpen", false);
    expect(useAppStore.getState().openOverlayCount).toBe(1);

    useAppStore.getState().setModal("paletteOpen", true);
    expect(useAppStore.getState().openOverlayCount).toBe(2);
    useAppStore.getState().openConversation({ kind: "bot", botId: "b1" });
    expect(useAppStore.getState().mode).toBe("bot");
    expect(useAppStore.getState().paletteOpen).toBe(false);
    expect(useAppStore.getState().quotaOpen).toBe(true);
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    useAppStore.getState().openConversation({ kind: "code", roleId: "coder", sessionId: "s1" });
    expect(useAppStore.getState().mode).toBe("code");
    useAppStore.getState().setModal("quotaOpen", false);
    expect(useAppStore.getState().openOverlayCount).toBe(0);
  });

  it("CommandPaletteModal scopes compute cabin commands to the active mode", () => {
    useAppStore.setState({ mode: "code", paletteOpen: true, openOverlayCount: 1 });
    const { rerender } = render(<CommandPaletteModal />);
    expect(screen.getByText("打开 Code 算力舱与额度")).toBeInTheDocument();
    expect(screen.queryByText("打开 Bot 算力舱")).toBeNull();

    act(() => { useAppStore.getState().setMode("bot"); });
    rerender(<CommandPaletteModal />);
    expect(screen.getByText("打开 Bot 算力舱")).toBeInTheDocument();
    expect(screen.queryByText("打开 Code 算力舱与额度")).toBeNull();
  });

  it("Ctrl+U follows the mode (openAccountPool)", () => {
    useAppStore.setState({ mode: "bot" });
    useAppStore.getState().openAccountPool();
    expect(useAppStore.getState().botPoolOpen).toBe(true);
    useAppStore.setState({ mode: "code", botPoolOpen: false });
    useAppStore.getState().openAccountPool();
    expect(useAppStore.getState().quotaOpen).toBe(true);
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app).toMatch(/key === "u"\) \{\s*e\.preventDefault\(\);\s*useAppStore\.getState\(\)\.openAccountPool\(\);/);
  });

  it("BotArk import lives in the Bot pool only; the Code pool has no platform-account import", () => {
    const quota = readFileSync("src/components/QuotaConsoleModal.tsx", "utf8");
    expect(quota).not.toMatch(/BotArk|import-botark/);
    const botPool = readFileSync("src/components/BotPoolModal.tsx", "utf8");
    expect(botPool).toMatch(/\/api\/bots\/import-botark/);
    expect(botPool).not.toMatch(/\/api\/quotas|provider-instances/);
  });
});

describe("R12 Bot pool panel (read-only overview)", () => {
  it("lists platform accounts with status, quota, proxy and owning bot; shows Crane role compute guide and offers no rotate/delete", async () => {
    useAppStore.setState({ mode: "bot", botPoolOpen: true });
    render(<BotPoolModal />);
    expect(screen.getByRole("heading", { name: "Bot 算力舱 (Ctrl+U)" })).toBeInTheDocument();
    const guide = screen.getByTestId("bot-compute-guide");
    expect(guide).toHaveTextContent("Crane 角色（Agent 模式）");
    expect(screen.getByRole("button", { name: "新建 Agent 角色" })).toBeInTheDocument();
    expect(guide).not.toHaveTextContent("即使没有平台登录 Bot");
    expect(await screen.findByText("Elio Grok")).toBeInTheDocument();
    expect(screen.getByText(/用于 Grok Bot/)).toBeInTheDocument();
    expect(screen.getByText("今日剩余 12/50")).toBeInTheDocument();
    expect(screen.getByText("socks5://10.0.0.1:1080")).toBeInTheDocument();
    expect(screen.getByText("需重新登录")).toBeInTheDocument();
    // R17.7 round 9: a proxy-less account picks its own (shared) network mode here.
    expect(screen.getAllByRole("combobox", { name: /的网络方式$/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /轮换|切换账号|删除/ })).toBeNull();
    expect(useAppStore.getState().botPoolSummary?.totalAccounts).toBe(2);
  });

  it("adding an account goes through the platform login window (mock driver) then completes", async () => {
    const driver: PlatformLoginDriver = { kind: "mock", open: vi.fn(async () => ({ signedIn: true })) };
    useAppStore.setState({ mode: "bot", botPoolOpen: true });
    render(<BotPoolModal driver={driver} />);
    await screen.findByText("Elio Grok");
    fireEvent.click(screen.getByRole("button", { name: "登录平台账号" }));
    fireEvent.change(screen.getByLabelText("专用代理（可选）"), { target: { value: "socks5://u:p@10.0.0.9:1080" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /打开 Grok Bot 登录窗口/ })); });
    // The window's cookie hint is not a sign-in: nothing is completed until the user confirms.
    expect(calls.some((c) => c.url.includes("/bacc_new/complete"))).toBe(false);
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "确认已登录" })); });
    await waitFor(() => expect(calls.some((c) => c.url.includes("/bacc_new/complete"))).toBe(true));
    expect(driver.open).toHaveBeenCalledWith(expect.objectContaining({ partition: "persist:crane-bot-account-bacc_new", proxyConfigured: true }));
    expect(calls.find((c) => c.url.endsWith("/login"))?.body).toMatchObject({ platformId: "grok", proxyUrl: "socks5://u:p@10.0.0.9:1080" });
  });

  it("reconnects an imported BotArk account in its existing partition only after confirmation", async () => {
    const driver: PlatformLoginDriver = { kind: "mock", open: vi.fn(async () => ({ signedIn: false, windowClosed: true })) };
    useAppStore.setState({ mode: "bot", botPoolOpen: true });
    render(<BotPoolModal driver={driver} />);
    fireEvent.click(await screen.findByRole("button", { name: "在 Crane 登录 Muse 2" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "打开 Meta Muse 登录窗口" })); });
    expect(driver.open).toHaveBeenCalledWith(expect.objectContaining({ accountId: "bacc_2", partition: pool.accounts[1].partition }));
    expect(calls.find((call) => call.url.endsWith("/login"))?.body).toEqual({ platformId: "muse", accountId: "bacc_2" });
    expect(calls.some((call) => call.url.endsWith("/complete") || call.url.endsWith("/cancel"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "确认已登录" }));
    await waitFor(() => expect(calls.some((call) => call.url.includes("/bacc_2/complete"))).toBe(true));
    expect(await screen.findByText("Muse 2 已登录")).toBeInTheDocument();
  });

  it("fail-closed: a blocked proxy discards the half-made account and shows why", async () => {
    const driver: PlatformLoginDriver = { kind: "mock", open: vi.fn(async () => ({ signedIn: false, blocked: true, reason: "代理不可用，已断开（不会用本机真实 IP 连接）" })) };
    useAppStore.setState({ mode: "bot", botPoolOpen: true });
    render(<BotPoolModal driver={driver} />);
    await screen.findByText("Elio Grok");
    fireEvent.click(screen.getByRole("button", { name: "登录平台账号" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /打开 Grok Bot 登录窗口/ })); });
    expect(await screen.findByText(/不会用本机真实 IP/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes("/bacc_new/cancel"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/bacc_new/complete"))).toBe(false);
  });

  it("no isolated window available (browser/headless): falls back to paste token/cookie/JSON", async () => {
    const driver: PlatformLoginDriver = { kind: "unsupported", open: async () => ({ signedIn: false, reason: "浏览器里无法打开隔离登录窗口" }) };
    useAppStore.setState({ mode: "bot", botPoolOpen: true });
    render(<BotPoolModal driver={driver} />);
    await screen.findByText("Elio Grok");
    fireEvent.click(screen.getByRole("button", { name: "登录平台账号" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /打开 Grok Bot 登录窗口/ })); });
    fireEvent.click(await screen.findByRole("tab", { name: "Cookie" }));
    fireEvent.change(screen.getByLabelText("粘贴凭据"), { target: { value: "sid=abc" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入" })); });
    await waitFor(() => expect(calls.find((c) => c.url.includes("/bacc_new/import"))?.body).toEqual({ kind: "cookie", value: "sid=abc" }));
  });
});

describe("R12 sidebars follow the references", () => {
  const bots = [{ id: "g1", kind: "platform", presetId: "grok", name: "Grok Bot", transport: "webview", partition: "p1" }] as any;

  it("Bot '+' opens a dialog (BotArk AddBotDialog), not an inline form in the list; footer opens the Bot pool", () => {
    useAppStore.setState({ mode: "code" });
    render(<><BotRosterSidebar bots={bots} presets={[]} rooms={[]} selection={null} onSelect={() => {}} onRefresh={() => {}} /><BotPoolModal /></>);
    expect(screen.queryByTestId("bot-section-dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加 Bot" }));
    const dialogContent = screen.getByTestId("bot-section-dialog");
    expect(dialogContent.closest("dialog")).not.toBeNull();
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "管理与导入平台账号" }));
    expect(useAppStore.getState().botPoolOpen).toBe(true);
    // M1: opened while a thread is selected (mode code), the pool dialog still renders.
    expect(screen.getByTestId("bot-pool")).toBeInTheDocument();
    expect(screen.queryByText("账号与额度")).toBeNull();
    const foot = document.querySelector('.crane-nav-foot [data-pool="bot"]')!;
    expect(foot).toHaveTextContent("Bot 账号");
  });

  it("Code sidebar: new-session row on top, forms in dialogs, thread rows carry a status dot", () => {
    render(<ProjectSidebar projects={[{ id: "p1", name: "demo-repo", primaryRepo: "/r", scripts: [] } as any]}
      threads={[{ key: "k1", title: "修复登录", updated: Date.now(), projectId: "p1", running: true } as any]}
      roles={[{ id: "coder", name: "码匠" }]} activeThreadKey={null} hasClosedThreads={false}
      onSelectThread={() => {}} onCloseThread={() => {}} onRestoreClosedThread={() => {}} onTogglePin={() => {}}
      onSnoozeThread={() => {}} onCreateThread={async () => {}} onProjectCreated={() => {}} onRunScript={() => {}} />);
    expect(document.querySelector(".crane-nav-head .crane-nav-new")).not.toBeNull();
    expect(document.querySelector('.crane-ui-status-dot[data-attention="running"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "新建线程" }));
    expect(screen.getByLabelText("关联项目").closest("dialog")).not.toBeNull();
  });
});
