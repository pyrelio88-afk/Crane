import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../modes/agent/AgentWorkbench.tsx";
import type { TerminalOutputLine } from "../modes/agent/TerminalOutput.tsx";

vi.mock("../modes/agent/TerminalOutput.tsx", () => ({
  default: ({ lines }: { lines: TerminalOutputLine[] }) => <pre>{lines.map((line) => line.raw ?? line.text).join("")}</pre>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("deduplicates replayed terminal output and stops accepting commands after shell exit", async () => {
  const sources: FakeStream[] = [];
  class FakeStream {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    close = vi.fn();
    constructor() { sources.push(this); }
    send(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
  }
  vi.stubGlobal("EventSource", FakeStream);
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => Response.json(
    url === "/api/tickets" ? { ticket: "fixture" }
      : url.startsWith("/api/terminals?") ? { terminals: [{ id: "term", running: true }] }
        : url === "/api/ports" ? { ports: [] } : { ok: true },
  ));
  vi.stubGlobal("fetch", fetchMock);
  render(<AgentWorkbench embedded activeTab="terminal"
    thread={{ key: "r/s", title: "Test", roleId: "r", sessionId: "s", updated: 1, running: false }}
    onChangeTab={() => {}} onAddReviewComment={() => {}} />);
  await waitFor(() => expect(sources).toHaveLength(1));
  const terminal = sources[0];
  const firstLine = { seq: 1, text: "prompt", raw: "prompt> ", stream: "stdout" };
  act(() => {
    terminal.onopen?.();
    terminal.send({ type: "snapshot", lines: [firstLine], running: true });
    terminal.send({ type: "line", line: firstLine, running: true });
  });
  expect(await screen.findByText("prompt>")).toBeInTheDocument();
  const command = screen.getByRole("textbox", { name: "终端命令" });
  fireEvent.change(command, { target: { value: "echo QA" } });
  fireEvent.click(screen.getByRole("button", { name: "执行" }));
  await waitFor(() => expect(fetchMock.mock.calls.find(([url]) => url.endsWith("/input"))?.[1]?.body)
    .toBe(JSON.stringify({ data: "echo QA\n" })));
  act(() => terminal.send({ type: "line", running: false, line: { seq: 2, text: "exited", stream: "system" } }));
  expect(screen.getByText("此终端已退出")).toBeInTheDocument();
  expect(command).toBeDisabled();
  expect(screen.getByRole("button", { name: "新建终端" })).toBeEnabled();
});
