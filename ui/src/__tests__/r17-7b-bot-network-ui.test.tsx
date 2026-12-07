import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { BotNetworkSection, BotPermissionsSection } from "../modes/bot/BotNetworkSection.tsx";
import type { BotItem } from "../lib/types/bot.ts";
import type { NativePageState, NativePermissionPrompt } from "../lib/bot-native-view.ts";
import { useAppStore } from "../store/app-store.ts";
import * as api from "../lib/api.ts";
import { signInPlatformAccount, type PlatformLoginDriver } from "../lib/bot-pool.ts";

const base = { pendingQuotes: [], onRemoveQuote: vi.fn(), onClearQuotes: vi.fn() };
const webBot: BotItem = { id: "web-a", kind: "platform", presetId: "dot", name: "GPT", transport: "webview", url: "https://chatgpt.com", partition: "persist:crane-bot-web-a", webNetworkMode: "system" };

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  delete window.CraneDesktop;
  useAppStore.setState({ workbenchOpen: false, openOverlayCount: 0 });
});

function desktop(extra: Record<string, unknown> = {}) {
  let push!: (s: NativePageState) => void;
  let prompt!: (p: NativePermissionPrompt) => void;
  const bridge = {
    mount: vi.fn().mockResolvedValue({ ok: true, state: { botId: webBot.id, status: "ready", revision: 1 } }),
    hide: vi.fn(),
    watchState: (fn: (s: NativePageState) => void) => { push = fn; return () => {}; },
    watchPermissions: (fn: (p: NativePermissionPrompt) => void) => { prompt = fn; return () => {}; },
    pendingPermissions: vi.fn().mockResolvedValue([]),
    respondPermission: vi.fn().mockResolvedValue({ ok: true, decision: "once" }),
    ...extra,
  };
  window.CraneDesktop = { botView: bridge } as any;
  return { bridge, push: (s: NativePageState) => push(s), prompt: (p: NativePermissionPrompt) => prompt(p) };
}

