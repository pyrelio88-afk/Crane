import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StreamStore } from "../stream/stream-store.ts";
import { StreamingMessage, useDeterministicScroll } from "../stream/StreamingMessage.tsx";
import { saveScrollPosition, getSavedScrollPosition } from "../lib/scroll-memory.ts";
import { normalizeSearchHit } from "../lib/navigation.ts";
import { useSheet } from "../components/ui/Sheet.ts";
import { useAppStore } from "../store/app-store.ts";
import { ComposerApprovalDeck } from "../components/ComposerApprovalDeck.tsx";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { BotPoolModal } from "../components/BotPoolModal.tsx";
import { PluginStoreModal } from "../components/PluginStoreModal.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { ResizablePane } from "../components/ResizablePane.tsx";
import { CommandPaletteModal, SettingsModal } from "../components/FlowDownKit.tsx";
import { ConfirmActionButton } from "../components/InlineFeedback.tsx";
import { ExecutionPicker } from "../modes/agent/ExecutionPicker.tsx";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";

describe("FlowDown StreamStore & StreamingMessage", () => {
  it("batches rapid token bursts in single flush and freezes completed blocks", () => {
    const store = new StreamStore();
    for (let i = 0; i < 60; i++) {
      store.pushDelta("t1", "text", i === 20 ? "\n\n```ts\nconst x = 1;\n```\n\n" : `tok${i} `);
    }
    store.flushNow();
    const snap = store.getSnapshot("t1");
    expect(snap.revision).toBe(1);
    const frozenCount = snap.blocks.filter((b) => b.frozen).length;
    expect(frozenCount).toBeGreaterThanOrEqual(2);
    const codeBlock = snap.blocks.find((b) => b.type === "code");
    expect(codeBlock?.lang).toBe("ts");
    expect(codeBlock?.frozen).toBe(true);
  });

  it("renders code fences with copy button and fixed-layout tables without flicker", () => {
    render(
      <StreamingMessage
        turnId="static-1"
        staticText={`# 标题\n\n\`\`\`js\nconsole.log(42);\n\`\`\`\n\n| ColA | ColB |\n| --- | --- |\n| v1 | v2 |`}
      />,
    );
    expect(
      screen.getByText((_, node) => node?.tagName === "DIV" && node.textContent === "console.log(42);"),
    ).toBeInTheDocument();
    expect(screen.getByText("42")).toHaveClass("text-[var(--code-number)]");
    expect(screen.getByRole("button", { name: "复制代码" })).toBeInTheDocument();
    expect(screen.getByText("ColA")).toBeInTheDocument();
    expect(screen.getByText("v2")).toBeInTheDocument();
  });
});

