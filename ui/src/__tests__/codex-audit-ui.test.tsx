import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { applyThemeToDocument, loadSavedTheme, resolveEffectiveTheme } from "../lib/appearance.ts";
import { resolveBrandSpec } from "../lib/brand-resolver.ts";
import { useSheet } from "../components/ui/Sheet.ts";
import { useAppStore } from "../store/app-store.ts";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { BotWorkbench } from "../modes/bot/BotWorkbench.tsx";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { renderedEyes } from "./avatar-svg-geometry.ts";

describe("Codex Second Audit Regressions (UI)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("follows system OS theme in 3-state mode without poisoning localStorage", () => {
    let darkMatches = true;
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("prefers-color-scheme: dark") ? darkMatches : false,
        media: query,
        addEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
        removeEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => listeners.delete(fn),
      })),
    );

    expect(loadSavedTheme()).toBe("system");
    expect(resolveEffectiveTheme("system")).toBe("dark");
    applyThemeToDocument("system", { persist: false });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(localStorage.getItem("crane_ui_theme")).toBeNull();

    useAppStore.getState().setTheme("system", { persist: false });
    expect(useAppStore.getState().theme).toBe("system");
    expect(useAppStore.getState().resolvedTheme).toBe("dark");

    darkMatches = false;
    useAppStore.getState().syncSystemTheme();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(useAppStore.getState().theme).toBe("system");
    expect(useAppStore.getState().resolvedTheme).toBe("light");
  });

  it("opens reduced-motion drawers directly at final position without off-screen entry", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("prefers-reduced-motion: reduce"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })),
    );

    function DrawerHarness({ open }: { open: boolean }) {
      const ref = React.useRef<HTMLDivElement>(null);
      // R2b-1: the reversible mount lives in the Sheet primitive (a docked, non-modal pane here).
      const { mounted, openAttr, sheetProps } = useSheet({ open, modalWhen: "(max-width: 1px)", panelRef: ref, onClose: () => {} });
      expect(sheetProps).toEqual({});
      return mounted ? <div ref={ref} data-testid="drawer" data-open={openAttr} /> : null;
    }

    render(<DrawerHarness open={true} />);
    expect(screen.getByTestId("drawer")).toHaveAttribute("data-open", "true");
  });

  // R1-13: was the Canvas BotMotionAvatar (yaw/pitch data attrs = 0 while paused). The SVG avatar's resting frame
  // (`still`) carries no rotation anywhere: body and eyes share one fit transform and the eye pair is level.
  it("calibrates the CraneBotAvatar resting pose to 0 deg upright before motion starts", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: false,
      media: "",
      addEventListener: () => {},
      removeEventListener: () => {},
    })));
    const { container } = render(<CraneBotAvatar seed="rest-check" shape="square" size={30} still />);
    const host = container.querySelector(".crane-avatar") as HTMLElement;
    expect(host).toBeTruthy();
    expect(host.dataset.shape).toBe("square");
    expect(host.dataset.motion).toBe("none");
    expect((host.querySelector(".crane-avatar-wrap") as HTMLElement).style.transform).toBe("");
    const transforms = [...host.querySelectorAll("[transform]")].map((el) => el.getAttribute("transform") ?? "");
    expect(transforms.length).toBeGreaterThan(0);
    expect(transforms.filter((t) => /rotate/.test(t))).toEqual([]);
    const body = host.querySelector(".crane-avatar-body")?.getAttribute("transform");
    expect(host.querySelector(".crane-avatar-rig-front > g")?.getAttribute("transform")).toBe(body);
    const [left, right] = renderedEyes(host);
    expect(left.cy).toBe(right.cy);
    vi.unstubAllGlobals();
  });

  it("resolves official 7 platform icons accurately and keeps Dot independent from OpenAI", () => {
    const dot = resolveBrandSpec("dot");
    const openai = resolveBrandSpec("openai");
    expect(dot.key).toBe("chatgpt"); // icons: Dot runs on chatgpt.com → ChatGPT's official icon, still not the OpenAI vendor mark
    expect(dot.svgUrl).toBeTruthy();
    expect(openai.svgUrl).toBeTruthy();
    expect(dot.svgUrl).not.toBe(openai.svgUrl);

    expect(resolveBrandSpec("hark").key).toBe("hark");
    expect(resolveBrandSpec("muse").key).toBe("muse-color");
    expect(resolveBrandSpec("cue").key).toBe("cue-color");
    expect(resolveBrandSpec("hermes").key).toBe("hermes-color");
    expect(resolveBrandSpec("grok").key).toBe("grok-color");
    expect(resolveBrandSpec("antigravity-web").key).toBe("antigravity-color");

    // Arbitrary custom Bot name mentioning "dot" shouldn't hijack to OpenAI mark
    const custom = resolveBrandSpec("My Dots Companion");
    expect(custom.key).not.toBe("openai");
  });

  it("lists each thread once in ProjectSidebar: project threads under their project, the rest under '其他'", () => {
    render(
      <ProjectSidebar
        roles={[{ id: "coder", name: "Coder" }]}
        projects={[{ id: "p1", name: "CraneProj", primaryRepo: "/tmp/p1", repos: ["/tmp/p1"], color: "#2563eb", monogram: "C", scripts: [] }]}
        threads={[
          { key: "coder/s1", roleId: "coder", sessionId: "s1", projectId: "p1", title: "Project Alpha Thread", updated: 500, running: false, pendingApprovals: 0 },
          { key: "coder/s2", roleId: "coder", sessionId: "s2", title: "Standalone Beta", updated: 300, running: false, pendingApprovals: 0 },
        ]}
        activeThreadKey={null}
        onSelectThread={() => {}}
        onCloseThread={() => {}}
        onTogglePin={() => {}}
        onSnoozeThread={() => {}}
        onCreateThread={async () => {}}
        onProjectCreated={() => {}}
        onRunScript={() => {}}
        hasClosedThreads={false}
        onRestoreClosedThread={() => {}}
      />,
    );

    // R6: the original asserted the duplicate (project thread repeated under 最近); each thread now renders once.
    expect(screen.getAllByText("Project Alpha Thread")).toHaveLength(1);
    const otherSection = screen.getByText("其他").closest("section")!;
    expect(otherSection).toHaveTextContent("Standalone Beta");
    expect(otherSection).not.toHaveTextContent("Project Alpha Thread");
  });

  it("disambiguates duplicate-name Bots in BotRosterSidebar even when lastActivity exists, and hides dead reload button in web browser", () => {
    render(
      <BotRosterSidebar
        bots={[
          { id: "g1", kind: "platform", presetId: "grok", name: "Grok Bot", accountHandle: "@alice", lastActivity: "Done task A", transport: "webview", partition: "p1" },
          { id: "g2", kind: "platform", presetId: "grok", name: "Grok Bot", accountHandle: "@bob", lastActivity: "Done task B", transport: "webview", partition: "p2" },
        ]}
        presets={[]}
        rooms={[]}
        selection={null}
        onSelect={() => {}}
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByText("@alice")).toBeInTheDocument();
    expect(screen.getByText("@bob")).toBeInTheDocument();

    // Non-Electron (no onReloadWebview) renders zero no-op '重新登录 / 刷新' button
    render(
      <BotWorkbench
        activeBot={{ id: "g1", kind: "platform", presetId: "grok", name: "Grok Bot", url: "https://grok.com", transport: "webview", partition: "p1" }}
        activeRoom={null}
        mounts={[]}
        onMountsChanged={() => {}}
        onBotsChanged={() => {}}
        onQuoteToChat={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: /重新登录 \/ 刷新/ })).not.toBeInTheDocument();
    // R17.6 moved the browser hand-off into the inspector's 网页 tab.
    fireEvent.click(screen.getByRole("tab", { name: /网页/ }));
    expect(screen.getByRole("link", { name: "在系统浏览器打开" })).toHaveAttribute("href", expect.stringMatching(/^https:\/\/grok\.com\/?$/));
  });

  it("paginates 1000-entry RoomStage to 60 items initially, passes ?since= on SSE, and sends explicit mentionIds", async () => {
    const requestedUrls: string[] = [];
    const postBodies: any[] = [];
    const entries60 = Array.from({ length: 60 }, (_, i) => ({
      id: 941 + i,
      ts: 1000 + i,
      from: "user",
      text: `Msg ${941 + i}`,
    }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        requestedUrls.push(url);
        if (init?.method === "POST" && url.endsWith("/messages")) {
          postBodies.push(JSON.parse(String(init.body)));
          return { ok: true, text: async () => JSON.stringify({ entry: { id: 1001, ts: 2000, from: "user", text: "hi" }, targets: ["grok-1"] }) };
        }
        if (url.includes("/events?stream=0")) {
          return {
            ok: true,
            text: async () => JSON.stringify({ running: false, stopping: false, entries: entries60, hasMore: true, oldestId: 941, latestId: 1000, total: 1000 }),
          };
        }
        if (url.endsWith("/api/tickets")) {
          return { ok: true, text: async () => JSON.stringify({ ticket: "tk-1" }) };
        }
        return { ok: true, text: async () => JSON.stringify({ id: "r-long", title: "Long", members: ["grok-1"], created: 1, sessions: {} }) };
      }),
    );

    const sseUrls: string[] = [];
    class FakeEventSource {
      constructor(u: string) { sseUrls.push(u); }
      close() {}
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    render(
      <RoomStage
        room={{ id: "r-long", title: "Long", members: ["grok-1"], created: 1 }}
        bots={[{ id: "grok-1", kind: "platform", presetId: "grok", name: "Grok Bot", transport: "native", partition: "p1" }]}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
        onRefreshRoom={() => {}}
      />,
    );

    expect(await screen.findByText("Msg 1000")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "加载更早消息" })).toBeInTheDocument();
    expect(requestedUrls.some((u) => u.includes("limit=60"))).toBe(true);
    await waitFor(() => expect(sseUrls.length).toBeGreaterThan(0));
    expect(sseUrls[0]).toContain("since=1000");

    // @mention menu inserts @Grok Bot & submits mentionIds
    const box = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(box, { target: { value: "@" } });
    fireEvent.click(screen.getByRole("button", { name: "@Grok Bot" }));
    fireEvent.change(box, { target: { value: "@Grok Bot review this" } });
    fireEvent.click(screen.getByRole("button", { name: "发送房间消息" }));

    await waitFor(() => expect(postBodies.length).toBe(1));
    expect(postBodies[0].mentionIds).toEqual(["grok-1"]);
  });
});
