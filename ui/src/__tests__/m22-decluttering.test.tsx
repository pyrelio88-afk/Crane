import React from "react";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { SlashTemplateMenu } from "../components/SlashTemplateMenu.tsx";
import { BotMentionMenu } from "../components/BotMentionMenu.tsx";
import { CommandPaletteModal, EvaluationRunnerModal } from "../components/FlowDownKit.tsx";
import { ComposerApprovalDeck } from "../components/ComposerApprovalDeck.tsx";
import { PairingGate } from "../components/PairingGate.tsx";
import { AgentThreadView } from "../modes/agent/AgentThreadView.tsx";
import { CodeSidePanel } from "../modes/agent/CodeChrome.tsx";
import { useAppStore } from "../store/app-store.ts";

const EXCLUDED_COMPONENTS = new Set([
  "CraneBotAvatar.tsx",
]);

function collectOwnedTsxFiles(): Array<{ path: string; content: string }> {
  const root = process.cwd();
  const appPath = resolve(root, "src/App.tsx");
  const compDir = resolve(root, "src/components");
  const agentDir = resolve(root, "src/modes/agent");
  // R2b-1: the shared dialog moved into the primitives (components/ui/Dialog.tsx); the primitives are scanned too.
  const primitivesDir = resolve(root, "src/components/ui");
  const files = [
    appPath,
    ...readdirSync(compDir)
      .filter((f) => f.endsWith(".tsx") && !EXCLUDED_COMPONENTS.has(f))
      .map((f) => resolve(compDir, f)),
    ...readdirSync(primitivesDir)
      .filter((f) => f.endsWith(".tsx"))
      .map((f) => resolve(primitivesDir, f)),
    ...readdirSync(agentDir)
      .filter((f) => f.endsWith(".tsx"))
      .map((f) => resolve(agentDir, f)),
  ];
  return files.map((filePath) => ({
    path: filePath.replace(`${root}\\`, "").replace(`${root}/`, "").replace(/\\/g, "/"),
    content: readFileSync(filePath, "utf8"),
  }));
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([]),
      json: async () => [],
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAppStore.setState({
    paletteOpen: false,
    evalOpen: false,
    approvals: [],
  });
});