describe("Global Store, Dual-Mode TopBar & Overlay Tracking", () => {
  beforeEach(() => {
    useAppStore.setState({
      mode: "code",
      quotaOpen: false,
      pluginsOpen: false,
      paletteOpen: false,
      settingsOpen: false,
      evalOpen: false,
      openOverlayCount: 0,
      approvals: [],
      instances: [],
      quotas: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // RB2 (replaces "switches between Code and Bot from the checked mode menu"): there is no mode menu;
  // selecting an object sets the derived mode, and both pools open from anywhere.
  it("has no mode switcher; selecting an object derives the stage and both pools open from either", () => {
    render(<TopBar sseStatus="open" />);
    expect(screen.queryByRole("button", { name: /切换工作台/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
    act(() => useAppStore.getState().openConversation({ kind: "bot", botId: "b1" }));
    expect(useAppStore.getState().mode).toBe("bot");
    act(() => useAppStore.getState().openConversation({ kind: "code", roleId: "coder", sessionId: "s1" }));
    expect(useAppStore.getState().mode).toBe("code");

    act(() => {
      useAppStore.getState().setModal("quotaOpen", true);
      useAppStore.getState().setModal("botPoolOpen", true);
      useAppStore.getState().setModal("pluginsOpen", true);
      useAppStore.getState().setModal("pluginsOpen", true); // idempotent
    });
    expect(useAppStore.getState().openOverlayCount).toBe(3);

    act(() => {
      useAppStore.getState().setModal("quotaOpen", false);
      useAppStore.getState().setModal("botPoolOpen", false);
      useAppStore.getState().setModal("pluginsOpen", false);
    });
    expect(useAppStore.getState().openOverlayCount).toBe(0);
  });

  // RB2b M1: the pool dialogs render from any selection (not just their store flags), and never pop stale.
  it("renders the Bot pool dialog with a thread selected and the Code pool dialog with a Bot selected", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const out = url.includes("/provider-instances") ? { instances: [] }
        : url.includes("/quotas/unified") ? { at: 0, summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 }, bars: [] }
        : url.includes("/subagent-routing") ? { mode: "idle-first", poolTags: [] }
        : url.includes("/api/bot-accounts") ? { accounts: [], summary: { totalAccounts: 0, signedIn: 0, withProxy: 0, platforms: [] }, platforms: [] }
        : url.includes("/pool") ? { providers: [], presets: [] }
        : { enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] };
      return { ok: true, status: 200, text: async () => JSON.stringify(out), json: async () => out };
    }));
    useAppStore.setState({ botPoolOpen: false });
    render(<><QuotaConsoleModal /><BotPoolModal /></>);
    act(() => useAppStore.getState().openConversation({ kind: "code", roleId: "coder", sessionId: "s1" }));
    act(() => useAppStore.getState().setModal("botPoolOpen", true));
    expect(screen.getByTestId("bot-pool")).toBeInTheDocument();
    act(() => useAppStore.getState().setModal("botPoolOpen", false));
    act(() => useAppStore.getState().openConversation({ kind: "bot", botId: "b1" }));
    expect(useAppStore.getState().botPoolOpen).toBe(false);
    act(() => useAppStore.getState().setModal("quotaOpen", true));
    expect(screen.getByText(/Code 算力舱与额度 \(Ctrl\+U\)/)).toBeInTheDocument();
    act(() => useAppStore.getState().setModal("quotaOpen", false));
    vi.unstubAllGlobals();
  });

  it("renders ComposerApprovalDeck in-place and posts approval decision", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ ok: true }),
    });
    vi.stubGlobal("fetch", fetchMock);

    useAppStore.setState({
      approvals: [
        {
          requestId: "req-42",
          roleId: "coder",
          sessionId: "s1",
          call: { id: "c1", name: "bash", args: { command: "npm test" } },
          risk: "exec",
          reason: "needs test execution",
          modelReason: "运行单元测试以验证补丁",
        },
      ],
    });

    render(<ComposerApprovalDeck />);
    expect(screen.getByText("bash")).toBeInTheDocument();
    expect(screen.getByText("运行单元测试以验证补丁")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /允许一次/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/approvals/req-42");
    expect(useAppStore.getState().approvals).toHaveLength(0);
  });

  it("renders QuotaConsoleModal segmented bars across multiple vendor accounts", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const payload =
        url.includes("/provider-instances")
          ? { instances: [{ id: "ag-1", agent: "antigravity", displayName: "AG #1", enabled: true, discoveredModels: [], authStatus: "signed_in", poolTags: ["main"], concurrencyLimit: 2, activeLeases: 0 }] }
          : url.includes("/quotas/unified")
          ? {
              at: Date.now(),
              summary: { totalAccounts: 2, healthyAccounts: 2, activeLeases: 0 },
              bars: [
                {
                  id: "google-5h",
                  vendor: "google",
                  vendorLabel: "Antigravity / Gemini",
                  windowKind: "5h",
                  windowLabel: "5 小时窗口",
                  totalRemainingPercent: 85,
                  totalUsedPercent: 15,
                  healthyCount: 2,
                  totalCount: 2,
                  segments: [
                    { accountId: "ag-1", source: "instance", label: "AG #1", vendor: "google", agent: "antigravity", usedPercent: 20, remainingPercent: 80, activeLeases: 0, concurrencyLimit: 2, healthy: true, poolTags: ["main"] },
                    { accountId: "ag-2", source: "instance", label: "AG #2", vendor: "google", agent: "antigravity", usedPercent: 10, remainingPercent: 90, activeLeases: 0, concurrencyLimit: 2, healthy: true, poolTags: ["subagent-idle"] },
                  ],
                },
              ],
            }
          : url.includes("/subagent-routing")
          ? { mode: "idle-first", poolTags: ["subagent-idle"] }
          : url.includes("/pool")
          ? { providers: [], presets: [] }
          : { enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] };
      return { ok: true, text: async () => JSON.stringify(payload) };
    });
    vi.stubGlobal("fetch", fetchMock);

    useAppStore.setState({ quotaOpen: true });
    render(<QuotaConsoleModal />);

    await waitFor(() => expect(screen.getByText("Antigravity / Gemini")).toBeInTheDocument());
    expect(screen.getByText("5 小时窗口")).toBeInTheDocument();
    expect(screen.getAllByText("AG #1").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("AG #2")).toBeInTheDocument();
  });

  it("displays withdrawn plugin circuit breaker alert and replacement guidance", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/plugins/catalog")) {
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              items: [
                {
                  id: "opencode-antigravity-auth",
                  kind: "provider-auth",
                  name: "OpenCode Antigravity Auth",
                  description: "Deprecated proxy",
                  version: "0.9.0",
                  vendor: "Community",
                  riskStatus: "withdrawn",
                  riskNotice: "请使用原生合规 Antigravity ACP",
                  replacementNativeAgent: "antigravity",
                },
              ],
            }),
        };
      }
      if (url.includes("/plugins/installed")) {
        return { ok: true, text: async () => JSON.stringify({ plugins: [] }) };
      }
      if (url.includes("/plugins/install")) {
        return {
          ok: false,
          status: 409,
          text: async () =>
            JSON.stringify({
              error: "该插件已被上游熔断下架，请改用原生 Antigravity ACP",
              code: "PLUGIN_WITHDRAWN",
              pluginId: "opencode-antigravity-auth",
              replacementNativeAgent: "antigravity",
            }),
        };
      }
      return { ok: true, text: async () => "{}" };
    });
    vi.stubGlobal("fetch", fetchMock);

    useAppStore.setState({ pluginsOpen: true });
    render(<PluginStoreModal />);

    await waitFor(() => expect(screen.getByText("OpenCode Antigravity Auth")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /查看替代/ }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByText(/改用原生合规 CLI \(antigravity\)/)).toBeInTheDocument();
  });

  it("omits any top-bar theme toggle and switches Codex Light / Pure Black inside SettingsModal with numeric fontSize", async () => {
    const patchCalls: any[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/settings" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}"));
        patchCalls.push(body);
        return { ok: true, text: async () => JSON.stringify({ revision: (body.revision ?? 0) + 1, values: body.values }) };
      }
      if (url === "/api/settings") {
        return {
          ok: true,
          text: async () => JSON.stringify({
            revision: 2,
            values: { theme: "light", language: "zh-CN", font: "system", fontSize: 15, serverName: "Crane" },
          }),
        };
      }
      return { ok: true, text: async () => JSON.stringify([]) };
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <>
        <TopBar sseStatus="open" />
        <UnifiedShell><div /></UnifiedShell>
        <SettingsModal />
      </>,
    );

    expect(screen.queryByRole("button", { name: /切换亮暗配色/ })).not.toBeInTheDocument();
    // RB2: settings live in the one 「设置」 row at the bottom of the column (iter-1203: 算力舱 moved under 群聊).
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));

    const radios = await screen.findAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(screen.getByRole("radio", { name: /跟随系统/ })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "浅色" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "深色" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    await waitFor(() => expect(patchCalls.length).toBeGreaterThanOrEqual(1));
    expect(patchCalls[0].values.theme).toBe("dark");
    expect(typeof patchCalls[0].values.fontSize).toBe("number");
    expect(patchCalls[0].values.fontSize).toBe(15);

    fireEvent.click(screen.getByRole("button", { name: "16px 宽松" }));
    expect(document.documentElement.style.getPropertyValue("--base-font-size")).toBe("16px");
    await waitFor(() => expect(patchCalls.some((c) => c.values.fontSize === 16)).toBe(true));
  });

  it("recovers automatically from HTTP 409 settings revision conflict and normalizes legacy font 'sans'", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/settings" && init?.method === "PATCH") {
        attempts += 1;
        const body = JSON.parse(String(init.body || "{}"));
        if (attempts === 1) {
          return {
            ok: false,
            status: 409,
            text: async () => JSON.stringify({
              error: "Settings changed",
              current: { revision: 5, values: body.values },
            }),
          };
        }
        return { ok: true, text: async () => JSON.stringify({ revision: body.revision + 1, values: body.values }) };
      }
      if (url === "/api/settings") {
        return {
          ok: true,
          text: async () => JSON.stringify({
            revision: 1,
            values: { theme: "light", language: "zh-CN", font: "sans", fontSize: 14, serverName: "Crane" },
          }),
        };
      }
      return { ok: true, text: async () => JSON.stringify([]) };
    });
    vi.stubGlobal("fetch", fetchMock);

    useAppStore.setState({ settingsOpen: true });
    render(<SettingsModal />);

    const fontSelect = (await screen.findByLabelText("字体家族")) as HTMLSelectElement;
    await waitFor(() => expect(fontSelect.value).toBe("system"));

    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    await waitFor(() => expect(screen.getByText("设置已保存")).toBeInTheDocument());
    expect(attempts).toBe(2);
  });

  it("guards destructive actions with ConfirmActionButton two-step confirm and Escape cancel", async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmActionButton ariaLabel="删除通道" confirmLabel="确认删除" onConfirm={onConfirm}>
        删除
      </ConfirmActionButton>,
    );

    const trigger = screen.getByRole("button", { name: "删除通道" });
    fireEvent.click(trigger);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "确认删除" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "确认删除" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "删除通道" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("auto-selects first usable CLI instance in ExecutionPicker and dismisses UnifiedComposer popover via Escape & outside click", async () => {
    useAppStore.setState({
      instances: [
        {
          id: "codex-work",
          agent: "codex",
          displayName: "Codex 主号",
          enabled: true,
          defaultModel: "gpt-5.4",
          discoveredModels: ["gpt-5.4"],
          authStatus: "signed_in",
          poolTags: ["main"],
          concurrencyLimit: 2,
          activeLeases: 0,
        },
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/api/execution-options")) {
          return { ok: true, text: async () => JSON.stringify({ accounts: [] }) };
        }
        return { ok: true, text: async () => JSON.stringify({ cards: [] }) };
      }),
    );

    const thread = { key: "coder/s1", roleId: "coder", sessionId: "s1", title: "Demo", updated: 1, running: false };
    render(
      <div>
        <div data-testid="outside-area">outside</div>
        <UnifiedComposer
          thread={thread}
          runtime={null}
          running={false}
          reviewComments={[]}
          onRemoveComment={() => {}}
          onClearComments={() => {}}
          onSend={async () => {}}
          onCancel={async () => {}}
          onRuntimeUpdated={() => {}}
          onProjectUpdated={() => {}}
        />
      </div>,
    );

    const attachBtn = screen.getByRole("button", { name: "附件和文件" });
    fireEvent.click(attachBtn);
    expect(screen.getByLabelText("附件选项")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByLabelText("附件选项")).not.toBeInTheDocument();

    fireEvent.click(attachBtn);
    expect(screen.getByLabelText("附件选项")).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByTestId("outside-area"));
    expect(screen.queryByLabelText("附件选项")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "供应商、账号和模型" }));
    const providerSelect = (await screen.findByLabelText("供应商")) as HTMLSelectElement;
    fireEvent.change(providerSelect, { target: { value: "cli:codex" } });
    const instSelect = (await screen.findByLabelText("CLI 实例")) as HTMLSelectElement;
    expect(instSelect.value).toBe("codex-work");
    const modelInput = screen.getByLabelText("模型") as HTMLInputElement;
    expect(modelInput.value).toBe("gpt-5.4");
  });

  it("normalizes Code/Room/Bot search hits and clears openOverlayCount cleanly when jumping via CommandPaletteModal", async () => {
    expect(normalizeSearchHit({ kind: "dm", role: "coder", id: "s-9", eventId: 42 })).toEqual({
      kind: "code",
      roleId: "coder",
      sessionId: "s-9",
      eventId: 42,
    });
    expect(normalizeSearchHit({ kind: "room", id: "r-7", eventId: 12 })).toEqual({
      kind: "room",
      roomId: "r-7",
      eventId: 12,
    });
    expect(normalizeSearchHit({ kind: "bot", id: "b-3", eventId: "m-8" })).toEqual({
      kind: "bot",
      botId: "b-3",
      eventId: "m-8",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/api/search")) {
          return {
            ok: true,
            text: async () =>
              JSON.stringify([
                { kind: "bot", id: "b-search", botId: "b-search", title: "Hermes Search Match", snippet: "found target", eventId: "ev-55" },
              ]),
          };
        }
        return { ok: true, text: async () => "[]" };
      }),
    );

    act(() => {
      useAppStore.setState({ mode: "code", paletteOpen: false, openOverlayCount: 0, pendingNavigation: null });
      useAppStore.getState().setModal("paletteOpen", true);
    });
    expect(useAppStore.getState().openOverlayCount).toBe(1);

    render(
      <CommandPaletteModal
        onNavigateThread={(hit) => {
          const target = normalizeSearchHit(hit);
          if (target) useAppStore.getState().openConversation(target);
        }}
      />,
    );

    const searchInput = await screen.findByRole("combobox", { name: "搜索对话或命令" });
    fireEvent.change(searchInput, { target: { value: "Hermes Search" } });

    const hitRow = await screen.findByText("Hermes Search Match");
    fireEvent.click(hitRow);

    const state = useAppStore.getState();
    expect(state.mode).toBe("bot");
    expect(state.paletteOpen).toBe(false);
    expect(state.openOverlayCount).toBe(0);
    expect(state.pendingNavigation?.target).toEqual({ kind: "bot", botId: "b-search", eventId: "ev-55" });
  });

  it("ignores collapsed sibling width (--bench-w) when clamping ResizablePane", () => {
    document.documentElement.style.setProperty("--bench-w", "400px");
    document.documentElement.style.setProperty("--side-w", "260px");

    const { container } = render(
      <div className="crane-workspace" data-testid="ws">
        <aside className="crane-navigation" />
        <ResizablePane cssVar="--side-w" defaultWidth={260} minWidth={200} maxWidth={420} direction="left" />
      </div>,
    );

    const wsEl = container.querySelector(".crane-workspace") as HTMLElement;
    vi.spyOn(wsEl, "getBoundingClientRect").mockReturnValue({
      width: 900,
      height: 700,
      top: 0,
      left: 0,
      right: 900,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    const sep = screen.getByRole("separator");
    fireEvent(sep, new MouseEvent("pointerdown", { bubbles: true, clientX: 260 }));
    fireEvent(window, new MouseEvent("pointermove", { bubbles: true, clientX: 400 }));
    fireEvent(window, new MouseEvent("pointerup", { bubbles: true, clientX: 400 }));

    // With sibling workbench absent, max available width = 900 - 0 - 320 = 580 -> capped cleanly at maxWidth 420 -> target 400px
    expect(document.documentElement.style.getPropertyValue("--side-w")).toBe("400px");
  });

  it("pauses deterministic auto-scroll and shows 回到最新 while user holds an active text selection", () => {
    function ScrollHarness({ dep }: { dep: string }) {
      const boxRef = React.useRef<HTMLDivElement>(null);
      const { showToBottom, scrollToBottom } = useDeterministicScroll(boxRef, dep);
      return (
        <div>
          <div ref={boxRef} data-testid="scroll-box">
            <p data-testid="msg-text">Selectable streaming response text</p>
          </div>
          {showToBottom && (
            <button type="button" onClick={scrollToBottom}>
              回到最新
            </button>
          )}
        </div>
      );
    }

    const { rerender } = render(<ScrollHarness dep="1" />);
    const box = screen.getByTestId("scroll-box");
    const msgNode = screen.getByTestId("msg-text").firstChild!;

    let scrollTopVal = 700;
    let scrollHeightVal = 1000;
    Object.defineProperty(box, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(box, "scrollHeight", { configurable: true, get: () => scrollHeightVal });
    Object.defineProperty(box, "scrollTop", {
      configurable: true,
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = v;
      },
    });

    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: msgNode,
      focusNode: msgNode,
      toString: () => "Selectable streaming",
    } as unknown as Selection);

    fireEvent(document, new Event("selectionchange"));
    scrollHeightVal = 1400;
    rerender(<ScrollHarness dep="2" />);

    expect(scrollTopVal).toBe(700);
    expect(screen.getByRole("button", { name: "回到最新" })).toBeInTheDocument();
  });

  it("enforces single-layer modal drawer on narrow viewports with inert background and Escape focus restoration", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("1100px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    );

    function NarrowDrawerHarness() {
      const wbOpen = useAppStore((s) => s.workbenchOpen);
      const navOpen = useAppStore((s) => s.navigationOpen);
      const drawerRef = React.useRef<HTMLElement>(null);
      // R2b-1: useSheet (the Sheet primitive) replaces useModalLayerGuard; modal under the 1100px drawer query.
      const { sheetProps } = useSheet({
        open: wbOpen,
        modalWhen: "(max-width: 1100px)",
        panelRef: drawerRef,
        triggerId: "crane-workbench-trigger",
        onClose: () => useAppStore.getState().toggleWorkbench(false),
        inert: [".crane-main"],
      });
      return (
        <div>
          <span data-testid="nav-state">{String(navOpen)}</span>
          <button
            id="crane-workbench-trigger"
            type="button"
            onClick={() => useAppStore.getState().toggleWorkbench(true)}
          >
            打开右侧抽屉
          </button>
          <main className="crane-main">Main Canvas</main>
          {wbOpen && (
            <aside ref={drawerRef} {...sheetProps}>
              <button type="button">抽屉内按钮</button>
            </aside>
          )}
        </div>
      );
    }

    act(() => {
      useAppStore.setState({ navigationOpen: true, workbenchOpen: false, workbenches: { code: false, bot: false } });
    });

    render(<NarrowDrawerHarness />);
    expect(screen.getByTestId("nav-state")).toHaveTextContent("true");

    const trigger = screen.getByRole("button", { name: "打开右侧抽屉" });
    trigger.focus();
    fireEvent.click(trigger);

    // Single-layer exclusion closes left nav automatically & applies inert to main canvas
    expect(screen.getByTestId("nav-state")).toHaveTextContent("false");
    const mainEl = document.querySelector(".crane-main") as HTMLElement;
    expect(mainEl.inert).toBe(true);
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mainEl.inert).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("defers non-bottom scroll restoration until async conversation history populates scrollHeight", () => {
    saveScrollPosition("code:coder/async-thread", { scrollTop: 1800, atBottom: false });

    function AsyncScrollHarness({ count }: { count: number }) {
      const boxRef = React.useRef<HTMLDivElement>(null);
      const { showToBottom } = useDeterministicScroll(boxRef, `code:coder/async-thread:${count}`, {
        scrollKey: "code:coder/async-thread",
      });
      return (
        <div>
          <div ref={boxRef} data-testid="async-scroller">
            {count > 0 && <div data-event-id="1">loaded</div>}
          </div>
          {showToBottom && <span data-testid="fab-shown">回到最新</span>}
        </div>
      );
    }

    let scrollTopVal = 0;
    let scrollHeightVal = 300;
    const originalCreate = document.createElement.bind(document);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    const { rerender, unmount } = render(<AsyncScrollHarness count={0} />);
    const box = screen.getByTestId("async-scroller");
    Object.defineProperty(box, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(box, "scrollHeight", { configurable: true, get: () => scrollHeightVal });
    Object.defineProperty(box, "scrollTop", {
      configurable: true,
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = v;
      },
    });

    // Simulate browser firing scroll while container is empty (clamped at 0)
    fireEvent.scroll(box);
    expect(getSavedScrollPosition("code:coder/async-thread")?.scrollTop).toBe(1800);
    expect(getSavedScrollPosition("code:coder/async-thread")?.atBottom).toBe(false);

    // Async messages arrive and expand scrollHeight
    scrollHeightVal = 4000;
    rerender(<AsyncScrollHarness count={10} />);

    expect(scrollTopVal).toBe(1800);
    expect(screen.getByTestId("fab-shown")).toBeInTheDocument();

    // Unmounting detaches element (`isConnected: false`, `0x0` layout) and must NOT overwrite saved position
    scrollTopVal = 0;
    scrollHeightVal = 0;
    unmount();
    expect(getSavedScrollPosition("code:coder/async-thread")).toEqual({ scrollTop: 1800, atBottom: false });
    void originalCreate;
  });
});
