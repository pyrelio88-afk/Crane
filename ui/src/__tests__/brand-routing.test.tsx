import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PersonaAvatar, VendorBrandIcon } from "../components/BrandIcons.tsx";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { resolveBrandSpec } from "../lib/brand-resolver.ts";
import { cleanSvg } from "../lib/clean-brand-svg.mjs";
import { BRAND_ICONS } from "../generated/brand-icons.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["deepseek-anthropic", "deepseek-color"],
  ["kimi-code-anthropic-cn", "kimi"],
  ["kimi-code-anthropic-intl", "kimi"],
  ["minimax-m-plan-anthropic", "minimax-color"],
  ["mimo-token-plan-anthropic-cn", "xiaomimimo"],
  ["mimo-token-plan-anthropic-sgp", "xiaomimimo"],
  ["mimo-token-plan-anthropic-ams", "xiaomimimo"],
])("shows the provider, not the wire protocol, for %s", (route, key) => {
  expect(resolveBrandSpec(route)).toMatchObject({ key, fallback: false });
  expect(resolveBrandSpec(route, BRAND_ICONS)).toMatchObject({ key, fallback: false, svg: BRAND_ICONS[key].svg });
});

it("does not invent a vendor from a custom name or partial token", () => {
  for (const name of ["openbot", "personalized", "animal", "My Claude", "custom-openai", "mask", "fetch", "unknown-anthropic", "opencode-devin-auth"]) {
    expect(resolveBrandSpec(name).fallback, name).toBe(true);
    expect(resolveBrandSpec(name, BRAND_ICONS).fallback, name).toBe(true);
  }
});

it("retains registered plugins, model families and platform identities", () => {
  for (const [id, key] of [["anthropic", "anthropic"], ["claude-agent-acp", "claude-color"], ["codex-acp", "codex-color"],
    ["opencode-kiro-auth", "kiro-color"], ["factory-droid", "factory"], ["mcp-filesystem", "mcp"],
    ["gpt-4o", "openai"], ["claude-sonnet-4-5", "claude-color"], ["dot", "chatgpt"], ["crane-app", "crane-color"]]) {
    expect(resolveBrandSpec(id, BRAND_ICONS), id).toMatchObject({ key, fallback: false });
  }
});

it("preserves only literal brand root paint; monochrome follows the theme", () => {
  for (const [id, fill] of [["telegram", "#26A5E4"], ["discord", "#5865F2"], ["whatsapp", "#25D366"],
    ["wechat", "#07C160"], ["forgejo", "#FB923C"], ["linear", "#5E6AD2"], ["vps", "none"]]) {
    const svg = resolveBrandSpec(id, BRAND_ICONS).svg!;
    expect(svg.slice(0, svg.indexOf(">")), id).toContain('fill="' + fill + '"');
  }
  expect(cleanSvg('<svg fill="url(#paint)"><path/></svg>', false)).not.toContain("url(");
  expect(cleanSvg('<svg fill="#ffffff"><path/></svg>', true)).toContain('fill="currentColor"');
});

it("preserves the actual lazy SVG root paint without changing the icon label", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response('<svg fill="#26A5E4" viewBox="0 0 24 24"><path d="M1 1h12v12z"/></svg>')));
  render(<VendorBrandIcon idOrName="telegram" label="Telegram" />);
  await waitFor(() => expect(screen.getByRole("img", { name: "Telegram" }).querySelector("svg")).toHaveAttribute("fill", "#26A5E4"));
});

it("falls back to the original plush face on an unreadable photo and accepts a replacement", () => {
  const bad = "data:image/png;base64,AAAA";
  const next = "data:image/webp;base64,BBBB";
  const { container, rerender } = render(<CraneBotAvatar seed="a" shape="crane" avatar={bad} still />);
  fireEvent.error(container.querySelector("img")!);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector('[data-shape="crane"] [data-avatar-bitmap="body"]')).toBeInTheDocument();
  rerender(<CraneBotAvatar seed="a" shape="crane" avatar={next} still />);
  expect(container.querySelector("img")).toHaveAttribute("src", next);
});

it("keeps the persona accessible after failure, with no broken-image retry or guessed badge", () => {
  const { container, rerender } = render(<PersonaAvatar name="Grok" kind="api" avatar="data:image/png;base64,AAAA"
    showPlatformBadge avatarShape="star" decorative={false} isPaused />);
  fireEvent.error(screen.getByRole("img", { name: "Grok" }));
  expect(screen.getByRole("img", { name: "Grok" }).querySelector('[data-shape="star"]')).toBeInTheDocument();
  expect(container.querySelector("img")).toBeNull();
  rerender(<PersonaAvatar name="Grok" avatar="data:image/jpeg;base64,BBBB" decorative={false} />);
  expect(screen.getByRole("img", { name: "Grok" })).toHaveAttribute("src", "data:image/jpeg;base64,BBBB");
});
