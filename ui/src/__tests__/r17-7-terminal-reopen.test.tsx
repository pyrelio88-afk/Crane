import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../modes/agent/AgentWorkbench.tsx";
import { CodeSidePanel, readTabState, requestOpenTool, tabOps, type TabState } from "../modes/agent/CodeChrome.tsx";
import { useAppStore } from "../store/app-store.ts";
import type { TerminalOutputLine } from "../modes/agent/TerminalOutput.tsx";

// Mirrors xterm's append-only write path (seq-gated, never rewinds) so a parent that hands a freshly
// keyed terminal another terminal's buffer is caught exactly as it shows up in the real UI.
vi.mock("../modes/agent/TerminalOutput.tsx", () => ({
  default: function AppendOnly({ lines }: { lines: TerminalOutputLine[] }) {
    const state = React.useRef({ seq: 0, text: "" });
    for (const line of lines) if (line.seq > state.current.seq) { state.current.seq = line.seq; state.current.text += line.raw ?? line.text; }
    return <pre>{state.current.text}</pre>;
  },
}));

const thread = { key: "r/s", title: "Test", roleId: "r", sessionId: "s", updated: 1, running: false } as any;

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("R17.7 terminal close → reopen", () => {
  it("tabOps: closing the terminal then opening it again creates a fresh tab (no ghost reuse)", () => {
    let n = 0;
    const id = () => `n${++n}`;
    let s: TabState = { tabs: [{ id: "t-diff", kind: "diff" }, { id: "t-terminal", kind: "terminal" }], active: "t-terminal" };
    s = tabOps.close(s, "t-terminal");
    expect(s.tabs.some((t) => t.kind === "terminal")).toBe(false);
    s = tabOps.open(s, "terminal", id);
    expect(s.tabs.filter((t) => t.kind === "terminal")).toEqual([{ id: "n1", kind: "terminal" }]);
    expect(s.active).toBe("n1");
    // opening again focuses the same tab instead of duplicating
    s = tabOps.open({ ...s, active: "details" }, "terminal", id);
    expect(s.tabs.filter((t) => t.kind === "terminal")).toHaveLength(1);
    expect(s.active).toBe("n1");
    // close others / close right, then reopen
    s = tabOps.closeOthers(s, "t-diff");
    s = tabOps.open(s, "terminal", id);
    expect(s.tabs.map((t) => t.kind)).toEqual(["diff", "terminal"]);
    s = tabOps.closeRight(s, "t-diff");
    s = tabOps.open(s, "terminal", id);
    expect(s.tabs.map((t) => t.kind)).toEqual(["diff", "terminal"]);
  });

  it("restores a corrupt persisted layout without stale active ids or duplicate tab ids", () => {
    localStorage.setItem("crane_code_tooltabs_v1", JSON.stringify({
      tabs: [{ id: "a", kind: "terminal" }, { id: "a", kind: "terminal" }, { id: "b", kind: "gone" }, null], active: "closed-id",
    }));
    expect(readTabState()).toEqual({ tabs: [{ id: "a", kind: "terminal" }], active: "details" });
  });

  it("opens a tool requested while the right pane is closed (layout is persisted before the pane mounts)", async () => {
    localStorage.setItem("crane_code_tooltabs_v1", JSON.stringify({ tabs: [{ id: "t-diff", kind: "diff" }], active: "details" }));
    useAppStore.setState({ workbenchOpen: false });
    requestOpenTool("terminal");
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    const saved = readTabState();
    const term = saved.tabs.find((t) => t.kind === "terminal");
    expect(term).toBeTruthy();
    expect(saved.active).toBe(term!.id);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.startsWith("/api/terminals?") ? { terminals: [{ id: "live", running: true }] } : {})));
    vi.stubGlobal("EventSource", class { close() {} });
    render(<CodeSidePanel thread={thread} events={[]} running={false} onAddReviewComment={() => {}} />);
    const tabs = screen.getByRole("tablist", { name: "会话工具" });
    expect(within(tabs).getByRole("tab", { name: "终端" })).toHaveAttribute("aria-selected", "true");
  });

  it("closing the terminal tab and adding it from + gives one usable terminal tab", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.startsWith("/api/terminals?") ? { terminals: [{ id: "live", running: true }] } : {})));
    vi.stubGlobal("EventSource", class { close() {} });
    render(<CodeSidePanel thread={thread} events={[]} running={false} onAddReviewComment={() => {}} />);
    const tabs = screen.getByRole("tablist", { name: "会话工具" });
    fireEvent.click(screen.getByRole("button", { name: "关闭 终端" }));
    expect(within(tabs).queryByRole("tab", { name: "终端" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开工具" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /终端/ }));
    expect(within(tabs).getAllByRole("tab", { name: "终端" })).toHaveLength(1);
    expect(within(tabs).getByRole("tab", { name: "终端" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "终端命令" })).toBeInTheDocument());
  });

  it("reopening never re-attaches to an exited shell: it creates a new live terminal", async () => {
    localStorage.setItem("crane_code_active_terms", JSON.stringify({ "r/s": "dead" }));
    const created: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/terminals?")) return Response.json({ terminals: [{ id: "dead", running: false }] });
      if (url === "/api/terminals" && init?.method === "POST") { created.push(String(init.body)); return Response.json({ id: "fresh", running: true }); }
      if (url === "/api/tickets") return Response.json({ ticket: "x" });
      return Response.json({ ports: [] });
    }));
    vi.stubGlobal("EventSource", class { close() {} });
    render(<AgentWorkbench embedded activeTab="terminal" thread={thread} onChangeTab={() => {}} onAddReviewComment={() => {}} />);
    await waitFor(() => expect(created).toHaveLength(1));
    // Round 5: the reopen asks Core for a fresh id so a deterministic per-thread id can never resolve to the exited shell.
    expect(JSON.parse(created[0]).id).toMatch(/^term-/);
    await waitFor(() => expect(JSON.parse(localStorage.getItem("crane_code_active_terms")!)["r/s"]).toBe("fresh"));
  });
  it("round 5b: after exit → reopen, the exited chip says 已退出, shows only its own output, and can be closed", async () => {
    // Core keeps the exited shell for its scrollback; the reopen made a fresh live one.
    localStorage.setItem("crane_code_active_terms", JSON.stringify({ "r/s": "fresh" }));
    const buffers: Record<string, { running: boolean; text: string }> = {
      dead: { running: false, text: "MARK_A_OLD\r\n" },
      fresh: { running: true, text: "MARK_B_NEW\r\nls-output\r\n" },
    };
    const deleted: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/terminals?")) return Response.json({ terminals: [{ id: "dead", running: false }, { id: "fresh", running: true }] });
      if (url === "/api/tickets") return Response.json({ ticket: "x" });
      if (init?.method === "DELETE") { deleted.push(url); return Response.json({ ok: true }); }
      return Response.json({ ports: [] });
    }));
    vi.stubGlobal("EventSource", class {
      onopen: (() => void) | null = null;
      onmessage: ((m: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      constructor(url: string) {
        const id = decodeURIComponent(/\/api\/terminals\/([^/]+)\/events/.exec(url)![1]);
        const b = buffers[id];
        setTimeout(() => {
          if (this.closed) return;
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: "snapshot", running: b.running, lines: [{ seq: 1, stream: "stdout", text: b.text, raw: b.text }] }) });
        }, 0);
      }
      close() { this.closed = true; }
    });
    render(<AgentWorkbench embedded activeTab="terminal" thread={thread} onChangeTab={() => {}} onAddReviewComment={() => {}} />);
    await waitFor(() => expect(document.body.textContent).toContain("MARK_B_NEW"));
    const oldChip = await screen.findByRole("button", { name: /^终端 1/ });
    expect(oldChip.textContent).toContain("已退出");
    expect(screen.getByRole("button", { name: "终端 2" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(oldChip);
    await waitFor(() => expect(document.body.textContent).toContain("MARK_A_OLD"));
    expect(document.body.textContent).not.toContain("MARK_B_NEW");
    expect(document.body.textContent).not.toContain("ls-output");
    expect(screen.getByText("此终端已退出")).toBeInTheDocument();
    // back to the live one: only its own output again
    fireEvent.click(screen.getByRole("button", { name: "终端 2" }));
    await waitFor(() => expect(document.body.textContent).toContain("MARK_B_NEW"));
    expect(document.body.textContent).not.toContain("MARK_A_OLD");
    // the exited chip closes for good (DELETE) and the strip collapses to the live shell
    fireEvent.click(screen.getByRole("button", { name: "丢弃已退出的终端 1" }));
    await waitFor(() => expect(deleted).toEqual(["/api/terminals/dead"]));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^终端 1/ })).toBeNull());
    expect(screen.getByRole("textbox", { name: "终端命令" })).not.toBeDisabled();
  });
});
