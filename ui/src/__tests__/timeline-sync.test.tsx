import { NavSlotsContext } from "../lib/nav-slots.ts";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { buildSidebar } from "../features/sidebar/model.ts";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApiError, connectTicketSSE, syncSessionTimeline } from "../lib/api.ts";
import { AgentModeWorkspace } from "../modes/agent/AgentModeWorkspace.tsx";
import { useAppStore } from "../store/app-store.ts";

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  emitOpen() {
    this.onopen?.(new Event("open"));
  }

  emitMessage(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  emitError() {
    this.onerror?.(new Event("error"));
  }

  close() {
    this.closed = true;
  }
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

function installDomMocks() {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
}

describe("syncSessionTimeline", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("performs multi-page catch-up across hasMore pages", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("since=0")) {
        return jsonResponse({
          running: true,
          epoch: "epoch-1",
          hasMore: true,
          events: [
            { id: 1, type: "user", text: "first" },
            { id: 2, type: "assistant", text: "second" },
          ],
        });
      }
      expect(url).toContain("since=2");
      expect(url).toContain("epoch=epoch-1");
      expect(url).toContain("limit=150");
      return jsonResponse({
        running: false,
        epoch: "epoch-1",
        hasMore: false,
        events: [{ id: 3, type: "done", text: "second", status: "done" }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const applied: Array<{ ids: number[]; cursor: { id: number; epoch?: string }; replace: boolean }> = [];
    const res = await syncSessionTimeline<{ id: number; type: string }>(
      "/api/roles/r/sessions/s",
      { id: 0 },
      (events, cursor, replace) => {
        applied.push({ ids: events.map((e) => e.id), cursor, replace });
      },
      new AbortController().signal,
    );

    expect(applied).toEqual([
      { ids: [1, 2], cursor: { id: 2, epoch: "epoch-1" }, replace: false },
      { ids: [3], cursor: { id: 3, epoch: "epoch-1" }, replace: false },
    ]);
    expect(res).toEqual({ cursor: { id: 3, epoch: "epoch-1" }, running: false });
  });

  it("resets cursor and marks replace=true on 409 cursor_reset", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      calls++;
      if (calls === 1) {
        expect(url).toContain("since=42");
        expect(url).toContain("epoch=stale-epoch");
        return jsonResponse({ error: "cursor_reset", lastEventId: 2 }, 409);
      }
      expect(url).toContain("since=0");
      expect(url).not.toContain("epoch=stale-epoch");
      return jsonResponse({
        running: false,
        epoch: "fresh-epoch",
        hasMore: false,
        events: [{ id: 1, type: "user", text: "reloaded" }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const applied: Array<{ ids: number[]; replace: boolean; epoch?: string }> = [];
    const res = await syncSessionTimeline<{ id: number }>(
      "/api/roles/r/sessions/s",
      { id: 42, epoch: "stale-epoch" },
      (events, cursor, replace) => {
        applied.push({ ids: events.map((e) => e.id), replace, epoch: cursor.epoch });
      },
      new AbortController().signal,
    );

    expect(applied).toEqual([{ ids: [1], replace: true, epoch: "fresh-epoch" }]);
    expect(res).toEqual({ cursor: { id: 1, epoch: "fresh-epoch" }, running: false });
  });

  it("rejects non-monotonic event IDs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          running: false,
          epoch: "e1",
          hasMore: false,
          events: [{ id: 5 }, { id: 5 }],
        }),
      ),
    );

    await expect(
      syncSessionTimeline("/api/roles/r/sessions/s", { id: 0 }, () => {}, new AbortController().signal),
    ).rejects.toThrow("Invalid session event order");
  });

  it("guards against zero-progress pages when hasMore is true", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          running: true,
          epoch: "e1",
          hasMore: true,
          events: [],
        }),
      ),
    );

    await expect(
      syncSessionTimeline("/api/roles/r/sessions/s", { id: 10, epoch: "e1" }, () => {}, new AbortController().signal),
    ).rejects.toThrow("Session event page made no progress");
  });

  it("propagates abort errors cleanly", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      }),
    );

    await expect(
      syncSessionTimeline("/api/roles/r/sessions/s", { id: 0 }, () => {}, controller.signal),
    ).rejects.toThrow();
  });

  it("throws ApiError on repeated 409 after reset", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "cursor_reset", lastEventId: 0 }, 409)));
    await expect(
      syncSessionTimeline("/api/roles/r/sessions/s", { id: 5, epoch: "old" }, () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(ApiError);
  });
});

