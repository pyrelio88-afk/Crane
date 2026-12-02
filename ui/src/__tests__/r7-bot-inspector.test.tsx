import { describe, expect, it } from "vitest";
import { inspectorTabs, resolveInspectorTab } from "../modes/bot/platform-capabilities.ts";
import { scheduleDelete, undoDelete, type DeleteHost } from "../lib/deferred-delete.ts";
import { useAppStore } from "../store/app-store.ts";

const ids = (tabs: { id: string }[]) => tabs.map((t) => t.id);

describe("R7 inspector tabs come from real capabilities (BotArk platformInspector)", () => {
  it("webview platforms get only 概览 + 资料 (no empty placeholders)", () => {
    expect(ids(inspectorTabs({ kind: "bot", presetId: "grok", transport: "webview" }))).toEqual(["overview", "files"]);
  });
  it("Hermes shows 会话/任务/工具 only when connected and reporting them", () => {
    expect(ids(inspectorTabs({ kind: "bot", presetId: "hermes" }))).toEqual(["overview", "files"]);
    expect(ids(inspectorTabs({ kind: "bot", presetId: "hermes", live: { sessions: true, jobs: true, tools: true } })))
      .toEqual(["overview", "sessions", "jobs", "tools", "files"]);
    expect(ids(inspectorTabs({ kind: "bot", presetId: "hermes", live: { sessions: true } }))).toEqual(["overview", "sessions", "files"]);
  });
  it("a capability flag alone is not enough: unknown/native bots get no Hermes tabs even with live data", () => {
    expect(ids(inspectorTabs({ kind: "bot", presetId: undefined, live: { sessions: true, jobs: true, tools: true } }))).toEqual(["overview", "files"]);
  });
  it("rooms: 概览 / 工具 / 资料", () => {
    expect(ids(inspectorTabs({ kind: "room" }))).toEqual(["overview", "tools", "files"]);
  });
  it("an unknown or no-longer-available remembered tab falls back to 概览", () => {
    const tabs = inspectorTabs({ kind: "bot", presetId: "hermes" });
    expect(resolveInspectorTab(tabs, "jobs")).toBe("overview");
    expect(resolveInspectorTab(tabs, "nonsense")).toBe("overview");
    expect(resolveInspectorTab(tabs, "files")).toBe("files");
  });
});

describe("R7 undoable delete", () => {
  it("undo inside the window cancels the irreversible request", async () => {
    let committed = 0;
    scheduleDelete({ id: "b1", label: "B1", commit: async () => { committed++; }, delayMs: 30 }, useAppStore.getState());
    expect(useAppStore.getState().pendingDeletes).toContain("b1");
    expect(undoDelete("b1", useAppStore.getState(), "B1")).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(committed).toBe(0);
    expect(useAppStore.getState().pendingDeletes).not.toContain("b1");
  });
  it("a failed commit brings the item back and says so", async () => {
    useAppStore.setState({ toasts: [] });
    scheduleDelete({ id: "b2", label: "B2", commit: async () => { throw new Error("offline"); }, delayMs: 10 }, useAppStore.getState());
    await new Promise((r) => setTimeout(r, 40));
    expect(useAppStore.getState().pendingDeletes).not.toContain("b2");
    expect(useAppStore.getState().toasts.some((t) => t.tone === "error" && t.message.includes("已保留"))).toBe(true);
  });
  it("R1-28: works against an injected host (no store): commit after the window, undo via the toast action", async () => {
    const calls: string[] = [];
    const toasts: Array<{ tone: string; message: string; onAction?: () => void }> = [];
    const host: DeleteHost = { setPendingDelete: (id, on) => { calls.push(`${id}:${on}`); }, pushToast: (t) => { toasts.push(t); } };
    let committed = 0, refreshed = 0;
    scheduleDelete({ id: "h1", label: "H1", commit: async () => { committed++; }, onCommitted: () => { refreshed++; }, delayMs: 10 }, host);
    scheduleDelete({ id: "h1", label: "H1", commit: async () => { committed++; }, delayMs: 10 }, host); // already pending: ignored
    expect(toasts.map((t) => t.message)).toEqual(["已删除「H1」"]);
    await new Promise((r) => setTimeout(r, 40));
    expect([committed, refreshed]).toEqual([1, 1]);
    expect(calls).toEqual(["h1:true", "h1:false"]);
    scheduleDelete({ id: "h2", label: "H2", commit: async () => { committed++; }, delayMs: 30 }, host);
    toasts.at(-1)?.onAction?.();
    await new Promise((r) => setTimeout(r, 60));
    expect(committed).toBe(1);
    expect(calls.slice(2)).toEqual(["h2:true", "h2:false"]);
    expect(toasts.at(-1)).toMatchObject({ tone: "success", message: "已恢复「H2」" });
    expect(undoDelete("h2", host)).toBe(false);
  });
});
