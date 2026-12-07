import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { useAppStore } from "../store/app-store.ts";

// UX batch 1 · Ctrl+/（⌘/）在任何界面打开设置的「快捷键」页；Ctrl+, 仍然打开外观页。
vi.mock("../modes/agent/AgentModeWorkspace.tsx", () => ({ AgentModeWorkspace: () => <main data-testid="code-main">Code</main> }));
vi.mock("../modes/bot/BotModeWorkspace.tsx", () => ({ BotModeWorkspace: () => null }));
vi.mock("../components/FlowDownKit.tsx", () => ({ EvaluationRunnerModal: () => null, CommandPaletteModal: () => null, SettingsModal: () => null }));
vi.mock("../components/BotPoolModal.tsx", () => ({ BotPoolModal: () => null }));
vi.mock("../components/QuotaConsoleModal.tsx", () => ({ QuotaConsoleModal: () => null }));
vi.mock("../lib/api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api.ts")>()),
  connectEventBus: () => () => {},
}));

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("crane_token", "test-device");
  useAppStore.setState({ mode: "code", paired: false, approvals: [], settingsOpen: false, settingsEntry: "appearance", paletteOpen: false, openOverlayCount: 0 });
  vi.stubGlobal("fetch", vi.fn(async (path: string) => (path === "/api/settings" ? Response.json({ values: { language: "zh-CN" } }) : Response.json(path === "/api/approvals" ? [] : {}))));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Ctrl+/ shortcut sheet", () => {
  it("opens settings on the 快捷键 tab by physical key, and Ctrl+, still opens 外观", async () => {
    render(<App />);
    await screen.findByTestId("code-main");
    fireEvent.keyDown(window, { ctrlKey: true, code: "Slash", key: "/" });
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(useAppStore.getState().settingsEntry).toBe("shortcuts");
    useAppStore.getState().setModal("settingsOpen", false);
    fireEvent.keyDown(window, { ctrlKey: true, code: "Comma", key: "," });
    expect(useAppStore.getState().settingsEntry).toBe("appearance");
  });
});