describe("connectTicketSSE", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reconnects immediately on visibilitychange=visible and online when in reconnect timer, and cleans up listeners", async () => {
    let tickets = 0;
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ticket: `t-${++tickets}` })));
    const statuses: string[] = [];
    let visibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    const addDocSpy = vi.spyOn(document, "addEventListener");
    const remDocSpy = vi.spyOn(document, "removeEventListener");
    const addWinSpy = vi.spyOn(window, "addEventListener");
    const remWinSpy = vi.spyOn(window, "removeEventListener");

    const dispose = connectTicketSSE("/api/events", () => {}, (s) => statuses.push(s));
    await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(1));

    // Grow backoff past 1000ms via two disconnects
    MockEventSource.instances[0].emitError();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(2));
    MockEventSource.instances[1].emitError();
    // Now sitting in a 1600ms reconnect timer. Hidden visibilitychange must not reconnect.
    document.dispatchEvent(new Event("visibilitychange"));
    expect(MockEventSource.instances).toHaveLength(2);

    // Returning visible triggers immediate reconnect without waiting 1600ms
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(3));

    // Backoff was reset to 1000ms: another failure followed by online also reconnects immediately
    MockEventSource.instances[2].emitError();
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(4));

    // When open (not sitting in a reconnect timer), online/visibilitychange do not tear down or duplicate
    MockEventSource.instances[3].emitOpen();
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(MockEventSource.instances).toHaveLength(4);
    expect(statuses).toContain("open");

    dispose();
    const docVisAdded = addDocSpy.mock.calls.find(([t]) => t === "visibilitychange")?.[1];
    const docVisRemoved = remDocSpy.mock.calls.find(([t]) => t === "visibilitychange")?.[1];
    const winOnlineAdded = addWinSpy.mock.calls.find(([t]) => t === "online")?.[1];
    const winOnlineRemoved = remWinSpy.mock.calls.find(([t]) => t === "online")?.[1];
    expect(docVisAdded).toBeDefined();
    expect(docVisRemoved).toBe(docVisAdded);
    expect(winOnlineAdded).toBeDefined();
    expect(winOnlineRemoved).toBe(winOnlineAdded);

    // Firing events after dispose does nothing
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(MockEventSource.instances).toHaveLength(4);
  });
});