describe("R17.7 round 7b · network mode, sign-in recovery and permissions in the Bot stage", () => {
  it("shows the Bot's network next to the host and uses the platform name while loading", async () => {
    const { push } = desktop();
    const { rerender } = render(<BotStage {...base} bot={webBot} />);
    expect((await screen.findByText("经系统代理")).closest(".crane-native-net")).toHaveAttribute("data-network", "system");
    act(() => push({ botId: webBot.id, status: "loading", revision: 5 }));
    expect(screen.getByRole("heading", { name: "正在打开 ChatGPT Dot" })).toBeInTheDocument();
    expect(screen.getByText("经系统代理").closest(".crane-native-net")).toHaveAttribute("data-network", "system");
    rerender(<BotStage {...base} bot={{ ...webBot, webNetworkMode: "direct" }} />);
    expect((await screen.findAllByText("直连"))[0].closest(".crane-native-net")).toHaveAttribute("data-network", "direct");
    rerender(<BotStage {...base} bot={{ ...webBot, presetId: "custom", hasProxy: true, webNetworkMode: "proxy" }} />);
    expect(await screen.findByText("专用代理")).toBeInTheDocument();
  });

  it("an unknown web preset is named by its host, never 「网页」", async () => {
    const { push } = desktop();
    render(<BotStage {...base} bot={{ ...webBot, presetId: "mystery", url: "https://chat.example.org/x" }} />);
    await waitFor(() => expect(window.CraneDesktop!.botView!.mount).toHaveBeenCalled());
    act(() => push({ botId: webBot.id, status: "loading", revision: 5 }));
    expect(screen.getByRole("heading", { name: "正在打开 chat.example.org" })).toBeInTheDocument();
  });

  it("a direct Bot that failed while the OS has a proxy offers 改为跟随系统代理 and remounts", async () => {
    const { bridge, push } = desktop();
    const patch = vi.spyOn(api, "apiFetch").mockResolvedValue({});
    const onBotUpdated = vi.fn();
    render(<BotStage {...base} onBotUpdated={onBotUpdated} bot={{ ...webBot, webNetworkMode: "direct" }} />);
    await waitFor(() => expect(bridge.mount).toHaveBeenCalledTimes(1));
    act(() => push({ botId: webBot.id, status: "error", action: "use-system-proxy", network: "direct", revision: 9,
      reason: "无法直连平台。这台电脑设置了系统代理（例如 Clash），但此 Bot 设为「直连」，没有经过它。可改为跟随系统代理后重试。" }));
    expect(screen.getByText(/这台电脑设置了系统代理/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "改为跟随系统代理" }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/bots/web-a", { method: "PATCH", body: JSON.stringify({ networkMode: "system" }) }));
    await waitFor(() => expect(onBotUpdated).toHaveBeenCalled());
    await waitFor(() => expect(bridge.mount).toHaveBeenCalledTimes(2));
  });

  it("IdP refusal shows the recovery card: platform login, one hop to the system browser, then import into this Bot", async () => {
    const openSignInExternally = vi.fn().mockResolvedValue({ ok: true });
    const importSession = vi.fn().mockResolvedValueOnce({ ok: false, reason: "没有属于这个平台的 Cookie 可导入" }).mockResolvedValueOnce({ ok: true, imported: 3 });
    const { bridge, push } = desktop({ openSignInExternally, importSession });
    render(<BotStage {...base} bot={webBot} />);
    await waitFor(() => expect(bridge.mount).toHaveBeenCalledTimes(1));
    act(() => push({ botId: webBot.id, status: "error", action: "signin-recovery", provider: "Google", revision: 9, reason: "x" }));
    expect(screen.getByRole("heading", { name: "Google 拒绝在内嵌窗口登录" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "回到平台登录页" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "在系统浏览器登录" }));
    await waitFor(() => expect(openSignInExternally).toHaveBeenCalledWith(webBot.id));
    const box = await screen.findByLabelText("把会话带回这个 Bot");
    fireEvent.click(screen.getByRole("button", { name: "导入并重新打开" }));
    expect(await screen.findByText("请粘贴 Cookie 头或导出的 Cookie JSON")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "session=abc" } });
    fireEvent.click(screen.getByRole("button", { name: "导入并重新打开" }));
    expect(await screen.findByText("没有属于这个平台的 Cookie 可导入")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "导入并重新打开" }));
    await waitFor(() => expect(importSession).toHaveBeenLastCalledWith(webBot.id, "session=abc"));
    await waitFor(() => expect(bridge.mount).toHaveBeenCalledTimes(2));
  });

  it("keeps the session import available after a Google handoff without offering a second browser launch", async () => {
    const openSignInExternally = vi.fn();
    const { bridge, push } = desktop({ openSignInExternally, importSession: vi.fn() });
    render(<BotStage {...base} bot={webBot} />);
    await waitFor(() => expect(bridge.mount).toHaveBeenCalled());
    act(() => push({ botId: webBot.id, status: "error", action: "google-oauth", provider: "Google", revision: 8,
      reason: "已打开系统默认浏览器。完成 Google 登录后，可将平台会话导入这个账号。" }));
    expect(screen.getByRole("heading", { name: "Google 登录" })).toBeInTheDocument();
    expect(screen.getByText(/已打开系统默认浏览器/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "在系统浏览器登录" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /粘贴导入会话/ }));
    expect(screen.getByLabelText("把会话带回这个 Bot")).toBeInTheDocument();
    expect(openSignInExternally).not.toHaveBeenCalled();
  });

  it("a proxied Bot never offers the system-browser hop (it would bypass the proxy)", async () => {
    const { push } = desktop({ openSignInExternally: vi.fn(), importSession: vi.fn() });
    render(<BotStage {...base} bot={{ ...webBot, hasProxy: true, webNetworkMode: "proxy" }} />);
    await waitFor(() => expect(window.CraneDesktop!.botView!.mount).toHaveBeenCalled());
    act(() => push({ botId: webBot.id, status: "error", action: "signin-recovery", provider: "Google", revision: 9 }));
    expect(screen.queryByRole("button", { name: "在系统浏览器登录" })).toBeNull();
    expect(screen.getByText(/系统浏览器不会经过它/)).toBeInTheDocument();
  });

  it("permission bar: allow once / always for this Bot / deny; only this Bot's prompts", async () => {
    const { bridge, prompt } = desktop();
    const changed = vi.fn();
    window.addEventListener("crane:bot-permissions-changed", changed);
    render(<BotStage {...base} bot={webBot} />);
    await waitFor(() => expect(bridge.pendingPermissions).toHaveBeenCalledWith(webBot.id));
    act(() => prompt({ botId: "other", id: "p0", origin: "https://x.example", permissions: ["camera"] }));
    expect(screen.queryByTestId("native-permission-bar")).toBeNull();
    act(() => prompt({ botId: webBot.id, id: "p1", origin: "https://chatgpt.com", permissions: ["microphone"] }));
    const bar = screen.getByTestId("native-permission-bar");
    expect(bar).toHaveTextContent(/GPT（ChatGPT Dot）\s*想使用麦克风/);
    expect(bar).toHaveTextContent("chatgpt.com");
    fireEvent.click(within(bar).getByRole("button", { name: "允许一次" }));
    expect(bridge.respondPermission).toHaveBeenLastCalledWith("p1", "once");
    expect(screen.queryByTestId("native-permission-bar")).toBeNull();
    act(() => prompt({ botId: webBot.id, id: "p2", origin: "https://chatgpt.com", permissions: ["notifications"] }));
    bridge.respondPermission.mockResolvedValueOnce({ ok: true, decision: "always" });
    fireEvent.click(screen.getByRole("button", { name: "始终允许（此 Bot）" }));
    expect(bridge.respondPermission).toHaveBeenLastCalledWith("p2", "always");
    await waitFor(() => expect(changed).toHaveBeenCalled());
    act(() => prompt({ botId: webBot.id, id: "p3", origin: "https://chatgpt.com", permissions: ["camera"] }));
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(bridge.respondPermission).toHaveBeenLastCalledWith("p3", "deny");
    act(() => prompt({ botId: webBot.id, id: "p4", origin: "https://chatgpt.com", permissions: ["camera"] }));
    act(() => prompt({ botId: webBot.id, id: "p4", resolved: "deny" }));
    expect(screen.queryByTestId("native-permission-bar")).toBeNull();
    window.removeEventListener("crane:bot-permissions-changed", changed);
  });

  it("CSS: chip collapses ≤560px, host keeps a minimum, no grain behind native cards; loaded after r177.css", () => {
    const root = join(__dirname, "..");
    const css = readFileSync(join(root, "styles/r177-bot-net.css"), "utf8");
    expect(css).toMatch(/@container bot-stage \(max-width: 560px\)[\s\S]*\.crane-native-download > \.truncate \{ display: none; \}/);
    expect(css).toMatch(/\.crane-native-download-short \{ display: inline; \}/);
    expect(css).toMatch(/\.crane-native-address \{ flex: 0 1 auto; min-width:/);
    expect(css).toMatch(/\.crane-native-feedback \{ background-image: none; \}/);
    const stage = readFileSync(join(root, "modes/bot/BotStage.tsx"), "utf8");
    expect(stage).toMatch(/import "\.\.\/\.\.\/styles\/r177-bot-net\.css";/);
    expect(readFileSync(join(root, "main.tsx"), "utf8")).toMatch(/r177\.css/);
  });
});

