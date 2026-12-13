// iter-1203 P0-1 / P0-2 界面：路由组编辑器里每个成员有「账号」下拉（任意账号 / API Key / 登录账号），保存时写 candidates[].credentialId；
// API 渠道里每把 Key 可以设「仅给角色」。合成数据，不连真实服务。
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";
import { channelCredentials } from "../lib/pool-credential.ts";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

const PROVIDERS = [
  { id: "relay", name: "Relay", protocol: "openai", mode: "rotate", baseUrl: "https://relay.test/v1", models: ["m"],
    keys: [{ id: "k1", name: "主 Key", hint: "aaaa", enabled: true, credential: "present", live: { state: "ok" } },
      { id: "k2", name: "备用 Key", hint: "bbbb", enabled: true, credential: "present", live: { state: "ok" }, only: "writer" }],
    accounts: [{ id: "a1", name: "Plus 账号", enabled: true, chatgpt: "cgabcd" }] },
];

function stub(failFirstGatewayRead = false) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let gatewayReads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/quotas/unified") return jsonRes({ at: 0, summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 }, bars: [] });
    if (url === "/api/pool") return jsonRes({ presets: [], providers: PROVIDERS });
    if (url === "/api/roles") return jsonRes([{ id: "coder", name: "Coder" }, { id: "writer", name: "Writer" }]);
    if (url === "/api/subagent-routing") return jsonRes({ mode: "role" });
    if (url === "/api/gateway/status") {
      if (failFirstGatewayRead && gatewayReads++ === 0) return jsonRes({ error: "not available" }, 503);
      return jsonRes({ enabled: false, running: false, port: 7790, maskingEnabled: true,
        autoPickGroups: failFirstGatewayRead ? [{ id: "keep", name: "保留组", strategy: "rotate", candidates: [] }] : [] });
    }
    if (url === "/api/gateway/config") return jsonRes({ enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: JSON.parse(String(init?.body ?? "{}")).autoPickGroups ?? [] });
    return jsonRes({ providers: [], instances: [] });
  }));
  return calls;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("iter-1203 member account picker", () => {
  it("channelCredentials splits API keys from sign-in accounts", () => {
    expect(channelCredentials(PROVIDERS[0])).toEqual({
      apiKeys: [{ id: "k1", label: "主 Key ···aaaa" }, { id: "k2", label: "备用 Key ···bbbb" }],
      logins: [{ id: "a1", label: "Plus 账号" }],
    });
    expect(channelCredentials(undefined)).toEqual({ apiKeys: [], logins: [] });
  });

  it("each route-group member has an account dropdown grouped API Key / 登录账号, saved as credentialId", async () => {
    const calls = stub();
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: "路由与故障转移" }));
    fireEvent.change(await screen.findByLabelText("路由组 ID"), { target: { value: "pin" } });
    await waitFor(() => expect((screen.getByLabelText("候选渠道") as HTMLSelectElement).value).toBe("relay"));
    fireEvent.change(screen.getByLabelText("候选模型"), { target: { value: "m" } });
    fireEvent.click(screen.getByRole("button", { name: "加入转移链" }));
    const pick = await screen.findByLabelText("成员 1 账号") as HTMLSelectElement;
    const groups = within(pick).getAllByRole("group").map((g) => g.getAttribute("label"));
    expect(groups).toEqual(["API Key", "登录账号"]);
    expect(within(pick).getByRole("option", { name: "任意账号" })).toBeTruthy();
    fireEvent.change(pick, { target: { value: "k1" } });
    fireEvent.click(screen.getByRole("button", { name: /保存路由组/ }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/gateway/config")).toBe(true));
    const body = JSON.parse(String(calls.find((c) => c.url === "/api/gateway/config")!.init!.body));
    expect(body.autoPickGroups[0].candidates[0]).toMatchObject({ providerId: "relay", model: "m", credentialId: "k1" });
  });

  it("a key can be kept for one role (PATCH only)", async () => {
    const calls = stub();
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/ }));
    fireEvent.click(await screen.findByRole("button", { name: /密钥与映射/ }));
    const only = await screen.findByLabelText("密钥 备用 Key 仅给角色") as HTMLSelectElement;
    await waitFor(() => expect(only.value).toBe("writer"));
    const first = await screen.findByLabelText("密钥 主 Key 仅给角色") as HTMLSelectElement;
    fireEvent.change(first, { target: { value: "coder" } });
    await waitFor(() => expect(calls.some((c) => c.url === "/api/pool/relay/keys/k1" && c.init?.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.url === "/api/pool/relay/keys/k1" && c.init?.method === "PATCH")!;
    expect(JSON.parse(String(patch.init!.body))).toEqual({ only: "coder" });
  });

  it("does not replace stored groups after a failed read; after retry it preserves the existing groups", async () => {
    const calls = stub(true);
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: "路由与故障转移" }));
    const edit = await screen.findByLabelText("路由组 ID");
    fireEvent.change(edit, { target: { value: "new" } });
    const submit = screen.getByRole("button", { name: "保存路由组" });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest("form")!);
    expect(calls.some((c) => c.url === "/api/gateway/config")).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "重试加载" }));
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(calls.some((c) => c.url === "/api/gateway/config")).toBe(true));
    const saved = JSON.parse(String(calls.find((c) => c.url === "/api/gateway/config")!.init!.body));
    expect(saved.autoPickGroups.map((g: { id: string }) => g.id)).toEqual(["keep", "new"]);
  });
});