describe("AgentModeWorkspace timeline sync & fallback", () => {
  beforeEach(() => {
    localStorage.clear();
    installDomMocks();
    MockEventSource.instances = [];
    useAppStore.setState({
      mode: "code",
      navigationOpen: false,
      sideOpen: true,
      workbenchOpen: false,
      workspaceRevision: 0,
      pendingNavigation: null,
      approvals: [],
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps repo-only and ambiguous default bindings in Recent without losing worktree metadata", async () => {
    vi.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    const threads = ["standalone", "legacy", "filed"].map(sessionId => ({ roleId: "coder", sessionId, title: sessionId }));
    const bindings = threads.map(({ sessionId }, i) => ({
      threadKey: "coder/" + sessionId, projectId: "default", projectScope: ["repo-v1", undefined, "project-v1"][i],
      mode: "worktree", worktreePath: "/workspace/" + sessionId, repoPath: "/repo",
    }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/projects") return jsonResponse({ projects: [{ id: "default", name: "Actual project" }] });
      if (url === "/api/roles") return jsonResponse([{ id: "coder", name: "Coder" }]);
      if (url === "/api/worktrees") return jsonResponse({ bindings });
      if (url === "/api/threads") return jsonResponse(threads);
      if (url === "/api/tickets") return jsonResponse({ ticket: "test-ticket" });
      if (url.includes("/events")) return jsonResponse({ running: false, epoch: "test-epoch", hasMore: false, events: [] });
      return jsonResponse({});
    }));
    render(<NavSlotsContext.Provider value={{ code: null, bot: null, search: "" }}><AgentModeWorkspace /></NavSlotsContext.Provider>);
    await waitFor(() => expect(useSidebarSources.getState().code?.threads).toHaveLength(3));
    const source = useSidebarSources.getState().code!;
    const rows = buildSidebar({ ...source, bots: [], rooms: [], now: 0 });
    expect(rows.projects[0].entries.map(row => row.id)).toEqual(["coder/filed"]);
    expect(rows.recents.map(row => row.id).sort()).toEqual(["coder/legacy", "coder/standalone"]);
    expect(source.threads.find(row => row.sessionId === "standalone")?.worktree).toEqual(bindings[0]);
  });

  it("toggles the selected Code terminal with Ctrl+J and Ctrl+Backquote only while Code is active", async () => {
    vi.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    const fetcher = vi.fn(async (url: string) => {
      if (url === "/api/projects") return jsonResponse({ projects: [] });
      if (url === "/api/roles") return jsonResponse([{ id: "coder", name: "Coder" }]);
      if (url === "/api/worktrees") return jsonResponse({ bindings: [] });
      if (url === "/api/threads") return jsonResponse([{ roleId: "coder", sessionId: "s1", title: "快捷键测试" }]);
      if (url === "/api/tickets") return jsonResponse({ ticket: "test-ticket" });
      if (url.startsWith("/api/terminals?")) return jsonResponse({ terminals: [{ id: "test-terminal", running: false }] });
      if (url.includes("/sessions/s1/events")) return jsonResponse({ running: false, epoch: "test-epoch", hasMore: false, events: [] });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetcher);
    // The shortcut works from the first frame the 终端 button is on screen: the key handler for the newly selected
    // thread is in place by the same commit, not one scheduler task later (that gap is what made this test flaky).
    let firstPress: boolean | undefined;
    const mo = new MutationObserver(() => {
      if (firstPress !== undefined || !document.querySelector('button[aria-label="终端"]')) return;
      const probe = new KeyboardEvent("keydown", { ctrlKey: true, code: "KeyJ", key: "j", repeat: true, cancelable: true });
      window.dispatchEvent(probe); // repeat: claimed (preventDefault) but does not toggle
      firstPress = probe.defaultPrevented;
      mo.disconnect();
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true });
    render(<AgentModeWorkspace />);

    const terminal = await screen.findByRole("button", { name: "终端" });
    expect(firstPress).toBe(true);
    expect(terminal).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(window, { ctrlKey: true, code: "KeyJ", key: "о" });
    expect(terminal).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("complementary", { name: "线程终端" })).toBeInTheDocument();
    await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url === "/api/terminals?threadKey=coder%2Fs1")).toBe(true));
    fireEvent.keyDown(window, { ctrlKey: true, code: "KeyJ", key: "о", repeat: true });
    expect(terminal).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote", key: "Dead" });
    expect(terminal).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("complementary", { name: "线程终端" })).toBeNull();

    act(() => useAppStore.setState({ mode: "bot" }));
    fireEvent.keyDown(window, { ctrlKey: true, code: "KeyJ", key: "j" });
    fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote", key: "`" });
    expect(terminal).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("complementary", { name: "线程终端" })).toBeNull();
  });

  it("shows disconnect banner on SSE loss, clears it on session_state, and replaces transcript on cursor_reset", async () => {
    vi.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    let syncPhase: "initial" | "reset_409" | "after_reset" = "initial";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/projects") return jsonResponse({ projects: [] });
        if (url === "/api/roles") return jsonResponse([{ id: "coder", name: "Coder" }]);
        if (url === "/api/worktrees") return jsonResponse({ bindings: [] });
        if (url === "/api/threads") {
          return jsonResponse([
            { kind: "dm", roleId: "coder", sessionId: "s1", title: "Timeline Thread", updated: 100, running: false },
          ]);
        }
        if (url === "/api/tickets") return jsonResponse({ ticket: "tk-1" });
        if (url.includes("/switch-runtime")) return jsonResponse({ roleId: "coder", sessionId: "s1", runtime: "agent", canSteer: false });
        if (url.includes("/queue")) return jsonResponse({ count: 0, items: [] });
        if (url.includes("/state")) return jsonResponse({});
        if (url.includes("/status")) return jsonResponse({ git: false, branch: "", ahead: 0, behind: 0, clean: true, entries: [] });
        if (url.includes("/diff")) return jsonResponse({ rawDiff: "", files: [] });
        if (url.includes("/role-cards")) return jsonResponse({ cards: [] });
        if (url.includes("/api/roles/coder/sessions/s1/events")) {
          if (syncPhase === "initial") {
            return jsonResponse({
              running: false,
              epoch: "epoch-a",
              hasMore: false,
              events: [
                { id: 1, type: "user", text: "old prompt" },
                { id: 2, type: "assistant", text: "old answer" },
              ],
            });
          }
          if (syncPhase === "reset_409") {
            syncPhase = "after_reset";
            return jsonResponse({ error: "cursor_reset", lastEventId: 1 }, 409);
          }
          return jsonResponse({
            running: false,
            epoch: "epoch-b",
            hasMore: false,
            events: [
              { id: 1, type: "user", text: "fresh prompt" },
              { id: 2, type: "assistant", text: "fresh answer" },
            ],
          });
        }
        return jsonResponse({});
      }),
    );

    render(<AgentModeWorkspace />);

    await screen.findByText("old prompt");
    expect(screen.getByText("old answer")).toBeInTheDocument();
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));

    act(() => {
      MockEventSource.instances[0].emitOpen();
      MockEventSource.instances[0].emitMessage({ type: "session_state", running: false });
    });

    // Simulate connection loss -> banner appears
    syncPhase = "reset_409";
    act(() => {
      MockEventSource.instances[0].emitError();
    });
    expect(await screen.findByRole("status")).toHaveTextContent("连接中断，正在重新同步会话…");

    // Trigger immediate reconnect via online event
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(2));
    await screen.findByText("fresh prompt");
    expect(screen.getByText("fresh answer")).toBeInTheDocument();
    expect(screen.queryByText("old prompt")).not.toBeInTheDocument();

    // Banner remains until session_state confirms stream is healthy
    expect(screen.getByRole("status")).toHaveTextContent("连接中断，正在重新同步会话…");
    act(() => {
      MockEventSource.instances[1].emitOpen();
      MockEventSource.instances[1].emitMessage({ type: "session_state", running: false });
    });
    await waitFor(() => expect(screen.queryByText("连接中断，正在重新同步会话…")).not.toBeInTheDocument());
  });

  it("uses syncSessionTimeline in send() fallback when EventSource is undefined", async () => {
    vi.stubGlobal("EventSource", undefined);
    const eventFetchUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/projects") return jsonResponse({ projects: [] });
        if (url === "/api/roles") return jsonResponse([{ id: "coder", name: "Coder" }]);
        if (url === "/api/worktrees") return jsonResponse({ bindings: [] });
        if (url === "/api/threads") {
          return jsonResponse([
            { kind: "dm", roleId: "coder", sessionId: "s1", title: "Fallback Thread", updated: 100, running: false },
          ]);
        }
        if (url.includes("/switch-runtime")) return jsonResponse({ roleId: "coder", sessionId: "s1", runtime: "agent", canSteer: false });
        if (url.includes("/queue")) return jsonResponse({ count: 0, items: [] });
        if (url.includes("/state")) return jsonResponse({});
        if (url.includes("/status")) return jsonResponse({ git: false, branch: "", ahead: 0, behind: 0, clean: true, entries: [] });
        if (url.includes("/diff")) return jsonResponse({ rawDiff: "", files: [] });
        if (url.includes("/role-cards")) return jsonResponse({ cards: [] });
        if (url === "/api/roles/coder/sessions/s1/messages" && init?.method === "POST") {
          const enc = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: 1, type: "user", text: "hi fallback" })}\n\n`));
              controller.close();
            },
          });
          return { ok: true, status: 200, body: stream };
        }
        if (url.includes("/api/roles/coder/sessions/s1/events")) {
          eventFetchUrls.push(url);
          if (eventFetchUrls.length === 1) {
            return jsonResponse({ running: false, epoch: "ep-fallback", hasMore: false, events: [] });
          }
          return jsonResponse({
            running: false,
            epoch: "ep-fallback",
            hasMore: false,
            events: [{ id: 2, type: "assistant", text: "synced reply" }],
          });
        }
        return jsonResponse({});
      }),
    );

    render(<AgentModeWorkspace />);
    const textarea = await screen.findByRole("textbox", { name: "开发指令" });
    await waitFor(() => expect(eventFetchUrls).toHaveLength(1));

    fireEvent.change(textarea, { target: { value: "hi fallback" } });
    fireEvent.click(screen.getByRole("button", { name: /发送/ }));

    await screen.findByText("synced reply");
    expect(eventFetchUrls).toHaveLength(2);
    expect(eventFetchUrls[1]).toContain("stream=0");
    expect(eventFetchUrls[1]).toContain("since=1");
    expect(eventFetchUrls[1]).toContain("limit=150");
    expect(eventFetchUrls[1]).toContain("epoch=ep-fallback");
  });
});
