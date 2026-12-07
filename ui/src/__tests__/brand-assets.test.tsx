import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VendorBrandIcon } from "../components/BrandIcons.tsx";
import { BRAND_ICONS } from "../generated/brand-icons.ts";
import { resolveBrandSpec } from "../lib/brand-resolver.ts";
import { PLATFORM_CAPABILITIES, getPlatformCapability } from "../modes/bot/platform-capabilities.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("loads only the rendered brand SVG, sharing the request and preserving theme color", async () => {
  const fetchAsset = vi.fn(async (_url: string) => new Response(
    '<svg viewBox="0 0 12 12"><path fill="#000" d="M0 0h12v12z"/></svg>',
  ));
  vi.stubGlobal("fetch", fetchAsset);
  render(<>
    <VendorBrandIcon idOrName="ollama" label="Provider One" />
    <VendorBrandIcon idOrName="ollama" label="Provider Two" />
    <VendorBrandIcon idOrName="__proto__" label="Unknown" />
  </>);
  await waitFor(() => {
    expect(screen.getByRole("img", { name: "Provider One" }).querySelector('path[fill="currentColor"]')).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Provider Two" }).querySelector('path[fill="currentColor"]')).toBeInTheDocument();
  });
  expect(fetchAsset).toHaveBeenCalledTimes(1);
  expect(fetchAsset).toHaveBeenCalledWith(resolveBrandSpec("ollama").svgUrl);
  expect(screen.getByRole("img", { name: "Unknown" }).querySelector("svg")).toBeInTheDocument();
});

it("orders PLATFORM_CAPABILITIES strictly and resolves every preset without fallback", () => {
  const expectedOrder = ["grok", "dot", "antigravity-web", "muse", "hark", "cue", "hermes"];
  expect(Object.keys(PLATFORM_CAPABILITIES)).toEqual(expectedOrder);

  for (const presetId of expectedOrder) {
    const cap = getPlatformCapability(presetId);
    expect(cap).not.toBeNull();
    expect(cap?.label.trim().length).toBeGreaterThan(0);
    expect(cap?.defaultUrl).toMatch(/^https?:\/\//);
    expect(cap?.accessSummary.trim().length).toBeGreaterThan(0);

    const spec = resolveBrandSpec(presetId, BRAND_ICONS);
    expect(spec.fallback).toBe(false);
    expect(spec.svg).toMatch(/^<svg /);
  }

  const agyCap = getPlatformCapability("antigravity-web");
  expect(agyCap?.label).toBe("Antigravity");
  expect(resolveBrandSpec("antigravity-web", BRAND_ICONS).key).toBe("antigravity-color");
});

it("maps crane ids to crane-color and IM/dev/platform ids to official marks (no hand-drawn SVGs)", () => {
  for (const id of ["crane", "crane-role", "crane-app", "crane-color"]) {
    const spec = resolveBrandSpec(id, BRAND_ICONS);
    expect(spec.key).toBe("crane-color");
    expect(spec.fallback).toBe(false);
    expect(spec.mono).toBe(false);
    expect(spec.svg).toMatch(/^<svg /);
    expect(spec.svg).toContain("data:image/png;base64,");
  }

  // icons2: official marks only. Instabox = instabox.sh favicon (raster); vps = neutral server glyph;
  // OpenBot (generic agent mode, no official mark) = neutral fallback (Cpu glyph in VendorBrandIcon).
  const instabox = resolveBrandSpec("instabox", BRAND_ICONS);
  expect(instabox.key).toBe("instabox-color");
  expect(instabox.fallback).toBe(false);
  expect(instabox.svg).toContain("data:image/png;base64,");
  expect(resolveBrandSpec("vps", BRAND_ICONS).key).toBe("vps-color");
  expect(resolveBrandSpec("openbot", BRAND_ICONS).fallback).toBe(true);
  for (const [alias, expectedKey] of [
    ["slack-socket", "slack-color"], ["telegram", "telegram-color"], ["discord", "discord-color"],
    ["feishu", "lark-color"], ["lark", "lark-color"], ["github", "github"], ["gitlab", "gitlab-color"],
    ["gitea", "gitea-color"], ["linear", "linear-color"], ["mcp", "mcp"], ["wecom", "wecom-color"],
    ["dingtalk", "dingtalk-color"], ["wechat", "wechat-color"], ["tokenrhythm", "tokenrhythm-color"],
    ["raccoon", "raccoon-color"], ["officeace", "raccoon-color"],
  ] as const) {
    const spec = resolveBrandSpec(alias, BRAND_ICONS);
    expect(spec.key, alias).toBe(expectedKey);
    expect(spec.fallback, alias).toBe(false);
  }
});

it("resolves Bot platforms to their official marks (icons: ChatGPT for Dot, official Hark/Muse/Grok)", () => {
  const dot = resolveBrandSpec("dot", BRAND_ICONS);
  expect(dot.key).toBe("chatgpt");
  expect(dot.fallback).toBe(false);
  expect(dot.mono).toBe(true);
  expect(dot.svg).toContain('viewBox="0 0 180 180"');

  const hark = resolveBrandSpec("hark", BRAND_ICONS);
  expect(hark.key).toBe("hark");
  expect(hark.fallback).toBe(false);
  expect(hark.mono).toBe(true);
  expect(hark.svg).toContain('fill="currentColor"');

  const muse = resolveBrandSpec("muse", BRAND_ICONS);
  expect(muse.key).toBe("muse-color");
  expect(muse.fallback).toBe(false);
  expect(muse.svg).toContain("data:image/png;base64,");

  const grok = resolveBrandSpec("grok", BRAND_ICONS);
  expect(grok.key).toBe("grok-color");
  expect(grok.mono).toBe(false);
});

it("applies --cr-r-1 radius and crisp anti-aliased classes to raster brand <img> icons", () => {
  render(<VendorBrandIcon idOrName="crane-color" label="Crane App" />);
  const img = screen.getByRole("img", { name: "Crane App" }).querySelector("img");
  expect(img).toBeInTheDocument();
  expect(img).toHaveClass("rounded-[var(--cr-r-1)]", "object-contain", "antialiased");
});

it("covers all G2 brand icon targets in BRAND_ICONS without fallback", () => {
  const g2Targets = [
    "codex", "claude", "grok", "gemini", "antigravity", "agy-cli",
    "kiro", "workbuddy", "workbuddy-ai", "raccoon", "trae-cn", "trae-global",
    "codearts", "officeace", "minimax-code", "minimax-code-global",
    "zcode", "qoder", "kimi", "minimax", "copilot", "zed", "factory", "mimo",
    "magpie", "openrouter", "deepseek", "nvidia", "kilo", "tokenrhythm",
    "xai", "volcengine", "hunyuan", "stepfun", "groq", "mistral",
    "hark", "muse", "dot", "hermes", "cue",
    "github", "gitlab", "feishu", "slack", "telegram", "discord",
    "cursor", "qwen", "glm", "anthropic", "openai", "moonshot",
    "zhipu", "siliconflow", "dashscope", "ollama",
    "crane", "crane-role", "crane-app", "instabox", "vps",
  ];

  for (const key of g2Targets) {
    const spec = resolveBrandSpec(key, BRAND_ICONS);
    expect(spec.fallback, `fallback used for ${key}`).toBe(false);
    expect(spec.svg, `missing svg for ${key}`).toMatch(/^<svg /);
  }
});
