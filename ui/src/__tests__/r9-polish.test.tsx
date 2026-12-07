/**
 * R17.7 round 9 — fixes from the round-7b / round-8 reviews plus the a11y/state pass.
 * jsdom has no layout: real-geometry checks are done in a real browser (Playwright) outside this suite.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api.ts";
import { BotNetworkSection } from "../modes/bot/BotNetworkSection.tsx";
import { NETWORK_LABELS } from "../modes/bot/bot-network.ts";
import type { BotItem } from "../lib/types/bot.ts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const webBot: BotItem = { id: "web-a", kind: "platform", presetId: "dot", name: "GPT", transport: "webview", url: "https://chatgpt.com", partition: "persist:crane-bot-account-x", webNetworkMode: "system" };

const root = resolve(process.cwd(), "src");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const r179 = read("styles/r179.css");

describe("R17.7 round 9 · 添加 Bot fits 1280×800", () => {
  const roster = read("modes/bot/BotRosterSidebar.tsx");
  it("the 算力舱 entry rides on the 平台 label row instead of a full-width banner", () => {
    expect(roster).toContain("crane-botpool-entry-inline");
    expect(roster).toContain('maxWidth={section === "bot" ? "max-w-2xl" : "max-w-xl"}');
  });
  it("selection dot is a corner overlay that does not reserve label width", () => {
    expect(r179).toMatch(/\.crane-botpool-platform\[aria-checked="true"\] \{ padding-right: 10px; \}/);
    expect(r179).toMatch(/::after \{\s*top: 6px; right: 7px;/);
  });
  it("platform and host option tiles carry their full name as a tooltip", () => {
    expect(roster).toMatch(/className="crane-botpool-platform" title=\{item\.name\}/);
    expect(roster).toMatch(/aria-checked=\{computeHostMode === modeId\} title=\{label\}/);
  });
});

describe("R17.7 round 9 · shared pool account network mode", () => {
  it("an account-managed session shows its mode read-only and never PATCHes the Bot", async () => {
    const calls: string[] = [];
    vi.spyOn(api, "apiFetch").mockImplementation(async (url: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${url}`); return { network: { defaultMode: "system" } }; });
    render(<BotNetworkSection bot={{ ...webBot, webNetworkMode: "direct", webNetworkSource: "account", webNetworkAccountId: "bacc_1", webNetworkAccountName: "工作号" }} onChanged={vi.fn()} />);
    expect(await screen.findByTestId("bot-network-account-note")).toHaveTextContent("「工作号」");
    expect(screen.getByRole("radiogroup")).toHaveAttribute("aria-readonly", "true");
    expect(screen.getByRole("radio", { name: /^直连/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /^跟随系统代理/ })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("radio", { name: /^跟随系统代理/ }));
    fireEvent.click(screen.getByRole("radio", { name: /^专用代理/ }));
    await waitFor(() => expect(calls.every((c) => c.startsWith("GET"))).toBe(true));
    expect(screen.queryByLabelText("专用代理")).toBeNull();
  });
  it("the Bot 算力舱 row sets the account mode through Core", () => {
    const pool = read("components/BotPoolModal.tsx");
    expect(pool).toContain("/network`, { method: \"PUT\"");
    expect(pool).toMatch(/aria-label=\{`\$\{a\.displayName\} 的网络方式`\}/);
  });
});

describe("R17.7 round 9 · narrow network label", () => {
  it("every mode has a 2-character label for ≤560px instead of a bare dot", () => {
    for (const v of Object.values(NETWORK_LABELS)) expect([...v.tiny].length).toBe(2);
    const css = read("styles/r177-bot-net.css");
    expect(css).toMatch(/\.crane-native-net-tiny \{ display: inline; \}/);
    expect(css).not.toMatch(/\.crane-native-net \{ width: 22px; padding: 0; justify-content: center; font-size: 0/);
  });
});

describe("R17.7 round 9 · custom colour reads as custom, not as 橙", async () => {
  const { BotAppearanceModal } = await import("../features/bot-appearance/BotAppearanceModal.tsx");
  it("the stored hex is a labelled chip after the palette rows, with the hex shown", () => {
    render(<BotAppearanceModal open onClose={() => {}} seed="grok-1" botName="Grok" currentAvatar="" currentShape="triangle" currentColor="#f97316" onSave={vi.fn().mockResolvedValue(undefined)} />);
    const chip = screen.getByRole("button", { name: "使用自定义颜色 #f97316" });
    expect(chip).toHaveTextContent("自定义");
    expect(chip).toHaveTextContent("#F97316");
    expect(chip.closest("[data-color-row]")).toBeNull();
    expect(chip.closest("[data-color-custom]")).not.toBeNull();
    expect(chip).toHaveAttribute("aria-pressed", "true");
  });
});

describe("R17.7 round 9 · a11y / state pass", async () => {
  const { ProjectSidebar } = await import("../modes/agent/ProjectSidebar.tsx");
  const { BotPoolModal } = await import("../components/BotPoolModal.tsx");
  const { useAppStore } = await import("../store/app-store.ts");
  const sidebar = (extra: Record<string, unknown> = {}) => render(<ProjectSidebar
    projects={[{ id: "p1", name: "Crane", color: "#d9381e", monogram: "CR", repos: ["/repo"], primaryRepo: "/repo", scripts: [] }] as any}
    threads={[]} roles={[{ id: "coder", name: "码匠" }, { id: "rev", name: "审阅" }] as any} activeThreadKey={null as any}
    onSelectThread={() => {}} onCloseThread={() => {}} onRestoreClosedThread={() => {}} hasClosedThreads={false} onTogglePin={() => {}} onSnoozeThread={() => {}}
    onCreateThread={async () => {}} onProjectCreated={() => {}} onRunScript={() => {}} {...extra} />);

  it("Esc closes the session filter popover from anywhere and returns focus to its trigger", async () => {
    sidebar();
    const trigger = screen.getByRole("button", { name: "筛选与分组" });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "筛选与分组" })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "筛选与分组" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("新建会话 has visibly labelled fields and a labelled primary, and no explanatory summary box (spec §5)", () => {
    sidebar();
    fireEvent.click(screen.getByRole("button", { name: "新建线程" }));
    const form = screen.getByTestId("new-thread-form");
    expect(screen.getByRole("dialog", { name: "新建会话" })).toBeInTheDocument();
    expect(form).toHaveTextContent("关联项目");
    expect(form).toHaveTextContent("执行配置");
    expect(screen.getByRole("combobox", { name: "关联项目" })).toBeInTheDocument();
    // The grey 「在默认工作区开始，不关联项目」 box restated the fields above it (filler, box inside the dialog).
    expect(form).not.toHaveTextContent("在默认工作区开始");
    expect(form.querySelector(".crane-new-thread-summary")).toBeNull();
    expect(screen.getByRole("button", { name: "创建会话" })).toBeInTheDocument();
  });

  it("Bot 算力舱: loading skeleton (not the empty state) while reading, error state with retry, then the considered empty state", async () => {
    let fail = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/api/bot-accounts")) {
        await gate;
        if (fail) return new Response(JSON.stringify({ error: "down" }), { status: 500, headers: { "content-type": "application/json" } });
        return Response.json({ accounts: [], summary: { totalAccounts: 0, signedIn: 0, withProxy: 0, platforms: [] }, platforms: [] });
      }
      return Response.json({ clis: [], instabox: {} });
    }));
    useAppStore.setState({ mode: "bot", botPoolOpen: true });
    render(<BotPoolModal />);
    expect(screen.getByRole("status", { name: "正在读取账号" })).toBeInTheDocument();
    expect(screen.queryByText("还没有平台登录账号")).toBeNull();
    release();
    expect(await screen.findByText("账号列表没有读出来")).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("heading", { name: "还没有平台登录账号" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "刷新账号列表" })).toBeInTheDocument();
    useAppStore.setState({ botPoolOpen: false });
    vi.unstubAllGlobals();
  });

  it("reduced motion: spinner and skeleton shimmer stop under prefers-reduced-motion", () => {
    expect(r179).toMatch(/prefers-reduced-motion: reduce\) \{ \.crane-spin \{ animation: none/);
    // R1i: the 算力舱 skeleton is the Skeleton primitive (`components/ui/skeleton.css`).
    expect(read("components/ui/skeleton.css")).toMatch(/prefers-reduced-motion: no-preference\) \{\s*\.crane-ui-skeleton \{ animation/);
  });

  it("focus is visible on resize handles and the session search", () => {
    expect(r179).toMatch(/\.crane-resize-handle:focus-visible \{ outline: 2px solid/);
    expect(r179).toMatch(/\.crane-nav-search:focus-within \{ outline: 2px solid/);
  });
});

// iter-1203 群聊并入项目: the dialog creates a session with members; inside a project one member is enough (one Bot),
// an unfiled one still needs two — the count is `minMembers`, no longer the literal 2.
describe("R17.7 round 9 · 新建会话（成员） needs enough members before it can be created", () => {
  it("primary is disabled below the minimum and says how many are missing", () => {
    const roster = read("modes/bot/BotRosterSidebar.tsx");
    expect(roster).toMatch(/disabled=\{busy \|\| members\.length < minMembers\}/);
    expect(roster).toContain("const minMembers = roomProject ? 1 : 2;");
    expect(roster).toContain("再选 ${minMembers - members.length} 位成员");
    expect(roster).toContain("aria-describedby={roomHintId}");
    expect(roster).not.toContain('title="新建群聊"');
  });
});
