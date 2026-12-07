import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeSidePanel } from "../modes/agent/CodeChrome.tsx";

const css = (name: string) => readFileSync(resolve(process.cwd(), "src/styles", name), "utf8");
const src = (path: string) => readFileSync(resolve(process.cwd(), "src", path), "utf8");

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("R17.7 material layer and button system", () => {
  const r177 = css("r177.css");

  it("is loaded after every other stylesheet", () => {
    const main = src("main.tsx");
    expect(main.indexOf("r177.css")).toBeGreaterThan(main.indexOf("r176.css"));
  });

  it("defines one elevation scale and uses only oklab mixing", () => {
    for (const level of ["--r7-e1", "--r7-e2", "--r7-e3", "--r7-e4", "--r7-e5"]) expect(r177).toContain(`${level}:`);
    expect(r177).not.toMatch(/color-mix\(in srgb/);
    expect(r177).not.toMatch(/color-mix\(in oklch/);
  });

  it("gives every button variant a 32px hit area, one focus ring, disabled and loading states", () => {
    expect(r177).toMatch(/\.crane-primary, \.crane-secondary, \.crane-danger, \.crane-ghost, \.crane-pill-primary, \.crane-pill-ghost \{[^}]*min-height: 32px/);
    expect(r177).toMatch(/\.crane-icon-button, \.crane-round-btn \{[^}]*min-width: 32px; min-height: 32px/);
    expect(r177).toMatch(/:focus-visible \{\s*outline: 2px solid var\(--r7-focus\)/);
    expect(r177).toMatch(/\.crane-primary\[aria-busy="true"\]::after/);
    expect(r177).toMatch(/\.crane-primary:disabled[^{]*\{[^}]*cursor: not-allowed/);
  });

  it("falls back to solid chrome for low GPU, reduced transparency, reduced motion and forced colors", () => {
    expect(r177).toMatch(/:root\[data-glass="off"\] \.crane-topbar[^{]*\{[^}]*backdrop-filter: none/);
    expect(r177).toMatch(/@media \(prefers-reduced-transparency: reduce\)/);
    expect(r177).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(r177).toMatch(/@media \(forced-colors: active\)/);
  });

  it("keeps Bot mode on Crane's crisp neutral monochrome palette (no borrowed blue or warm paper)", () => {
    expect(r177).toMatch(/\[data-mode-stage="bot"\] \{\s*--bg: #ffffff/);
    // R1i: the caller-less `.crane-unread` pill is gone (Badge is the only count pill); Bot mode's crown accent stays.
    expect(r177).not.toMatch(/\.crane-unread/);
    expect(r177).toMatch(/\[data-mode-stage="bot"\][^}]*--crown:/s);
    expect(r177).not.toMatch(/#1680f3/i);
    expect(r177).not.toMatch(/#f3efe8/i);
  });
});

describe("R17.7 icon de-duplication", () => {
  it("session details tab no longer reuses the 算力舱 gauge", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    const thread = { key: "c/s", roleId: "c", sessionId: "s", title: "T", updated: 1, running: false } as any;
    render(<CodeSidePanel thread={thread} events={[]} running={false} onAddReviewComment={() => {}} />);
    const tab = within(screen.getByRole("tablist", { name: "会话工具" })).getByRole("tab", { name: "会话" });
    expect(tab.querySelector("svg.reicon")).toHaveAttribute("data-icon", "Layout");
  });

  it("each action keeps a single meaning across the app", () => {
    const composer = src("modes/agent/UnifiedComposer.tsx");
    expect(composer).toMatch(/<Inbox aria-hidden \/>暂存当前草稿/);
    expect(composer).not.toMatch(/<Archive /);
    const sidebar = src("modes/agent/ProjectSidebar.tsx");
    expect(sidebar).toMatch(/<ArchiveRestore aria-hidden \/>/);
    expect(sidebar).not.toMatch(/aria-label="打开设置"/);
    const shell = src("components/UnifiedShell.tsx");
    expect(shell).toMatch(/<DatabaseBackup aria-hidden \/>/);
    // iter-1203: the Bot pool item moved with Code 算力舱 into the one 「云栖台」（算力舱 + Bot 库） entry; 补漏 A (user #8):
    // its glyph is now the crane account card (CraneBotAccounts, was UserRoundCog) — still one glyph for "Bot 账号与平台" everywhere.
    expect(src("features/sidebar/ComputeEntry.tsx")).toMatch(/<CraneBotAccounts aria-hidden \/>/);
    expect(src("modes/bot/BotRosterSidebar.tsx")).toMatch(/<CraneBotAccounts aria-hidden className=/);
    expect(src("modes/bot/BotRosterSidebar.tsx")).not.toMatch(/UserRoundCog/);
    const stage = src("modes/bot/BotStage.tsx");
    expect(stage).toMatch(/<AppWindow aria-hidden \/>原生页面/);
    expect(stage).toMatch(/<RotateCcw aria-hidden \/>重试/);
    const inspector = src("modes/bot/BotWorkbench.tsx");
    expect(inspector).toMatch(/crane-web-inspector-policy"><Route aria-hidden \/>/);
    expect(inspector).toMatch(/<ShieldAlert aria-hidden \/>待审批/);
    expect(inspector).not.toMatch(/<RefreshCw aria-hidden \/>从 BotArk 同步/);
  });
});
