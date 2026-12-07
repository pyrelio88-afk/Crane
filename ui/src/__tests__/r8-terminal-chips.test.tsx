import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../modes/agent/AgentWorkbench.tsx";
import { pruneExitedTerminals } from "../lib/terminal-chips.ts";

vi.mock("../modes/agent/TerminalOutput.tsx", () => ({ default: () => <pre /> }));

const thread = { key: "r/s", title: "Test", roleId: "r", sessionId: "s", updated: 1, running: false } as any;
beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("R17.7 r8 · exited terminal chips", () => {
  it("keeps at most the latest exited terminal once a live one replaces it", () => {
    const list = [{ id: "a", running: false }, { id: "b", running: false }, { id: "c", running: true }];
    expect(pruneExitedTerminals(list)).toEqual({ kept: [{ id: "b", running: false }, { id: "c", running: true }], dropped: ["a"] });
    // nothing replaced them yet: keep everything (scrollback stays reachable)
    const allDead = [{ id: "a", running: false }, { id: "b", running: false }];
    expect(pruneExitedTerminals(allDead)).toEqual({ kept: allDead, dropped: [] });
    expect(pruneExitedTerminals([{ id: "x", running: true }]).dropped).toEqual([]);
  });

  it("exit → reopen twice: the strip shows the latest exited chip (labelled) + the live one; the older exited shell is discarded in Core", async () => {
    const deleted: string[] = [];
    let created = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/terminals?")) return Response.json({ terminals: [{ id: "dead-1", running: false }, { id: "dead-2", running: false }] });
      if (url === "/api/terminals" && init?.method === "POST") { created += 1; return Response.json({ id: "fresh", running: true }); }
      if (init?.method === "DELETE") { deleted.push(url); return Response.json({ ok: true }); }
      if (url === "/api/tickets") return Response.json({ ticket: "x" });
      return Response.json({ ports: [] });
    }));
    vi.stubGlobal("EventSource", class { close() {} });
    render(<AgentWorkbench embedded activeTab="terminal" thread={thread} onChangeTab={() => {}} onAddReviewComment={() => {}} />);
    await waitFor(() => expect(created).toBe(1));
    await waitFor(() => expect(deleted).toEqual(["/api/terminals/dead-1"]));
    const chips = await waitFor(() => {
      const c = [...document.querySelectorAll("[data-terminal-chip]")].map((e) => e.getAttribute("data-terminal-chip"));
      expect(c).toEqual(["dead-2", "fresh"]);
      return c;
    });
    expect(chips).toHaveLength(2);
    // R17.7 round 9: labels are stable ids, not positions — dead-1 was 终端 1, so dead-2 stays 终端 2 and the new shell is 终端 3.
    const exited = screen.getByRole("button", { name: /^终端 2/ });
    expect(exited.textContent).toContain("已退出");
    expect(screen.getByRole("button", { name: "终端 3" })).toHaveAttribute("aria-pressed", "true");
  });
});

describe("R17.7 round 9 · stable terminal numbers", async () => {
  const { stableTerminalNumbers } = await import("../lib/terminal-chips.ts");
  it("keeps each shell's first number across discards and reloads, never reusing one", () => {
    expect(stableTerminalNumbers("t", ["a", "b"])).toEqual({ a: 1, b: 2 });
    expect(stableTerminalNumbers("t", ["b", "c"], true)).toEqual({ b: 2, c: 3 });
    expect(stableTerminalNumbers("t", ["b", "c", "a2"])).toEqual({ b: 2, c: 3, a2: 4 });
    expect(stableTerminalNumbers("other", ["x"])).toEqual({ x: 1 });
    expect(stableTerminalNumbers("t", ["c"], true)).toEqual({ c: 3 });
  });
});
