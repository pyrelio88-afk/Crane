// 统一号池 S3 界面：新建 API 渠道 / CLI 账号时二选一「给 Code 用 / 给 Bot 用」，请求里带上 purpose（服务端缺了就 400）；
// 每条渠道 / 账号显示锁定的用途标签（老数据没有 purpose = Code）；界面上没有修改用途的入口。合成数据。
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body } as Response;
}

function stub() {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/provider-instances" && method === "GET") return jsonRes({ instances: [
      { id: "cc-old", agent: "claude-code", displayName: "老账号", enabled: true, concurrencyLimit: 1, poolTags: [], authStatus: "signed_in", discoveredModels: [], activeLeases: 0 },
      { id: "cc-bot", agent: "claude-code", displayName: "Bot 账号", enabled: true, concurrencyLimit: 1, poolTags: [], authStatus: "signed_in", discoveredModels: [], activeLeases: 0, purpose: "bot" },
    ] });
    if (url === "/api/pool" && method === "GET") return jsonRes({ presets: [{ id: "openai", name: "OpenAI" }], providers: [
      { id: "p-old", name: "老渠道", protocol: "openai", mode: "rotate", keys: [] },
      { id: "p-bot", name: "Bot 渠道", protocol: "openai", mode: "rotate", keys: [], purpose: "bot" },
    ] });
    if (url === "/api/quotas/unified") return jsonRes({ at: Date.now(), summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 }, bars: [] });
    return jsonRes({});
  }));
  return calls;
}

describe("统一号池：用途在创建时选定并锁定", () => {
  beforeEach(() => { useAppStore.setState({ openOverlayCount: 0, occlusionSnapshot: null, pendingDeletes: [], mode: "code", quotaOpen: true }); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); useAppStore.setState({ quotaOpen: false }); });

  it("adding an API channel sends the picked purpose (Code by default, Bot when picked) and shows a lock tag on each channel", async () => {
    const calls = stub();
    render(<QuotaConsoleModal />);
    fireEvent.click(screen.getByRole("tab", { name: /API 渠道/ }));
    expect(await screen.findByLabelText("Bot 专用（已锁定）")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Code 专用（已锁定）").length).toBeGreaterThan(0); // no purpose on an old record = Code
    expect(screen.queryByRole("combobox", { name: /用途/ })).toBeNull(); // nothing to change a purpose with

    const keyInput = screen.getByPlaceholderText("API Key (sk-...)");
    const form = keyInput.closest("form")!;
    const [codeRadio, botRadio] = [...form.querySelectorAll<HTMLInputElement>("input[name='purpose']")];
    expect([codeRadio.value, codeRadio.checked, botRadio.value, botRadio.checked]).toEqual(["code", true, "bot", false]);
    expect(form).toHaveTextContent("选定后不能修改；要换到另一边，请删除后重新添加。");

    fireEvent.change(keyInput, { target: { value: "sk-test-not-real" } });
    fireEvent.click(screen.getByRole("button", { name: /添加 API 渠道/ }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/pool" && c.method === "POST")).toBe(true));
    expect(calls.filter((c) => c.url === "/api/pool" && c.method === "POST").at(-1)!.body.purpose).toBe("code");

    fireEvent.click(botRadio);
    fireEvent.change(keyInput, { target: { value: "sk-test-not-real-2" } });
    fireEvent.click(screen.getByRole("button", { name: /添加 API 渠道/ }));
    await waitFor(() => expect(calls.filter((c) => c.url === "/api/pool" && c.method === "POST")).toHaveLength(2));
    expect(calls.filter((c) => c.url === "/api/pool" && c.method === "POST").at(-1)!.body.purpose).toBe("bot");
  });

  it("creating an isolated CLI account sends the picked purpose and each account shows its locked side", async () => {
    const calls = stub();
    render(<QuotaConsoleModal />);
    expect(await screen.findByText("老账号")).toBeInTheDocument();
    expect(screen.getByLabelText("Bot 专用（已锁定）")).toBeInTheDocument();
    const create = screen.getByRole("button", { name: /新建隔离账号/ });
    const form = create.closest("form")!;
    fireEvent.click(form.querySelector<HTMLInputElement>("input[name='purpose'][value='bot']")!);
    fireEvent.click(create);
    await waitFor(() => expect(calls.some((c) => c.url === "/api/provider-instances" && c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.url === "/api/provider-instances" && c.method === "POST")!.body).toMatchObject({ agent: "claude-code", purpose: "bot" });
    expect(calls.some((c) => c.method === "PATCH" && "purpose" in (c.body ?? {}))).toBe(false);
  });
});
