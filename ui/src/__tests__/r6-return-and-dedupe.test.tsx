import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TopBar } from "../components/TopBar.tsx";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { handoffText } from "../modes/agent/AgentModeWorkspace.tsx";
import { useAppStore } from "../store/app-store.ts";

const codeTarget = { kind: "code" as const, roleId: "coder", sessionId: "s1" };

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code", current: { code: null, bot: null }, returnTo: null, pendingHandoff: null, pendingNavigation: null });
});
afterEach(() => cleanup());

describe("R6 Code → Bot → back", () => {
  // RB2: the chip no longer names a mode ("Code"/"Bot"); it names the object you came from.
  it("selecting a Bot records the open thread; the chip and Ctrl/⌘+[ take you back to it", () => {
    useAppStore.getState().setCurrentConversation("code", { target: codeTarget, label: "修复登录" });
    useAppStore.getState().openConversation({ kind: "bot", botId: "g1" });
    expect(useAppStore.getState().returnTo).toEqual({ mode: "code", target: codeTarget, label: "修复登录" });

    render(<TopBar />);
    const chip = document.getElementById("crane-return-chip")!;
    expect(chip).not.toHaveTextContent(/^Code/);
    expect(chip).toHaveAttribute("aria-label", "回到 修复登录");
    expect(chip).toHaveTextContent("修复登录");
    fireEvent.click(chip);
    const s = useAppStore.getState();
    expect(s.mode).toBe("code");
    expect(s.pendingNavigation?.target).toEqual(codeTarget);
    expect(document.getElementById("crane-return-chip")).toBeNull();
  });

  it("goBack ping-pongs: after returning, the chip points at the Bot conversation you came from", () => {
    useAppStore.getState().setCurrentConversation("code", { target: codeTarget, label: "修复登录" });
    useAppStore.getState().setMode("bot");
    useAppStore.getState().setCurrentConversation("bot", { target: { kind: "bot", botId: "g1" }, label: "Grok" });
    expect(useAppStore.getState().goBack()).toBe(true);
    expect(useAppStore.getState().returnTo).toMatchObject({ mode: "bot", label: "Grok" });
    expect(useAppStore.getState().goBack()).toBe(true);
    expect(useAppStore.getState().mode).toBe("bot");
  });

  it("goBack is a no-op without a return point (Ctrl+[ falls through)", () => {
    expect(useAppStore.getState().goBack()).toBe(false);
  });

  it("handoffToBot switches mode, keeps the return point, and parks the quote until Bot takes it", () => {
    useAppStore.getState().setCurrentConversation("code", { target: codeTarget, label: "修复登录" });
    useAppStore.getState().handoffToBot({ id: "h1", sourceLabel: "Code · 修复登录", text: "最后的回复" });
    const s = useAppStore.getState();
    expect(s.mode).toBe("bot");
    expect(s.returnTo?.target).toEqual(codeTarget);
    expect(s.takeHandoff()).toMatchObject({ text: "最后的回复" });
    expect(useAppStore.getState().pendingHandoff).toBeNull();
  });

  it("handoff text prefers the latest assistant reply, falls back to the thread title, and is capped", () => {
    expect(handoffText([{ type: "user", text: "q" }, { type: "assistant", text: "a1" }, { type: "assistant", text: "a2" }], "T")).toBe("a2");
    expect(handoffText([], "T")).toBe("Code 线程「T」");
    expect(handoffText([{ type: "assistant", text: "x".repeat(5000) }], "T").length).toBe(4001);
  });
});

describe("R6 thread list renders each thread once", () => {
  const props = {
    roles: [{ id: "coder", name: "Coder" }],
    projects: [{ id: "p1", name: "Proj", primaryRepo: "/p", repos: ["/p"], color: "", monogram: "P", scripts: [] }],
    activeThreadKey: null,
    onSelectThread: () => {}, onCloseThread: () => {}, onTogglePin: () => {}, onSnoozeThread: () => {},
    onCreateThread: async () => {}, onProjectCreated: () => {}, onRunScript: () => {},
    hasClosedThreads: false, onRestoreClosedThread: () => {},
  };
  const threads = [
    { key: "c/a", roleId: "c", sessionId: "a", projectId: "p1", title: "In project", updated: 3, running: false },
    { key: "c/b", roleId: "c", sessionId: "b", projectId: "p1", title: "Pinned one", updated: 2, running: false, pinned: true },
    { key: "c/c", roleId: "c", sessionId: "c", projectId: "gone", title: "Orphan", updated: 1, running: false },
    { key: "c/d", roleId: "c", sessionId: "d", title: "Loose", updated: 4, running: false },
  ];

  it("every key appears exactly once across 置顶 / project / 其他", () => {
    render(<ProjectSidebar {...props} threads={threads} />);
    for (const t of threads) expect(screen.getAllByText(t.title)).toHaveLength(1);
    const other = screen.getByText("其他").closest("section")!;
    expect(other).toHaveTextContent("Orphan");
    expect(other).toHaveTextContent("Loose");
  });

  it("project collapse is remembered across remounts, but never hides the active thread", () => {
    const { unmount } = render(<ProjectSidebar {...props} threads={threads} />);
    fireEvent.click(screen.getByRole("button", { name: /Proj/, expanded: true }));
    expect(screen.queryByText("In project")).toBeNull();
    unmount();
    render(<ProjectSidebar {...props} threads={threads} />);
    expect(screen.queryByText("In project")).toBeNull();
    cleanup();
    render(<ProjectSidebar {...props} threads={threads} activeThreadKey="c/a" />);
    expect(screen.getByText("In project")).toBeInTheDocument();
  });
});
