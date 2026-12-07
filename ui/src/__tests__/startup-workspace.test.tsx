import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { useAppStore } from "../store/app-store.ts";

const loadQuotaDialog = vi.hoisted(() => vi.fn());
const loadBotDialog = vi.hoisted(() => vi.fn());
const loadToolDialogs = vi.hoisted(() => vi.fn());

vi.mock("../modes/agent/AgentModeWorkspace.tsx", () => ({
  AgentModeWorkspace: () => <div>Code workspace ready</div>,
}));
vi.mock("../modes/bot/BotModeWorkspace.tsx", () => ({
  BotModeWorkspace: () => <div>Bot workspace ready</div>,
}));
vi.mock("../components/FlowDownKit.tsx", () => {
  loadToolDialogs();
  return { EvaluationRunnerModal: () => null, CommandPaletteModal: () => null, SettingsModal: () => null };
});
vi.mock("../components/BotPoolModal.tsx", () => {
  loadBotDialog();
  return { BotPoolModal: () => null };
});
vi.mock("../components/QuotaConsoleModal.tsx", () => {
  loadQuotaDialog();
  return {
    QuotaConsoleModal: () => {
      const open = useAppStore((state) => state.quotaOpen);
      return (
        <div data-testid="code-pool-dialog" hidden={!open}>
          <button onClick={() => useAppStore.getState().setModal("quotaOpen", false)}>关闭测试算力舱</button>
        </div>
      );
    },
  };
});
vi.mock("../lib/api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api.ts")>()),
  connectEventBus: () => () => {},
}));

function response(path: string) {
  if (path === "/api/settings") return Response.json({ values: { language: "zh-CN" } });
  if (path === "/api/approvals") return Response.json([{ requestId: "approval-1", roleId: "code", sessionId: "active" }]);
  if (path === "/api/provider-instances") return Response.json({ instances: [] });
  if (path === "/api/quotas/unified") return Response.json({ summary: { totalAccounts: 2, healthyAccounts: 1 } });
  if (path === "/api/bot-accounts") return Response.json({ summary: { totalAccounts: 3, signedIn: 2, withProxy: 0, platforms: [] } });
  return Response.json({});
}

describe("startup workspace", () => {
  beforeEach(() => {
    localStorage.setItem("crane_token", "test-device");
    useAppStore.setState({
      mode: "code",
      paired: false,
      approvals: [],
      instances: [],
      quotas: null,
      botPoolSummary: null,
      openOverlayCount: 0,
      quotaOpen: false,
      botPoolOpen: false,
      pluginsOpen: false,
      paletteOpen: false,
      settingsOpen: false,
      evalOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("does not request closed modal modules until the corresponding first open", async () => {
    const fetchMock = vi.fn(async (path: string) => response(path));
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);

    expect(await screen.findByText("Code workspace ready")).toBeVisible();
    expect(screen.getByText("1 项待审批")).toBeVisible();
    expect(fetchMock.mock.calls.map(([path]) => path).filter((path) => path === "/api/settings")).toHaveLength(1);
    expect(loadQuotaDialog).not.toHaveBeenCalled();
    expect(loadBotDialog).not.toHaveBeenCalled();
    expect(loadToolDialogs).not.toHaveBeenCalled();

    // iter-1203: the Code pool opens from the one 「云栖台」（算力舱 + Bot 库） entry under 群聊.
    fireEvent.click(screen.getByRole("button", { name: /云栖台/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Code 算力舱/ }));
    const firstDialog = await screen.findByTestId("code-pool-dialog");
    expect(firstDialog).toBeVisible();
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    expect(loadQuotaDialog).toHaveBeenCalledTimes(1);
    expect(loadBotDialog).not.toHaveBeenCalled();
    expect(loadToolDialogs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭测试算力舱" }));
    expect(screen.getByTestId("code-pool-dialog")).toBe(firstDialog);
    expect(firstDialog).not.toBeVisible();
    expect(useAppStore.getState().openOverlayCount).toBe(0);

    // RB2: selecting a Bot no longer closes the Code pool (there are no modes); the count stays balanced.
    fireEvent.click(screen.getByRole("button", { name: /云栖台/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Code 算力舱/ }));
    expect(useAppStore.getState().quotaOpen).toBe(true);
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    act(() => useAppStore.getState().openConversation({ kind: "bot", botId: "b1" }));
    expect(useAppStore.getState().quotaOpen).toBe(true);
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    act(() => useAppStore.getState().setModal("quotaOpen", false));
    expect(useAppStore.getState().openOverlayCount).toBe(0);
  });

  // RB2 (replaces "aborts stale mode data when switching"): one shell shows threads and Bots together,
  // so both pools load at start and selecting an object never aborts the other's data.
  it("loads approvals independently and both pools at start; selecting a Bot keeps Code data", async () => {
    let resolveQuota!: (response: Response) => void;
    const pendingQuota = new Promise<Response>((resolve) => { resolveQuota = resolve; });
    const fetchMock = vi.fn((path: string, _request?: RequestInit) =>
      path === "/api/quotas/unified" ? pendingQuota : Promise.resolve(response(path)),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    await screen.findByText("1 项待审批");

    const codeQuota = fetchMock.mock.calls.find(([path]) => path === "/api/quotas/unified");
    expect(codeQuota?.[1]?.signal?.aborted).toBe(false);
    expect(fetchMock.mock.calls.map(([path]) => path)).toContain("/api/bot-accounts");
    await waitFor(() => expect(useAppStore.getState().botPoolSummary?.signedIn).toBe(2));
    act(() => useAppStore.getState().openConversation({ kind: "bot", botId: "b1" }));
    expect(await screen.findByText("Bot workspace ready")).toBeVisible();
    expect(codeQuota?.[1]?.signal?.aborted).toBe(false);

    await act(async () => resolveQuota(response("/api/quotas/unified")));
    await waitFor(() => expect(useAppStore.getState().quotas).not.toBeNull());
    expect(screen.getByText("1 项待审批")).toBeVisible();
  });
});
