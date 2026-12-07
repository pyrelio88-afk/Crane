import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentThreadView, type SessionEventRecord } from "../modes/agent/AgentThreadView.tsx";
import { THREAD_WINDOW, windowStart } from "../modes/agent/thread-window.ts";

// UX batch 1 · 长对话流畅度：长线程只挂载最新 THREAD_WINDOW 行，更早的按页加载；定位到旧消息时自动放宽窗口。
const thread = (key: string) => ({ key, roleId: "coder", sessionId: key, title: "长线程", updated: 1, running: false }) as never;
const many = (n: number): SessionEventRecord[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, type: "user", turn: i + 1, text: `第 ${i + 1} 条` }));
const bubbles = () => document.querySelectorAll(".crane-user-bubble").length;

beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => Response.json({ checkpoints: [] }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("windowStart", () => {
  it("keeps the newest rows", () => {
    expect(windowStart(10, 150)).toBe(0);
    expect(windowStart(400, 150)).toBe(250);
  });
});

describe("AgentThreadView long-thread window", () => {
  it("mounts only the newest rows and pages older ones in", () => {
    render(<AgentThreadView thread={thread("coder/a")} events={many(400)} running={false} />);
    expect(THREAD_WINDOW).toBe(150);
    expect(bubbles()).toBe(150);
    expect(screen.getByText("第 400 条")).toBeInTheDocument();
    expect(screen.queryByText("第 250 条")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "显示更早的 250 条" }));
    expect(bubbles()).toBe(300);
    fireEvent.click(screen.getByRole("button", { name: "显示更早的 100 条" }));
    expect(bubbles()).toBe(400);
    expect(screen.queryByRole("button", { name: /显示更早的/ })).toBeNull();
  });

  it("a short thread has no paging button", () => {
    render(<AgentThreadView thread={thread("coder/b")} events={many(20)} running={false} />);
    expect(bubbles()).toBe(20);
    expect(screen.queryByRole("button", { name: /显示更早的/ })).toBeNull();
  });

  it("locating an old event draws it, and it stays drawn after the locate is done", () => {
    const events = many(400);
    const { rerender } = render(<AgentThreadView thread={thread("coder/c")} events={events} running={false} locateEventId={10} />);
    expect(document.querySelector('[data-event-id="10"]')).not.toBeNull();
    rerender(<AgentThreadView thread={thread("coder/c")} events={events} running={false} locateEventId={null} />);
    expect(document.querySelector('[data-event-id="10"]')).not.toBeNull();
  });

  it("another thread starts from the default window again", () => {
    const { rerender } = render(<AgentThreadView thread={thread("coder/d")} events={many(400)} running={false} />);
    fireEvent.click(screen.getByRole("button", { name: "显示更早的 250 条" }));
    expect(bubbles()).toBe(300);
    rerender(<AgentThreadView thread={thread("coder/e")} events={many(400)} running={false} />);
    expect(bubbles()).toBe(150);
  });
});
