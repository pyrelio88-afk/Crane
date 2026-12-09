// 统一号池 S3 界面：新建 API 渠道 / CLI 账号时必须二选一「给 Code 用 / 给 Bot 用」——两个都不默认选中，没选就不提交并提示；
// 请求里带上 purpose（服务端缺了就 400）；
// 每条渠道 / 账号显示锁定的用途标签（老数据没有 purpose = Code）；界面上没有修改用途的入口。合成数据。
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  beforeEach(() => { useAppStore.setState({ openOverlayCount: 0, pendingDeletes: [], mode: "code", quotaOpen: true }); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); useAppStore.setState({ quotaOpen: false }); });

  it("adding an API channel needs a purpose picked first (nothing preselected, a hint and no request until then), then sends it and clears the choice", async () => {
    const calls = stub();
    render(<QuotaConsoleModal />);
    fireEvent.click(screen.getByRole("tab", { name: /API 渠道/ }));
    expect(await screen.findByLabelText("Bot 专用（已锁定）")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Code 专用（已锁定）").length).toBeGreaterThan(0); // no purpose on an old record = Code
    expect(screen.queryByRole("combobox", { name: /用途/ })).toBeNull(); // nothing to change a purpose with

    const keyInput = screen.getByPlaceholderText("API Key (sk-...)");
    const form = keyInput.closest("form")!;
    const radios = () => [...form.querySelectorAll<HTMLInputElement>("input[name='purpose']")];
    expect(radios().map((r) => [r.value, r.checked])).toEqual([["code", false], ["bot", false]]);
    expect(form).toHaveTextContent("选定后不能修改；要换到另一边，请删除后重新添加。");
    const posts = () => calls.filter((c) => c.url === "/api/pool" && c.method === "POST");

    fireEvent.change(keyInput, { target: { value: "sk-test-not-real" } });
    fireEvent.click(screen.getByRole("button", { name: /添加 API 渠道/ }));
    const hint = await within(form).findByRole("alert");
    expect(hint).toHaveTextContent("请先选择用途：给 Code 用，还是给 Bot 用。");
    expect(radios().every((r) => r.getAttribute("aria-invalid") === "true")).toBe(true);
    expect(document.activeElement).toBe(radios()[0]);
    expect(posts()).toHaveLength(0);

    fireEvent.click(radios()[0]);
    expect(within(form).queryByRole("alert")).toBeNull(); // picking clears the hint
    fireEvent.click(screen.getByRole("button", { name: /添加 API 渠道/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body.purpose).toBe("code");
    await waitFor(() => expect(radios().map((r) => r.checked)).toEqual([false, false])); // the next channel is picked again

    fireEvent.change(keyInput, { target: { value: "sk-test-not-real-2" } });
    fireEvent.click(screen.getByRole("button", { name: /添加 API 渠道/ }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("请先选择用途");
    expect(posts()).toHaveLength(1);
    fireEvent.click(radios()[1]);
    fireEvent.click(screen.getByRole("button", { name: /添加 API 渠道/ }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body.purpose).toBe("bot");
  });

  it("creating an isolated CLI account needs a purpose picked first, then sends it and each account shows its locked side", async () => {
    const calls = stub();
    render(<QuotaConsoleModal />);
    expect(await screen.findByText("老账号")).toBeInTheDocument();
    expect(screen.getByLabelText("Bot 专用（已锁定）")).toBeInTheDocument();
    const create = screen.getByRole("button", { name: /新建隔离账号/ });
    const form = create.closest("form")!;
    expect([...form.querySelectorAll<HTMLInputElement>("input[name='purpose']")].some((r) => r.checked)).toBe(false);
    fireEvent.click(create);
    expect(await within(form).findByRole("alert")).toHaveTextContent("请先选择用途：给 Code 用，还是给 Bot 用。");
    expect(calls.some((c) => c.url === "/api/provider-instances" && c.method === "POST")).toBe(false);
    fireEvent.click(form.querySelector<HTMLInputElement>("input[name='purpose'][value='bot']")!);
    expect(within(form).queryByRole("alert")).toBeNull();
    fireEvent.click(create);
    await waitFor(() => expect(calls.some((c) => c.url === "/api/provider-instances" && c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.url === "/api/provider-instances" && c.method === "POST")!.body).toMatchObject({ agent: "claude-code", purpose: "bot" });
    expect(calls.some((c) => c.method === "PATCH" && "purpose" in (c.body ?? {}))).toBe(false);
  });
});
