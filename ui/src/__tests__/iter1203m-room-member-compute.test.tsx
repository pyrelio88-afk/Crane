// iter-1203 P0-4 / P0-6 界面：群聊成员可以单独指定「本群使用的算力」（渠道 / 账号 / 模型，账号按 API Key 与 登录账号 分组）；
// iter-1203 群聊并入项目：措辞「本群」改为「本会话」（群聊成为带成员的项目会话），断言不变。
// 执行设置的账号下拉也按两类分组；云栖台 Code 算力舱的渠道页拆成「API 渠道」与「登录账号」两块。合成数据。
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { RoomMemberCompute, memberComputeLabel } from "../modes/bot/RoomMemberCompute.tsx";
import { PoolAccountOptions } from "../components/compute/PoolAccountOptions.tsx";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}
const ACCOUNTS = [
  { providerId: "relay", providerLabel: "Relay", accountId: "k1", label: "主 Key", models: ["m"], state: "ready", kind: "api_key" },
  { providerId: "relay", providerLabel: "Relay", accountId: "k2", label: "备用 Key", models: ["m", "m-pro"], state: "cooldown", kind: "api_key" },
  { providerId: "chatgpt", providerLabel: "ChatGPT", accountId: "a1", label: "Plus 账号", models: ["gpt-5"], state: "ready", kind: "login" },
];

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("room member compute override", () => {
  it("lists only the role's own options, groups accounts, and PATCHes memberCompute for that member", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/execution-options/coder") return jsonRes({ accounts: ACCOUNTS });
      return jsonRes({ id: "r1" });
    }));
    const saved = vi.fn();
    render(<RoomMemberCompute roomId="r1" roleId="coder" roleName="Coder" onSaved={saved} />);
    const channel = screen.getByLabelText("Coder 本会话渠道") as HTMLSelectElement;
    await waitFor(() => expect([...channel.options].map((o) => o.value)).toEqual(["", "relay", "chatgpt"]));
    fireEvent.change(channel, { target: { value: "relay" } });
    const acct = screen.getByLabelText("Coder 本会话账号") as HTMLSelectElement;
    expect(within(acct).getAllByRole("group").map((g) => g.getAttribute("label"))).toEqual(["API Key"]);
    expect(within(acct).getByRole("option", { name: "备用 Key · 冷却中" })).toBeTruthy();
    fireEvent.change(acct, { target: { value: "k2" } });
    fireEvent.change(screen.getByLabelText("Coder 本会话模型"), { target: { value: "m-pro" } });
    fireEvent.click(screen.getByRole("button", { name: "保存本会话算力" }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    const patch = calls.find((c) => c.url === "/api/rooms/r1" && c.init?.method === "PATCH")!;
    expect(JSON.parse(String(patch.init!.body))).toEqual({ memberCompute: { coder: { kind: "pool", providerId: "relay", accountId: "k2", model: "m-pro" } } });
  });

  it("clearing goes back to the role (null), and a refusal from the server is shown", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/execution-options/coder") return jsonRes({ accounts: ACCOUNTS });
      return jsonRes({ error: "群聊里给「coder」指定的算力不在这个角色允许使用的范围内" }, 400);
    }));
    render(<RoomMemberCompute roomId="r1" roleId="coder" roleName="Coder" current={{ kind: "pool", providerId: "relay", accountId: "k1", model: "m" }} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "恢复跟随角色" }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === "PATCH")).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === "PATCH")!.init!.body))).toEqual({ memberCompute: { coder: null } });
    expect(await screen.findByText(/不在这个角色允许使用的范围内/)).toBeTruthy();
  });

  it("labels: unset follows the role; set shows channel · account · model", () => {
    expect(memberComputeLabel(undefined)).toBe("跟随角色");
    expect(memberComputeLabel({ kind: "pool", providerId: "relay", accountId: "k2", model: "m" }, ACCOUNTS as any)).toBe("Relay · 备用 Key · m");
  });

  it("the execution account dropdown groups API Key and 登录账号", () => {
    render(<select aria-label="账号"><PoolAccountOptions accounts={ACCOUNTS as any} /></select>);
    const groups = within(screen.getByLabelText("账号")).getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("label"))).toEqual(["API Key", "登录账号"]);
    expect(within(groups[1]).getByRole("option", { name: "Plus 账号" })).toBeTruthy();
  });
});

describe("云栖台 Code 算力舱: API 渠道 and 登录账号 blocks", () => {
  it("channels with only sign-in accounts move to the 登录账号 block", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/quotas/unified") return jsonRes({ at: 0, summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 }, bars: [] });
      if (url === "/api/pool") return jsonRes({ presets: [], providers: [
        { id: "relay", name: "Relay Keys", protocol: "openai", mode: "rotate", baseUrl: "https://relay.test/v1", models: ["m"], keys: [{ id: "k1", name: "K", hint: "aaaa", enabled: true }] },
        { id: "chatgpt", name: "ChatGPT 登录", protocol: "openai-responses", mode: "rotate", baseUrl: "https://chatgpt.test/v1", models: ["gpt-5"], keys: [], accounts: [{ id: "a1", name: "Plus 账号", enabled: true, chatgpt: "cgabcd" }] },
      ] });
      if (url === "/api/gateway/status") return jsonRes({ enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] });
      return jsonRes({ providers: [], instances: [] });
    }));
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/ }));
    const api = await screen.findByTestId("compute-api-channels");
    const login = screen.getByTestId("compute-login-accounts");
    await waitFor(() => expect(api.textContent).toContain("Relay Keys"));
    expect(api.textContent).not.toContain("ChatGPT 登录");
    expect(login.textContent).toContain("ChatGPT 登录");
    expect(within(login).getByRole("heading", { name: "登录账号" })).toBeTruthy();
  });
});
