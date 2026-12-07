import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Dialog } from "../components/ui/Dialog.tsx";

const stylesDir = resolve(process.cwd(), "src/styles");
const tokensCss = readFileSync(resolve(stylesDir, "tokens.css"), "utf8");
const modesCss = readFileSync(resolve(stylesDir, "modes.css"), "utf8");
const r176Css = readFileSync(resolve(stylesDir, "r176.css"), "utf8");
const workspaceCss = readFileSync(resolve(stylesDir, "workspace.css"), "utf8");
// R1i: count / status pills moved to the Badge primitive (`.crane-unread`, `.crane-thread-pill` → badge.css).
const badgeCss = readFileSync(resolve(process.cwd(), "src/components/ui/badge.css"), "utf8");
const allStyles = [
  { name: "tokens.css", css: tokensCss },
  { name: "modes.css", css: modesCss },
  { name: "r176.css", css: r176Css },
  { name: "workspace.css", css: workspaceCss },
];
const designPath = resolve(process.cwd(), "..", "DESIGN.md");
// DESIGN.md is prose that mirrors tokens.css; its sync check only applies while the doc exists.
const designDoc = existsSync(designPath) ? readFileSync(designPath, "utf8") : null;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Wave 3 Design System Craft & Browser Surfaces", () => {
  it("uses perceptually uniform oklab for all color-mix() calls with zero srgb or neutral oklch", () => {
    for (const { name, css } of allStyles) {
      expect(css, `${name} must not contain color-mix(in srgb`).not.toMatch(/color-mix\(\s*in\s+srgb\b/i);
      expect(css, `${name} must not contain color-mix(in oklch`).not.toMatch(/color-mix\(\s*in\s+oklch\b/i);
    }
    expect(tokensCss).toMatch(/color-mix\(\s*in\s+oklab,/);
    expect(modesCss).toMatch(/color-mix\(\s*in\s+oklab,/);
    expect(r176Css).toMatch(/color-mix\(\s*in\s+oklab,/);
    expect(tokensCss).not.toMatch(/gradient\(/i);
  });

  it("defines browser surface tokens: selection, caret-color, link underlines, and tabular-nums", () => {
    expect(tokensCss).toContain("--selection-bg-light:");
    expect(tokensCss).toContain("--selection-bg-dark:");
    expect(tokensCss).toContain("--selection-bg:");
    expect(tokensCss).toMatch(/::selection\s*\{[^}]*background:\s*var\(--selection-bg\)/s);
    expect(modesCss).toMatch(/\[data-mode-stage="bot"\][^}]*--selection-bg:\s*color-mix\(in oklab,\s*var\(--crown\)/s);

    // R1-07: the shadowed @layer copy (var(--accent)) was pruned; the effective root definition is the unlayered re-point moved from system.css.
    expect(tokensCss).toContain("--caret-color: var(--cr-accent);");
    expect(modesCss).toMatch(/\[data-mode-stage="bot"\][^}]*--caret-color:\s*var\(--crown\)/s);
    expect(tokensCss).toMatch(/input,\s*textarea,\s*\[contenteditable="true"\]\s*\{[^}]*caret-color:\s*var\(--caret-color\)/s);

    expect(tokensCss).toMatch(/:where\(a\)\s*\{[^}]*text-underline-offset:\s*0\.18em;[^}]*text-decoration-thickness:\s*from-font;/s);
    expect(tokensCss).toMatch(/\.prose-crane a\s*\{[^}]*text-underline-offset:\s*0\.18em;[^}]*text-decoration-thickness:\s*from-font;/s);

    expect(tokensCss).toMatch(/\.crane-botpool-stat b\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
    expect(r176Css).toMatch(/\.crane-bl-time\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
    expect(badgeCss).toMatch(/\.crane-ui-badge\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
    expect(modesCss).toMatch(/\.crane-code-tab-count\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
    expect(r176Css).toMatch(/\.crane-sr-count\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
    expect(r176Css).toMatch(/\.crane-bl-count\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
  });

  it("enforces dark-mode optical compensation, 72ch measure, text-wrap, and WCAG 1.4.12 spacing resilience", () => {
    expect(tokensCss).toMatch(/:root\[data-theme="dark"\] \.prose-crane\s*\{[^}]*line-height:\s*1\.72;[^}]*letter-spacing:\s*0\.006em;/s);
    expect(r176Css).toMatch(/:root\[data-theme="dark"\] \.crane-bot-turn-bubble\s*\{[^}]*line-height:\s*1\.72;[^}]*letter-spacing:\s*0\.006em;/s);
    expect(tokensCss).toMatch(/\.prose-crane > p,\s*\.prose-crane > ul,\s*\.prose-crane > ol,\s*\.prose-crane > blockquote\s*\{[^}]*max-width:\s*72ch;/s);

    expect(tokensCss).toMatch(/dialog h1\s*\{[^}]*text-wrap:\s*balance;/s);
    expect(tokensCss).toMatch(/\.crane-empty-title\s*\{[^}]*text-wrap:\s*balance;/s);
    expect(r176Css).toMatch(/\.crane-native-feedback h2\s*\{[^}]*text-wrap:\s*balance;/);
    expect(r176Css).toMatch(/\.crane-bi-hint\s*\{[^}]*text-wrap:\s*pretty;/);
    // R1i S-4: no element has carried `.crane-empty-sub` since before R1i (EmptyState body text is plain children),
    // so the rule this line used to check was dead CSS and was deleted; assert it stays gone from every stylesheet
    // instead of asserting a property on a selector that matches nothing.
    for (const file of readdirSync(stylesDir).filter((name) => name.endsWith(".css"))) {
      expect(readFileSync(resolve(stylesDir, file), "utf8"), `${file} still defines .crane-empty-sub`).not.toContain(".crane-empty-sub");
    }
    expect(modesCss).toMatch(/\.crane-bot-about-desc\s*\{[^}]*text-wrap:\s*pretty;/);

    expect(tokensCss).toMatch(/\.crane-botpool-status\s*\{[^}]*min-height:\s*20px;/);
    expect(r176Css).toMatch(/\.crane-bi-chip\s*\{[^}]*min-height:\s*20px;/);
    expect(badgeCss).toMatch(/\.crane-ui-badge--status\s*\{[^}]*min-height:\s*18px;/s);
    expect(r176Css).toMatch(/\.crane-dcard-head\s*\{[^}]*min-height:\s*32px;/);
    expect(tokensCss).toMatch(/\.crane-starter-chip\s*\{[^}]*min-height:\s*32px;/s);
    expect(modesCss).toMatch(/\.crane-bot-tab\s*\{[^}]*min-height:\s*30px;/s);
    expect(r176Css).toMatch(/\.crane-glide-tabs \.crane-bot-tab\s*\{[^}]*min-height:\s*30px;/);
    expect(modesCss).toMatch(/\.crane-code-tab\s*\{[^}]*min-height:\s*40px;/s);
  });

  it("includes Bluma tactile --raise highlights, exit-faster dialog timings, and Wave 3 primitives", () => {
    expect(tokensCss).toContain("--raise-light:");
    expect(tokensCss).toContain("--raise-dark:");
    expect(tokensCss).toContain("--raise:");
    expect(tokensCss).toMatch(/\.crane-composer-card\s*\{[^}]*var\(--raise\)/s);
    expect(modesCss).toMatch(/\[data-mode-stage="code"\] \.crane-composer-card\s*\{[^}]*var\(--raise\)/s);
    expect(modesCss).toMatch(/\[data-mode-stage="bot"\] \.crane-composer-card\s*\{[^}]*var\(--raise\)/s);
    expect(workspaceCss).toMatch(/\.crane-composer-card\s*\{[^}]*var\(--raise\)/s);
    expect(r176Css).toMatch(/\[data-mode-stage="bot"\] \.crane-bot-capsule-composer\s*\{[^}]*var\(--raise\)/s);
    expect(r176Css).toMatch(/\.crane-glide-thumb\s*\{[^}]*var\(--raise\)/s);
    expect(r176Css).toMatch(/\.crane-seg-item\[aria-checked="true"\]\s*\{[^}]*var\(--raise\)/);

    expect(tokensCss).toMatch(/dialog\[data-closing\],\s*dialog\[data-closing\]::backdrop\s*\{[^}]*transition-duration:\s*var\(--dur-fast\);/s);

    const wave3Classes = [
      ".crane-voice-btn",
      '.crane-voice-btn[data-voice-state="listening"]',
      '.crane-voice-btn[data-voice-state="waking"]',
      '.crane-voice-btn[data-voice-state="thinking"]',
      ".crane-voice-caret",
      ".crane-voice-bar",
      "--voice-level",
      ".crane-voice-spark",
      ".crane-voice-interim",
      ".crane-voice-cancel",
      ".crane-voice-status",
      ".crane-voice-status-dismiss",
      '.crane-voice-status[data-tone="info"]',
      '.crane-voice-status[data-tone="warn"]',
      '.crane-voice-status[data-tone="error"]',
      ".crane-empty-hero",
      ".crane-empty-title",
      ".crane-starter-chips",
      ".crane-starter-chip",
      ".crane-bot-hero-btn",
      ".crane-bot-hero-inner",
      ".crane-composer-hints",
      ".crane-msg-toolbar",
      ".crane-msg-copy-btn",
    ];
    for (const selector of wave3Classes) {
      expect(tokensCss, `tokens.css missing ${selector}`).toContain(selector);
    }

    expect(tokensCss).toMatch(/@media\s*\(hover:\s*none\)\s*\{[^}]*\.crane-msg-copy-btn\s*\{[^}]*opacity:\s*1;/s);
    expect(tokensCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.crane-voice-btn/s);
    expect(tokensCss).toMatch(/@media\s*\(forced-colors:\s*active\)\s*\{[^}]*\.crane-voice-btn/s);
  });

  // R2b-1: CraneDialog became ui/Dialog and the deprecated, caller-less `subtitle` prop was removed; the dialog still
  // renders only its title (no secondary line) — asserted on the header's text instead of on an ignored prop.
  it("keeps Dialog aria-label='关闭弹窗', renders no subtitle line, and keeps close flow intact", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Dialog open onClose={onClose} title="设计系统检查">
        <p>正文内容</p>
      </Dialog>,
    );
    const closeBtn = screen.getByRole("button", { name: "关闭弹窗" });
    expect(closeBtn).toBeInTheDocument();
    expect(screen.getByText("设计系统检查")).toBeInTheDocument();
    const heading = screen.getByRole("heading", { name: "设计系统检查" });
    expect(heading.parentElement?.textContent).toBe("设计系统检查");

    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <Dialog open={false} onClose={onClose} title="设计系统检查">
        <p>正文内容</p>
      </Dialog>,
    );
    expect(screen.queryByText("设计系统检查")).not.toBeInTheDocument();
  });

  it.skipIf(designDoc === null)("documents dual visual worlds, oklab rules, voice caret states, and anti-slop rules in DESIGN.md", () => {
    expect(designDoc).toContain("Code Mode");
    expect(designDoc).toContain("Bot Mode");
    expect(designDoc).toContain("oklab");
    expect(designDoc).toContain("565837690");
    expect(designDoc).toContain("--selection-bg");
    expect(designDoc).toContain("--caret-color");
    expect(designDoc).toContain("1.72");
    expect(designDoc).toContain("72ch");
    expect(designDoc).toContain("WCAG 1.4.12");
    expect(designDoc).toContain("Voice Caret");
    for (const state of ["idle", "waking", "listening", "thinking", "settling", "mic-blocked", "mic-lost", "nothing-heard"]) {
      expect(designDoc).toContain(state);
    }
  });
});