describe("M2.2 Shell, Code Workspace & Modals Decluttering", () => {
  it("enforces the visual rules across the shell, Code views and shared dialogs", () => {
    const files = collectOwnedTsxFiles();
    expect(files.map(({ path }) => path)).toEqual(expect.arrayContaining([
      "src/App.tsx",
      "src/components/UnifiedShell.tsx",
      "src/components/ui/Dialog.tsx",
      "src/components/FlowDownKit.tsx",
      "src/modes/agent/AgentModeWorkspace.tsx",
      "src/modes/agent/AgentWorkbench.tsx",
      "src/modes/agent/AgentThreadView.tsx",
      "src/modes/agent/ProjectSidebar.tsx",
    ]));

    const forbiddenPatterns: Array<[string, RegExp, { skipFiles?: Set<string> }?]> = [
      ["shadow-*", /\bshadow-/],
      ["drop-shadow-*", /\bdrop-shadow-/],
      ["bg-gradient-*", /\bbg-gradient-/],
      ["backdrop-blur-*", /\bbackdrop-blur-/],
      ["crane-material-*", /\bcrane-material-/],
      ["subtitle=", /\bsubtitle=/],
      ["crane-empty-art", /crane-empty-art/],
      ["crane-empty-sub", /crane-empty-sub/],
      ["crane-palette-foot", /crane-palette-foot/],
      ["crane-palette-empty-sub", /crane-palette-empty-sub/],
      ["crane-eval-ghost", /crane-eval-ghost/],
      ["crane-eval-empty-sub", /crane-eval-empty-sub/],
      ["crane-composer-hints", /crane-composer-hints/],
      ["crane-form-foot-hint", /crane-form-foot-hint/],
      ["<hr>", /<hr\b/],
      ["还没有会话", /还没有会话/],
      ["Cascadia Mono", /Cascadia Mono/],
      [["bg", "white"].join("-"), new RegExp(`\\b${["bg", "white"].join("-")}\\b`)],
      [`hover:${["brightness", "95"].join("-")}`, new RegExp(`hover:${["brightness", "95"].join("-")}`)],
      ["raw <svg>", /<svg\b/, { skipFiles: new Set(["src/components/BrandIcons.tsx"]) }],
      ["chrome ×", />×<|>×\s*<\/span>|\s×\s/],
      [["border", "dashed"].join("-"), new RegExp(`\\b${["border", "dashed"].join("-")}\\b`)],
      [["divide", "y"].join("-"), new RegExp(`\\b${["divide", "y"].join("-")}\\b`)],
      [["ri", "ng-*"].join(""), new RegExp(`\\b${["ri", "ng-"].join("")}`)],
      [["transition", "shadow"].join("-"), new RegExp(`\\b${["transition", "shadow"].join("-")}\\b`)],
      ["icon size override", /\bh-(?:3|3\.5)\s+w-(?:3|3\.5)\b/],
      [
        "non-tier rounded",
        // explicit allow-list (R1c fix N-1): the radius tiers in use + the two semantic tokens; --cr-r-1 only for frozen BrandIcons
        /(?<=["'`\s])rounded(?=["'`\s])|\brounded-(?:xs|sm|md|lg|xl|2xl|3xl)\b|rounded-\[(?!var\(--(?:radius-(?:sm|lg|full|bubble|code)|cr-r-1)\)\])[^\]]+\]/,
      ],
    ];

    const violations: string[] = [];
    for (const file of files) {
      const lines = file.content.split(/\r?\n/);
      lines.forEach((line, i) => {
        for (const [label, re, opts] of forbiddenPatterns) {
          if (opts?.skipFiles?.has(file.path)) continue;
          if (re.test(line)) {
            violations.push(`${file.path}:${i + 1} [${label}] ${line.trim()}`);
          }
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("uses Geist Mono in TerminalOutput, ArrowUp icon in UnifiedComposer, and keeps R4 & diff-tree contracts intact", () => {
    const root = process.cwd();
    const term = readFileSync(resolve(root, "src/modes/agent/TerminalOutput.tsx"), "utf8");
    expect(term).toContain("Geist Mono");
    expect(term).not.toContain("Cascadia Mono");

    const composer = readFileSync(resolve(root, "src/modes/agent/UnifiedComposer.tsx"), "utf8");
    expect(composer).toContain("<ArrowUp aria-hidden />");
    expect(composer).not.toContain(">↑ {filePath}<");

    const workbench = readFileSync(resolve(root, "src/modes/agent/AgentWorkbench.tsx"), "utf8");
    expect(workbench).toContain("暂无未提交的文件变更");

    const sidebar = readFileSync(resolve(root, "src/modes/agent/ProjectSidebar.tsx"), "utf8");
    expect(sidebar).toContain("crane-thread-actions");
    expect(sidebar).toContain("crane-hover-row");
  });

  it("neutralizes xterm scroll shadows, reinforces pill buttons, and removes dashed/stacked CSS edges", () => {
    const stylesDir = resolve(process.cwd(), "src/styles");
    const systemCss = readFileSync(resolve(stylesDir, "system.css"), "utf8");
    const r176Css = readFileSync(resolve(stylesDir, "r176.css"), "utf8");
    const r177Css = readFileSync(resolve(stylesDir, "r177.css"), "utf8");
    const r178Css = readFileSync(resolve(stylesDir, "r178.css"), "utf8");
    const r179Css = readFileSync(resolve(stylesDir, "r179.css"), "utf8");

    expect(systemCss).toMatch(/\.xterm \.xterm-scrollable-element > \.shadow[\s\S]*?display:\s*none !important;\s*box-shadow:\s*none !important;/);
    expect(systemCss).toMatch(/\.crane-primary[\s\S]*?\.crane-secondary[\s\S]*?border-radius:\s*var\(--radius-full\);/);
    // R1c fix N-6: .crane-empty-inline was deleted (R1-10), so the old rule-scoped check could never fail; r178 carries no dashed edge at all
    expect(r178Css).not.toMatch(/border(?:-[a-z]+)*\s*:[^;}]*\bdashed\b/);
    expect(r179Css).not.toMatch(/\.crane-swatch-custom-row\s*\{[^}]*border-top:\s*1px dashed/);
    expect(r176Css).not.toMatch(/\.crane-diff-tree\s*\{[^}]*border:\s*1px solid var\(--line\)/);
    expect(r177Css).not.toContain(".crane-dcards::before");
  });

  it("keeps tool output and failed status accessible without nested transcript cards", () => {
    const thread = { key: "coder/demo", roleId: "coder", sessionId: "demo", title: "测试", updated: 1, running: false };
    render(<AgentThreadView thread={thread} running={false} events={[
      { id: 1, type: "tool_call", call: { id: "one", name: "read", args: { path: "fixture.txt" } } },
      { id: 2, type: "tool_result", callId: "one", ok: false, output: "文件不存在" },
    ]} />);
    const summary = screen.getByText("fixture.txt").closest("summary")!;
    const detail = summary.closest("details")!;
    expect(within(summary).getByText("失败")).toBeInTheDocument();
    fireEvent.click(summary);
    expect(detail).toHaveAttribute("open");
    expect(within(detail).getByText("文件不存在")).toBeVisible();
    expect(detail).not.toHaveClass("border");
  });

  it("omits empty inspector groups while keeping the environment and Diff entry", () => {
    const thread = { key: "coder/demo", roleId: "coder", sessionId: "demo", title: "测试", updated: 1, running: false };
    render(<CodeSidePanel thread={thread} events={[]} running={false} onAddReviewComment={() => {}} />);
    const details = within(screen.getByTestId("session-details"));
    expect(details.getByRole("region", { name: "环境" })).toBeVisible();
    expect(details.getByRole("button", { name: "打开改动" })).toBeVisible();
    for (const name of ["上下文", "计划", "任务", "子代理", "连接器"]) expect(details.queryByRole("region", { name })).toBeNull();
  });

  it("renders decluttered SlashTemplateMenu and BotMentionMenu without keyboard tutorial bars", () => {
    const { container: slashContainer, rerender } = render(
      <SlashTemplateMenu filter="/" onSelect={() => {}} />,
    );
    expect(screen.getByRole("listbox", { name: "快捷模板" })).toBeInTheDocument();
    expect(slashContainer.textContent).not.toContain("↑↓ 选择");
    expect(slashContainer.textContent).not.toContain("Esc 关闭");

    rerender(<SlashTemplateMenu filter="/nonexistent" onSelect={() => {}} />);
    expect(screen.getByText("没有匹配「/nonexistent」的模板")).toBeInTheDocument();
    expect(slashContainer.textContent).not.toContain("Esc 关闭");

    const { container: mentionContainer } = render(
      <BotMentionMenu
        bots={[
          {
            id: "b1",
            name: "Grok",
            kind: "account",
            platformId: "grok",
          } as any,
        ]}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByRole("listbox", { name: "派发给 Bot" })).toBeInTheDocument();
    expect(mentionContainer.textContent).not.toContain("↑↓ 选择");
    expect(mentionContainer.textContent).not.toContain("Esc 关闭");
  });

  it("renders decluttered CommandPaletteModal, EvaluationRunnerModal, ComposerApprovalDeck, and PairingGate", () => {
    useAppStore.setState({ paletteOpen: true, mode: "code" });
    render(<CommandPaletteModal />);
    expect(document.querySelector(".crane-palette-foot")).toBeNull();
    expect(document.querySelector(".crane-palette-sub")).toBeNull();
    expect(screen.getByText("打开 Code 算力舱与额度")).toBeInTheDocument();
    cleanup();

    useAppStore.setState({ paletteOpen: false, evalOpen: true });
    render(<EvaluationRunnerModal />);
    expect(document.querySelector(".crane-eval-ghost")).toBeNull();
    expect(document.querySelector(".crane-eval-empty-sub")).toBeNull();
    expect(screen.getByRole("button", { name: "开始并行对比" })).toBeInTheDocument();
    cleanup();

    useAppStore.setState({
      evalOpen: false,
      approvals: [
        {
          requestId: "req-1",
          roleId: "coder",
          sessionId: "s1",
          risk: "exec",
          call: { id: "c1", name: "bash", args: { command: "echo ok" } },
          reason: "exec command",
          createdAt: Date.now(),
        } as any,
      ],
    });
    const { container: deckContainer } = render(<ComposerApprovalDeck />);
    expect(deckContainer.querySelector(".crane-material-regular")).toBeNull();
    expect(screen.getByRole("button", { name: /允许一次/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /拒绝/ })).toBeInTheDocument();
    cleanup();

    const { container: pairContainer } = render(<PairingGate onPaired={() => {}} />);
    expect(pairContainer.querySelector(`.${["shadow", "xl"].join("-")}`)).toBeNull();
    expect(pairContainer.textContent).not.toContain("本机 127.0.0.1 访问自动免码直连");
    expect(screen.getByRole("heading", { name: "设备配对" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "配对码" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "设备名称" })).toBeInTheDocument();
  });

  it("renders PersonaAvatar platform badge with zero-shadow outline cutout instead of ring utilities", async () => {
    const { PersonaAvatar } = await import("../components/BrandIcons.tsx");
    const { container } = render(<PersonaAvatar id="b1" name="Grok" presetId="grok" showPlatformBadge={true} />);
    expect(container.querySelector(`[class*="${["ri", "ng-"].join("")}"]`)).toBeNull();
    const badge = container.querySelector(".outline-1");
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveClass("outline", "outline-[var(--surface)]");
  });
});