describe("R17.7 round 7b · inspector network and permissions", () => {
  it("chooses 跟随系统代理 / 直连 / 专用代理 and the global default", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.spyOn(api, "apiFetch").mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return url === "/api/bots" ? { network: { defaultMode: "system" } } : {};
    });
    const onChanged = vi.fn();
    const { rerender } = render(<BotNetworkSection bot={{ ...webBot }} onChanged={onChanged} />);
    expect(await screen.findByRole("radio", { name: /跟随系统代理（默认）/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: /^直连/ }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ url: "/api/bots/web-a", init: { method: "PATCH", body: JSON.stringify({ networkMode: "direct" }) } }));
    expect(onChanged).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: /^专用代理/ }));
    const input = screen.getByLabelText("专用代理");
    fireEvent.change(input, { target: { value: "socks5://u:p@10.0.0.9:1080" } });
    fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
    await waitFor(() => expect(calls.at(-1)?.init?.body).toBe(JSON.stringify({ proxyUrl: "socks5://u:p@10.0.0.9:1080" })));
    // Leaving a dedicated proxy is explicit and clears it.
    rerender(<BotNetworkSection bot={{ ...webBot, hasProxy: true, proxyLabel: "socks5://10.0.0.9:1080", webNetworkMode: "proxy" }} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("radio", { name: /^跟随系统代理/ }));
    await waitFor(() => expect(calls.at(-1)?.init?.body).toBe(JSON.stringify({ networkMode: "system", proxyUrl: null })));
    fireEvent.change(screen.getByLabelText("未单独设置的 Bot"), { target: { value: "direct" } });
    await waitFor(() => expect(calls.at(-1)).toEqual({ url: "/api/bots/network-default", init: { method: "PUT", body: JSON.stringify({ mode: "direct" }) } }));
  });

  it("an account-bound proxy cannot be switched here", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue({ network: { defaultMode: "system" } });
    render(<BotNetworkSection bot={{ ...webBot, webProxyProtected: true, webNetworkMode: "proxy" }} onChanged={vi.fn()} />);
    expect(await screen.findByText(/代理来自绑定的平台账号/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^直连/ })).toHaveAttribute("aria-disabled", "true");
  });

  it("lists always-allowed permissions and revokes them (desktop re-reads grants)", async () => {
    const refreshPermissions = vi.fn().mockResolvedValue({ ok: true });
    window.CraneDesktop = { botView: { mount: vi.fn(), refreshPermissions } } as any;
    const grants = [{ origin: "https://chatgpt.com", permission: "microphone", grantedAt: 1 }, { origin: "https://chatgpt.com", permission: "notifications", grantedAt: 2 }];
    const fetchSpy = vi.spyOn(api, "apiFetch").mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "DELETE" ? { permissions: grants.slice(1) } : { permissions: grants });
    render(<BotPermissionsSection bot={webBot} />);
    expect(await screen.findByText("麦克风")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "撤销 chatgpt.com 的麦克风权限" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenLastCalledWith("/api/bots/web-a/web-permissions", { method: "DELETE", body: JSON.stringify({ origin: "https://chatgpt.com", permission: "microphone" }) }));
    await waitFor(() => expect(refreshPermissions).toHaveBeenCalledWith("web-a"));
    expect(screen.queryByText("麦克风")).toBeNull();
  });
});

