import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { BotWorkbench } from "../modes/bot/BotWorkbench.tsx";
import { ADD_BOT_EVENT } from "../lib/nav-slots.ts";
import type { BotItem, BotRuntimeBinding } from "../lib/types/bot.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function fakeCore() {
  const writes: Array<{ path: string; body: { runtimeBinding: BotRuntimeBinding } }> = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.body) writes.push({ path, body: JSON.parse(String(init.body)) });
    const data = path === "/api/bot-compute/capabilities" ? { clis: [{ id: "claude-code", installed: true }] }
      : path === "/api/bot-accounts" ? { accounts: [], platforms: [] }
      : path === "/api/bots" ? { id: "b1" } : {};
    return new Response(JSON.stringify(data));
  });
  return writes;
}

it("creates a subscription Bot with an isolated login, never the retired machine default", async () => {
  const writes = fakeCore();
  const onSelect = vi.fn();
  render(<BotRosterSidebar embedded bots={[]} rooms={[]} presets={[]} selection={null} onSelect={onSelect} onRefresh={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加 Bot" }));
  fireEvent.click(screen.getByRole("button", { name: "使用订阅" }));
  fireEvent.change(screen.getByLabelText("Bot 名称"), { target: { value: "合成账号" } });
  fireEvent.click(screen.getByRole("button", { name: "创建 Bot" }));
  await waitFor(() => expect(onSelect).toHaveBeenCalled());
  expect(writes.map((w) => w.path)).toEqual(["/api/bots"]);
  expect(writes[0].body.runtimeBinding).toMatchObject({ credentialSource: "subscription-cli", cliProfileMode: "isolated" });
  expect(writes[0].body).not.toHaveProperty("botApiKey");
});

it("changing only the mode never picks a detected subscription or a paid API", async () => {
  const writes = fakeCore();
  render(<BotRosterSidebar bots={[]} rooms={[]} presets={[]} selection={null} onSelect={() => {}} onRefresh={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加 Bot" }));
  const source = screen.getByLabelText("认证来源");
  fireEvent.change(source, { target: { value: "subscription-cli" } });
  await screen.findByRole("option", { name: /已检测到/ });
  fireEvent.change(source, { target: { value: "none" } });
  fireEvent.click(screen.getByRole("radio", { name: /OpenBot Agent/ }));
  expect(source).toHaveValue("none");
  expect(writes).toEqual([]);
});

it("the Agent shortcut starts without choosing a billing source", () => {
  const writes = fakeCore();
  render(<BotRosterSidebar embedded bots={[]} rooms={[]} presets={[]} selection={null} onSelect={() => {}} onRefresh={() => {}} />);
  fireEvent(window, new CustomEvent(ADD_BOT_EVENT, { detail: { agentMode: true } }));
  expect(screen.getByRole("radio", { name: /OpenBot Agent/ })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByLabelText("认证来源")).toHaveValue("none");
  expect(writes).toEqual([]);
});

const saved = {
  mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code",
  cliProfileMode: "isolated", subscriptionInstanceId: "synthetic-bot-account",
} satisfies BotRuntimeBinding;

function inspector(runtimeBinding: BotRuntimeBinding, props: Partial<BotItem> = {}) {
  return <BotWorkbench activeBot={{ id: "b1", name: "合成账号", kind: "api", transport: "native", partition: "test", runtimeBinding, ...props }}
    activeRoom={null} onMountsChanged={() => {}} onBotsChanged={() => {}} onQuoteToChat={() => {}} />;
}

it("preserves the pinned Bot account on a mode edit but not when changing CLI", async () => {
  const writes = fakeCore();
  render(inspector(saved));
  fireEvent.change(screen.getByLabelText("检查器运行模式"), { target: { value: "agent" } });
  const save = screen.getByRole("button", { name: "保存配置" });
  fireEvent.click(save);
  await waitFor(() => expect(save).toBeEnabled());
  expect(writes[0].body.runtimeBinding).toEqual({ ...saved, mode: "agent" });
  fireEvent.change(screen.getByLabelText("检查器订阅 CLI"), { target: { value: "gemini-cli" } });
  fireEvent.click(save);
  await waitFor(() => expect(save).toBeEnabled());
  expect(writes[1].body.runtimeBinding).not.toHaveProperty("subscriptionInstanceId");
  expect(writes.map((w) => w.path)).toEqual(["/api/bots/b1/compute", "/api/bots/b1/compute"]);
});

it("distinguishes the saved source from an unsaved selection and a retired login", () => {
  const writes = fakeCore();
  const { rerender } = render(inspector(saved));
  const account = screen.getByRole("region", { name: "账号" });
  fireEvent.change(screen.getByLabelText("检查器认证来源"), { target: { value: "bot-api" } });
  expect(account).toHaveTextContent("订阅 CLI · Claude Code");
  expect(account).not.toHaveTextContent(saved.subscriptionInstanceId);
  rerender(inspector({ mode: "chat", credentialSource: "bot-api" }));
  expect(account).toHaveTextContent("Bot 专用 API");
  rerender(inspector({ mode: "chat", credentialSource: "pool", poolProvider: "test" }));
  expect(account).toHaveTextContent("Bot 号池");
  rerender(inspector({ mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code", cliProfileMode: "inherit" }));
  expect(account).toHaveTextContent("本机登录仅限 Code");
  rerender(inspector({ mode: "chat", credentialSource: "none" }, {
    computeHost: { mode: "vps", gatewayUrl: "https://private.invalid" }, hasBotApiKey: true,
  }));
  expect(account).toHaveTextContent("主机网关 · Bot 专用 Key");
  expect(account).not.toHaveTextContent("private.invalid");
  expect(writes).toEqual([]);
});

it("shows only the saved Bot instance nickname even with two Gemini accounts, never a Code or unavailable substitute", async () => {
  const { useAppStore } = await import("../store/app-store.ts");
  const instance = {
    id: "pin-alt", agent: "gemini", purpose: "bot" as const, enabled: true, displayName: "合成 bot",
    profileDir: "/private/profiles/never-display", authStatus: "unknown", discoveredModels: [], poolTags: [],
    concurrencyLimit: 1, activeLeases: 0,
  };
  const entries = [
    { ...instance, id: "pin-default", displayName: "默认 Bot" },
    { ...instance, id: "pin-code", purpose: "code" as const, displayName: "合成 code" },
    { ...instance, id: "pin-disabled", enabled: false, displayName: "已停用" },
    { ...instance, id: "pin-other", agent: "codex", displayName: "其他 CLI" },
    { ...instance, id: "pin-auto", displayName: "Gemini (pin-auto)" },
    instance,
  ];
  const writes = fakeCore();
  const previous = useAppStore.getState().instances;
  useAppStore.getState().setInstances(entries);
  try {
    const show = (subscriptionInstanceId?: string) => inspector({ ...saved, subscriptionAgent: "gemini-cli", subscriptionInstanceId });
    const { rerender } = render(show("pin-alt"));
    const region = screen.getByRole("region", { name: "账号" });
    expect(region).toHaveTextContent("订阅 CLI · Gemini CLI");
    expect(region).toHaveTextContent("合成 bot");
    fireEvent.change(screen.getByLabelText("检查器认证来源"), { target: { value: "bot-api" } });
    expect(region).toHaveTextContent("合成 bot");
    expect(region).not.toHaveTextContent(/默认 Bot|合成 code|其他 CLI|pin-|private/);
    rerender(show("pin-default"));
    expect(region).toHaveTextContent("默认 Bot");
    for (const id of ["pin-code", "pin-disabled", "pin-other", "pin-deleted"]) {
      rerender(show(id));
      await waitFor(() => expect(region).toHaveTextContent("绑定账号不可用"));
      expect(region).not.toHaveTextContent(/默认 Bot|合成 bot|合成 code|其他 CLI|pin-|private/);
    }
    rerender(show("pin-auto"));
    expect(region).toHaveTextContent("账号未命名");
    expect(region).not.toHaveTextContent("pin-auto");
    rerender(show());
    expect(region).toHaveTextContent("未固定账号");
    expect(writes).toEqual([]);
  } finally { cleanup(); useAppStore.getState().setInstances(previous); }
});
