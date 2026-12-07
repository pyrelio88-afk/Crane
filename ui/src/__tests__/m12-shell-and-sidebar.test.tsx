import React, { useEffect, useMemo, useState } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPortal } from "react-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { CommandPaletteModal, SettingsModal } from "../components/FlowDownKit.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { paneIds } from "../lib/layout.ts";
import { BOT_BACKUP_EVENT, useNavSlots } from "../lib/nav-slots.ts";
import { BotRosterSidebar, type BotSelection } from "../modes/bot/BotRosterSidebar.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import { useAppStore } from "../store/app-store.ts";
import { useSidebarSource } from "../features/sidebar/sources.ts";

function stubApiFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      if (url.startsWith("/api/settings")) return Response.json({ revision: 1, values: { theme: "light", language: "zh-CN" } });
      if (url.startsWith("/api/demo-environment")) return Response.json({ demo: false });
      if (url.startsWith("/api/bots/") && url.endsWith("/messages")) return Response.json({ events: [], cards: [] });
      if (url.startsWith("/api/bots/compute-capabilities")) return Response.json({ clis: [{ id: "claude-code", installed: true }], providers: [] });
      if (url === "/api/bots") return Response.json({ bots: [], presets: [] });
      if (url.startsWith("/api/rooms/") && url.endsWith("/events")) return Response.json({ events: [], hasMore: false });
      if (url === "/api/rooms") return Response.json([]);
      if (url.startsWith("/api/threads")) return Response.json([]);
      if (url.startsWith("/api/projects")) return Response.json([]);
      if (url.startsWith("/api/roles")) return Response.json([{ id: "coder", name: "码匠" }]);
      if (url.startsWith("/api/approvals")) return Response.json([]);
      if (url.startsWith("/api/provider-instances")) return Response.json({ instances: [] });
      if (url.startsWith("/api/quotas/unified")) return Response.json({ at: 0, bars: [], summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 } });
      if (url.startsWith("/api/bot-accounts")) return Response.json({ summary: { totalAccounts: 0, signedIn: 0, withProxy: 0 }, accounts: [] });
      if (url.startsWith("/api/devices") || url.startsWith("/api/channels")) return Response.json([]);
      if (url.startsWith("/api/connection") || url.startsWith("/api/security")) return Response.json({});
      return Response.json({});
    }),
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("crane_token", "test-device");
  delete document.documentElement.dataset.mode;
  document.documentElement.dataset.theme = "light";
  useAppStore.setState({
    mode: "code",
    theme: "light",
    resolvedTheme: "light",
    paired: false,
    approvals: [],
    quotas: null,
    botPoolSummary: null,
    current: { code: null, bot: null },
    returnTo: null,
    quotaOpen: false,
    botPoolOpen: false,
    pluginsOpen: false,
    paletteOpen: false,
    settingsOpen: false,
    settingsEntry: "appearance",
    evalOpen: false,
    openOverlayCount: 0,
    sideOpen: true,
    workbenchOpen: false,
    workbenches: { code: false, bot: false },
    navigationOpen: false,
  });
  stubApiFetch();
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.mode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M1.2 F5 — Unified shell & TopBar cleanup", () => {
  it("never sets document.documentElement.dataset.mode and removes data-mode-stage from .crane-shell-slot", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelector('[data-mode-stage="code"][data-selected-kind="thread"]')).not.toBeNull(),
      { timeout: 3500 });
    expect(document.documentElement.dataset.mode).toBeUndefined();

    const slots = [...document.querySelectorAll(".crane-shell-slot")];
    // Spec §4: Bot · 项目 · 会话 (the R2a Bot 库 section is gone; iter-1203 群聊并入项目 removed the 群聊 section, so three
    // sections, was four); R2b-1 (BU-03): the 已归档 / 延后 host is a styled slot too.
    expect(slots).toHaveLength(4);
    expect(slots.map((slot) => slot.getAttribute("data-slot"))).toEqual(["bot", "code", "loose", "code-extras"]);
    expect(document.querySelectorAll(".crane-shell-slot[data-mode-stage]")).toHaveLength(0);

    const codeStage = document.querySelector('[data-mode-stage="code"][data-selected-kind="thread"]');
    const botStage = document.querySelector('[data-mode-stage="bot"][data-selected-kind]');
    expect(codeStage).not.toBeNull();
    expect(botStage).not.toBeNull();
    expect(botStage?.getAttribute("data-selected-kind")).toBe("bot");

    act(() => {
      useAppStore.getState().openConversation({ kind: "bot", botId: "b1" });
    });
    expect(document.documentElement.dataset.mode).toBeUndefined();

    act(() => {
      useAppStore.getState().setCurrentConversation("bot", {
        target: { kind: "room", roomId: "r1" },
        label: "讨论室",
      });
    });
    expect(botStage?.getAttribute("data-selected-kind")).toBe("room");
    expect(document.documentElement.dataset.mode).toBeUndefined();
  });

  it("#crane-workbench-trigger in TopBar renders and toggles workbenchOpen for Code, Bot, and Room selections", () => {
    useAppStore.setState({
      mode: "code",
      workbenchOpen: false,
      current: {
        code: { target: { kind: "code", roleId: "coder", sessionId: "s1" }, label: "重构脚本" },
        bot: null,
      },
    });
    const view = render(<TopBar />);
    const trigger = () => document.getElementById("crane-workbench-trigger")!;

    expect(trigger()).not.toBeNull();
    expect(trigger()).toHaveAttribute("aria-controls", paneIds("code").right);
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).toHaveAttribute("data-open", "false");
    expect(trigger().title).toContain("变更与终端");

    fireEvent.click(trigger());
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(trigger()).toHaveAttribute("data-open", "true");

    // Bot selection
    act(() => {
      useAppStore.getState().toggleWorkbench(false);
      useAppStore.setState({
        mode: "bot",
        current: {
          code: null,
          bot: { target: { kind: "bot", botId: "b1" }, label: "Grok" },
        },
      });
    });
    view.rerender(<TopBar />);
    expect(trigger()).not.toBeNull();
    expect(trigger()).toHaveAttribute("aria-controls", paneIds("bot").right);
    expect(trigger().title).toContain("详情面板");
    expect(trigger()).toHaveAttribute("data-open", "false");
    fireEvent.click(trigger());
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(trigger()).toHaveAttribute("data-open", "true");

    // Room selection
    act(() => {
      useAppStore.getState().toggleWorkbench(false);
      useAppStore.setState({
        mode: "bot",
        current: {
          code: null,
          bot: { target: { kind: "room", roomId: "r1" }, label: "评审群聊" },
        },
      });
    });
    view.rerender(<TopBar />);
    expect(trigger()).not.toBeNull();
    expect(trigger()).toHaveAttribute("aria-controls", paneIds("bot").right);
    expect(trigger().title).toContain("会话详情"); // iter-1203: a room is a project session (was 房间详情)
    fireEvent.click(trigger());
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(trigger()).toHaveAttribute("data-open", "true");
  });

  it("removes #crane-bot-workbench-trigger from BotStage and RoomStage", async () => {
    render(
      <BotStage
        bot={{ id: "b1", name: "测试 Bot", kind: "api", transport: "native", partition: "persist:b1" }}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole("toolbar", { name: "Bot 顶栏" })).toBeInTheDocument());
    expect(document.getElementById("crane-bot-workbench-trigger")).toBeNull();
    cleanup();

    render(
      <RoomStage
        room={{ id: "r1", title: "群聊室", members: ["b1"], created: 0 }}
        bots={[{ id: "b1", name: "测试 Bot", kind: "api", transport: "native", partition: "persist:b1" }]}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
        onRefreshRoom={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole("toolbar", { name: "会话顶栏" })).toBeInTheDocument());
    expect(document.getElementById("crane-bot-workbench-trigger")).toBeNull();
  });

  it("CommandPaletteModal and SettingsModal contain no Ctrl+1 / Ctrl+2 mode-switch entries", async () => {
    useAppStore.setState({ paletteOpen: true, openOverlayCount: 1 });
    render(<CommandPaletteModal />);
    expect(screen.queryByText("切换到 Code")).toBeNull();
    expect(screen.queryByText("切换到 Bot 模式")).toBeNull();
    expect(screen.queryByText("Ctrl 1")).toBeNull();
    expect(screen.queryByText("Ctrl 2")).toBeNull();
    cleanup();

    useAppStore.setState({ settingsOpen: true, settingsEntry: "appearance", openOverlayCount: 1 });
    render(<SettingsModal />);
    fireEvent.click(screen.getByRole("tab", { name: "快捷键" }));
    expect(screen.queryByText(/Ctrl\+1|Ctrl\+2/)).toBeNull();
    expect(screen.queryByText(/切换至 Code|切换至 Bot/)).toBeNull();
    expect(screen.getByText("打开算力舱与额度")).toBeInTheDocument();
  });

  it("defines --code-run, --code-attn, --code-fail, and --code-ok at :root in light and dark themes so .crane-shell-slot inherits them", async () => {
    // R1-07: the :root:not(#\#) re-point blocks moved verbatim from system.css to the end of tokens.css.
    const tokensCss = readFileSync(join(process.cwd(), "src", "styles", "tokens.css"), "utf8");
    const modesCss = readFileSync(join(process.cwd(), "src", "styles", "modes.css"), "utf8");
    const lightMatch = tokensCss.match(/:root:not\(#\\#\),\s*:root:not\(#\\#\)\s*\[data-mode-stage\]\s*\{([\s\S]*?)\n\}/);
    const darkMatch = tokensCss.match(/:root\[data-theme="dark"\]:not\(#\\#\),\s*:root\[data-theme="dark"\]:not\(#\\#\)\s*\[data-mode-stage\]\s*\{([\s\S]*?)\n\}/);
    expect(lightMatch).not.toBeNull();
    expect(darkMatch).not.toBeNull();
    expect(tokensCss.indexOf(darkMatch![0])).toBeGreaterThan(tokensCss.indexOf(lightMatch![0]));

    const expectedLight: Record<string, string> = {
      "--code-run": "#0369a1",
      "--code-attn": "#92400e",
      "--code-fail": "#dc2626",
      "--code-ok": "#15803d",
    };
    const expectedDark: Record<string, string> = {
      "--code-run": "#38bdf8",
      "--code-attn": "#fbbf24",
      "--code-fail": "#f87171",
      "--code-ok": "#4ade80",
    };
    for (const [token, val] of Object.entries(expectedLight)) {
      expect(lightMatch![1]).toContain(`${token}: ${val};`);
      expect(modesCss).toContain(`${token}: ${val};`);
    }
    for (const [token, val] of Object.entries(expectedDark)) {
      expect(darkMatch![1]).toContain(`${token}: ${val};`);
      expect(modesCss).toContain(`${token}: ${val};`);
    }

    render(<App />);
    await waitFor(() => expect(document.querySelector('.crane-shell-slot[data-slot="code"]')).not.toBeNull());
    const slot = document.querySelector('.crane-shell-slot[data-slot="code"]') as HTMLElement;
    expect(slot.closest("[data-mode-stage]")).toBeNull();
    expect(slot.hasAttribute("data-mode-stage")).toBe(false);
  });

  it("does not activate data-workbench-open on empty Code workspace when clicking #crane-workbench-trigger", async () => {
    render(<App />);
    await waitFor(() => expect(document.querySelector('[data-mode-stage="code"] .crane-workspace')).not.toBeNull());
    const codeWorkspace = document.querySelector('[data-mode-stage="code"] .crane-workspace') as HTMLElement;
    const trigger = document.getElementById("crane-workbench-trigger") as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(codeWorkspace).toHaveAttribute("data-workbench-open", "false");

    fireEvent.click(trigger);
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    expect(codeWorkspace).toHaveAttribute("data-workbench-open", "false");
  });
});

describe("M1.2 F6 & F8-UI — Sidebar empty state, quick swatches & unified column", () => {
  it("renders a minimal embedded Bot empty state and opens the 4-option Bot source chooser on click", () => {
    const { rerender } = render(
      <BotRosterSidebar
        bots={[]}
        presets={[]}
        rooms={[]}
        selection={null}
        onSelect={() => {}}
        onRefresh={() => {}}
        embedded
        externalSearch=""
      />,
    );
    const empty = screen.getByTestId("bot-embedded-empty");
    expect(empty).toBeInTheDocument();
    expect(document.querySelector(".crane-botpool-empty")).toBeNull();
    expect(screen.queryByText("暂无 Bot 对话")).toBeNull();

    fireEvent.click(within(empty).getByRole("button", { name: "添加 Bot" }));
    const dialog = screen.getByTestId("bot-section-dialog");
    expect(within(dialog).getByRole("group", { name: "Bot 来源" })).toBeInTheDocument();
    expect(within(dialog).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "使用订阅",
      "使用 API",
      "使用 Agent",
      "导入账号 Bot",
    ]);

    rerender(
      <BotRosterSidebar
        bots={[]}
        presets={[]}
        rooms={[]}
        selection={null}
        onSelect={() => {}}
        onRefresh={() => {}}
        embedded
        externalSearch="nomatch"
      />,
    );
    expect(screen.getByTestId("bot-search-empty")).toHaveTextContent("无匹配 Bot");
  });

  it("renders Add Bot quick color swatches with real background colors and updates selection", () => {
    render(
      <BotRosterSidebar
        bots={[]}
        presets={[]}
        rooms={[]}
        selection={null}
        onSelect={() => {}}
        onRefresh={() => {}}
        embedded
        externalSearch=""
      />,
    );
    fireEvent.click(within(screen.getByTestId("bot-embedded-empty")).getByRole("button", { name: "添加 Bot" }));
    fireEvent.click(screen.getByRole("button", { name: "使用 API" }));

    const swatches = within(screen.getByRole("group", { name: "快捷配色" })).getAllByRole("button");
    expect(swatches).toHaveLength(7);
    for (const btn of swatches) {
      expect(btn.style.backgroundColor).not.toBe("");
    }
    expect(swatches[0].style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(swatches[0]).not.toHaveAttribute("data-light");
    fireEvent.click(swatches[0]);
    expect(swatches[0]).toHaveAttribute("aria-pressed", "true");
  });

  // iter-1203: 黑 used to paint #FFFFFF here (the dark avatar fill); a swatch shows its colour's identity, so 黑 stays
  // black with a light hairline (data-swatch="black", r178.css), and data-light is pinned on a light dark-theme tone (琥珀).
  it("dark theme: the 黑 quick swatch stays black; light tones get data-light='true'", () => {
    document.documentElement.dataset.theme = "dark";
    useAppStore.setState({ theme: "dark", resolvedTheme: "dark" });
    render(
      <BotRosterSidebar
        bots={[]}
        presets={[]}
        rooms={[]}
        selection={null}
        onSelect={() => {}}
        onRefresh={() => {}}
        embedded
        externalSearch=""
      />,
    );
    fireEvent.click(within(screen.getByTestId("bot-embedded-empty")).getByRole("button", { name: "添加 Bot" }));
    fireEvent.click(screen.getByRole("button", { name: "使用 API" }));

    const swatches = within(screen.getByRole("group", { name: "快捷配色" })).getAllByRole("button");
    expect(swatches[0].style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(swatches[0]).toHaveAttribute("data-swatch", "black");
    expect(swatches[0]).not.toHaveAttribute("data-light");
    expect(swatches[1]).not.toHaveAttribute("data-light");
    expect(swatches[4]).toHaveAttribute("title", "琥珀");
    expect(swatches[4]).toHaveAttribute("data-light", "true");
    fireEvent.click(swatches[0]);
    expect(swatches[0]).toHaveAttribute("aria-pressed", "true");
  });

  // Spec §4: one conversation list (Bot / 项目 / 会话 — iter-1203 群聊并入项目: a room is a session with members inside its
  // project, no 群聊 section) fed by both workspaces; one search, one selected row,
  // one 「+」 and one settings entry. The Bot list (BotRosterSidebar) stays mounted only in a hidden host.
  it("verifies 3-section order (no 群聊), unified search across all sections, single active row, + menu, and bottom settings across selections", async () => {
    function SidebarHarness() {
      const slots = useNavSlots();
      const mode = useAppStore((s) => s.mode);
      const navigation = useAppStore((s) => s.pendingNavigation);
      const [activeThreadKey, setActiveThreadKey] = useState<string | null>("coder/p1");
      const [botKey, setBotKey] = useState<string | null>(null);
      useEffect(() => {
        const target = navigation?.target;
        if (target?.kind === "code") setActiveThreadKey(`${target.roleId}/${target.sessionId}`);
        else if (target) setBotKey(target.kind === "room" ? `room:${target.roomId}` : `bot:${target.botId}`);
      }, [navigation]);

      const projects = [{ id: "proj-1", name: "Crane", primaryRepo: "/repo", color: "", monogram: "C", scripts: [] }] as any;
      const threads = useMemo(() => [
        { key: "coder/p1", roleId: "coder", sessionId: "p1", title: "Fix Auth", projectId: "proj-1", updated: 2, running: false },
        { key: "coder/l1", roleId: "coder", sessionId: "l1", title: "Quick Scratch", updated: 1, running: false },
      ] as any, []);
      const bots = useMemo(() => [{ id: "bot-1", name: "Grok-Alpha", kind: "api", transport: "native", updatedAt: 3 }] as any, []);
      const rooms = useMemo(() => [{ id: "room-1", title: "Design Sync", members: ["bot-1"], created: 1, projectId: "proj-1" }] as any, []);
      const roles = useMemo(() => [{ id: "coder", name: "码匠" }], []);
      useSidebarSource("code", { threads, projects: useMemo(() => projects, []), roles, activeKey: mode === "code" ? activeThreadKey : null }, {});
      useSidebarSource("bot", { bots, rooms, running: useMemo(() => [], []), activeKey: mode === "bot" ? botKey : null }, {});

      return (
        <>
          {slots?.bot &&
            createPortal(
              <BotRosterSidebar embedded externalSearch={slots.search} actionsSlot={slots.botActions} bots={bots} presets={[]} rooms={rooms}
                selection={mode === "bot" && botKey?.startsWith("bot:") ? { kind: "bot", id: botKey.slice(4) } : null}
                onSelect={(sel) => { if (sel?.kind === "bot") useAppStore.getState().openConversation({ kind: "bot", botId: sel.id }); }}
                onRefresh={() => {}} />,
              slots.bot,
            )}
        </>
      );
    }

    render(
      <UnifiedShell>
        <SidebarHarness />
      </UnifiedShell>,
    );

    const nav = screen.getByRole("complementary", { name: "对话与项目" });
    const sectionHeads = [...nav.querySelectorAll<HTMLButtonElement>(".crane-shell-section-head")];
    expect(sectionHeads.map((b) => b.textContent)).toEqual(["Bot", "项目", "会话"]);

    const codeSlot = nav.querySelector('[data-slot="code"]') as HTMLElement;
    expect(nav.querySelector('[data-slot="room"]')).toBeNull(); // iter-1203: no 群聊 section
    const looseSlot = nav.querySelector('[data-slot="loose"]') as HTMLElement;
    const botSlot = nav.querySelector('[data-slot="bot"]') as HTMLElement;
    const botHost = nav.querySelector('[data-slot="bot-host"]') as HTMLElement;
    expect(nav.querySelector('[data-slot="library"]')).toBeNull();
    expect(botHost).toHaveAttribute("hidden");

    expect(within(codeSlot).getByText("Fix Auth")).toBeInTheDocument();
    expect(within(codeSlot).getByText("Design Sync")).toBeInTheDocument(); // the session with members sits in its project
    // No Code/Bot split: Bot is the first section; Code sessions and Bot conversations share one row style.
    expect(within(botSlot).getByText("Grok-Alpha")).toBeInTheDocument();
    expect(within(looseSlot).getByText("Quick Scratch")).toBeInTheDocument();
    // The Bot list's own rows never show beside the Bot section's (they were a second copy of every Bot).
    expect(within(botHost).queryAllByText("Grok-Alpha").every((node) => node.closest("[hidden]") === botHost)).toBe(true);

    // Collapse Bot & 项目, then filter across all sections with the single search box
    fireEvent.click(sectionHeads[0]);
    fireEvent.click(sectionHeads[1]);
    expect(botSlot).toHaveAttribute("hidden");
    expect(codeSlot).toHaveAttribute("hidden");

    const searchBox = screen.getByRole("searchbox", { name: "搜索对话" });
    fireEvent.change(searchBox, { target: { value: "Sync" } });
    // R2a 复审 2 N-7（有意的行为变化，不是削弱）：搜索 / 筛选时没有匹配的分区折叠为只剩区头（与筛选一致），
    // 有匹配的分区自动展开；此前搜索会把所有分区（含空的）强制展开。Bot 在此没有匹配，所以保持折叠；iter-1203 起
    // 「Design Sync」是项目里的多成员会话，所以项目分区（原为群聊分区）展开，只列出它。
    expect(botSlot).toHaveAttribute("hidden");
    expect(codeSlot).not.toHaveAttribute("hidden");
    expect(sectionHeads[0]).toHaveAttribute("aria-expanded", "false");
    expect(within(botSlot).queryByText("Grok-Alpha")).toBeNull();
    expect(within(codeSlot).queryByText("Fix Auth")).toBeNull();
    expect(within(codeSlot).getByText("Design Sync")).toBeInTheDocument();
    expect(within(looseSlot).queryByText("Quick Scratch")).toBeNull();

    fireEvent.change(searchBox, { target: { value: "Scratch" } });
    expect(within(looseSlot).getByText("Quick Scratch")).toBeInTheDocument();
    expect(within(codeSlot).queryByText("Design Sync")).toBeNull();

    fireEvent.change(searchBox, { target: { value: "" } });
    // Re-expand Bot & 项目 after clearing search
    fireEvent.click(sectionHeads[0]);
    fireEvent.click(sectionHeads[1]);
    expect(botSlot).not.toHaveAttribute("hidden");
    expect(codeSlot).not.toHaveAttribute("hidden");

    // Single active conversation row across all sections
    const selected = () => [...nav.querySelectorAll('.crane-sb-row[data-selected="true"]')].map((row) => row.textContent);
    expect(selected()).toHaveLength(1);
    expect(selected()[0]).toContain("Fix Auth");

    fireEvent.click(within(botSlot).getByRole("button", { name: /^Grok-Alpha/ }));
    await waitFor(() => expect(selected()).toHaveLength(1));
    expect(selected()[0]).toContain("Grok-Alpha");
    // Exactly one selected row anywhere the user can see, whatever list drew it (before: the Bot 库 copy too).
    const shownCurrent = () => [...nav.querySelectorAll('[aria-current="page"], [data-active="true"]')].filter((node) => !node.closest("[hidden]"));
    await waitFor(() => expect(shownCurrent()).toHaveLength(1));

    fireEvent.click(within(codeSlot).getByRole("button", { name: /^Design Sync/ }));
    await waitFor(() => expect(selected()[0]).toContain("Design Sync"));
    expect(selected()).toHaveLength(1);

    fireEvent.click(within(looseSlot).getByRole("button", { name: /Quick Scratch/ }));
    await waitFor(() => expect(selected()[0]).toContain("Quick Scratch"));
    expect(selected()).toHaveLength(1);

    // Unified bottom 设置 (设置 / 手机同步 / 加密备份) and the 「云栖台」（算力舱 + Bot 库） entry (Code 算力舱 / Bot 账号与平台, iter-1203)
    // open their items regardless of active selection (Code vs Bot/Room)
    const verifyBottomSettings = (expectedTarget: "code" | "bot") => {
      expect(useAppStore.getState().mode).toBe(expectedTarget);
      let backupEvents = 0;
      const onBackup = () => {
        backupEvents += 1;
      };
      window.addEventListener(BOT_BACKUP_EVENT, onBackup);

      const trigger = screen.getByRole("button", { name: "设置" });
      const pools = screen.getByRole("button", { name: /云栖台/ });
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
      expect(useAppStore.getState().settingsOpen).toBe(true);
      expect(useAppStore.getState().settingsEntry).toBe("appearance");
      useAppStore.getState().setModal("settingsOpen", false);

      fireEvent.click(pools);
      fireEvent.click(screen.getByRole("menuitem", { name: "Code 算力舱" }));
      expect(useAppStore.getState().quotaOpen).toBe(true);
      useAppStore.getState().setModal("quotaOpen", false);

      fireEvent.click(pools);
      fireEvent.click(screen.getByRole("menuitem", { name: "Bot 账号与平台" }));
      expect(useAppStore.getState().botPoolOpen).toBe(true);
      useAppStore.getState().setModal("botPoolOpen", false);

      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: "手机同步" }));
      expect(useAppStore.getState().settingsOpen).toBe(true);
      expect(useAppStore.getState().settingsEntry).toBe("devices");
      useAppStore.getState().setModal("settingsOpen", false);

      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: "加密备份" }));
      expect(backupEvents).toBe(1);


      window.removeEventListener(BOT_BACKUP_EVENT, onBackup);
    };

    verifyBottomSettings("code");
    fireEvent.click(within(botSlot).getByRole("button", { name: /^Grok-Alpha/ }));
    verifyBottomSettings("bot");

    // Single + menu: 新建会话 / 添加 Bot / 添加项目 (iter-1203: no 新建群聊 — a new session picks one Bot or several members)
    const plus = screen.getByRole("button", { name: "新建" });
    fireEvent.click(plus);
    const plusMenu = screen.getByRole("menu", { name: "新建" });
    expect(within(plusMenu).getAllByRole("menuitem")).toHaveLength(3);
    expect(plusMenu).not.toHaveTextContent("群聊");
    // …and it is the column's only 「+」: no section head carries its own create button.
    expect(nav.querySelectorAll('.crane-shell-section-headrow button[aria-label="添加 Bot"]')).toHaveLength(0);
  });
});