describe("R17.7 round 7b · pool sign-in refusal", () => {
  it("maps an IdP refusal to the paste-session path and keeps the reservation", async () => {
    const fetchSpy = vi.spyOn(api, "apiFetch").mockImplementation(async (url: string) => url.endsWith("/login")
      ? { account: { id: "bacc_1", platformId: "grok", displayName: "Grok", partition: "", status: "pending", source: "login", botIds: [], hasProxy: false }, loginUrl: "https://grok.com", partition: "persist:crane-bot-account-bacc_1" }
      : {});
    const driver: PlatformLoginDriver = { kind: "mock", open: async () => ({ signedIn: false, windowClosed: true, signInRejected: true, provider: "Google" }) };
    const out = await signInPlatformAccount({ id: "grok", name: "Grok Bot", url: "https://grok.com", accentColor: "#000" }, { driver });
    expect(out.state).toBe("needs-paste");
    expect(out.state === "needs-paste" && out.signInRejected).toBe(true);
    expect(out.state === "needs-paste" && out.reason).toMatch(/Google 拒绝在内嵌窗口登录/);
    expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith("/cancel"))).toBe(false);
  });

  it("retains the isolated account reservation and hides the redundant external step after Google OAuth", async () => {
    const account = { id: "bacc_1", platformId: "grok", displayName: "Fixture", partition: "", status: "pending", source: "login", botIds: [], hasProxy: false };
    const fetchSpy = vi.spyOn(api, "apiFetch").mockResolvedValue({ account, loginUrl: "https://example.test", partition: "persist:crane-bot-account-bacc_1" });
    const reason = "已打开系统默认浏览器。";
    const driver: PlatformLoginDriver = { kind: "mock", open: async () => ({ signedIn: false, windowClosed: true, signInRejected: true, provider: "Google", reason }) };
    const out = await signInPlatformAccount({ id: "grok", name: "Fixture", url: "https://example.test", accentColor: "#000" }, { driver });
    expect(out).toMatchObject({ state: "needs-paste", account, reason, allowBrowserHop: false });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
