import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { SettingsModal } from "../components/FlowDownKit.tsx";
import { VendorBrandIcon } from "../components/BrandIcons.tsx";
import {
  applyTypographyToDocument,
  FONT_OVERRIDE_STORAGE_KEY,
  FONT_STORAGE_KEY,
  initSavedAppearance,
} from "../lib/appearance.ts";
import { useAppStore } from "../store/app-store.ts";

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.font;
  document.documentElement.style.removeProperty("--font-ui");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAppStore.setState({ settingsOpen: false, paired: false });
});

describe("M2.1 Visual Foundation", () => {
  it("supports Geist and Open Runde in SettingsModal, persists open-runde via localStorage while sending 'system' to Core, and clears override on other choices", async () => {
    const patchCalls: any[] = [];
    let serverFont = "system";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/settings" && init?.method === "PATCH") {
          const body = JSON.parse(String(init.body || "{}"));
          patchCalls.push(body);
          serverFont = body.values.font;
          return {
            ok: true,
            text: async () => JSON.stringify({ revision: (body.revision ?? 0) + 1, values: body.values }),
          };
        }
        if (url === "/api/settings") {
          return {
            ok: true,
            text: async () =>
              JSON.stringify({
                revision: 1,
                values: { theme: "light", language: "zh-CN", font: serverFont, fontSize: 15, serverName: "Crane" },
              }),
          };
        }
        return { ok: true, text: async () => JSON.stringify([]) };
      }),
    );

    useAppStore.setState({ settingsOpen: true });
    const { unmount } = render(<SettingsModal />);

    const fontSelect = (await screen.findByLabelText("字体家族")) as HTMLSelectElement;
    const optionValues = [...fontSelect.options].map((o) => o.value);
    expect(optionValues).toEqual(["system", "open-runde", "mono", "serif", "dyslexic"]);
    expect(fontSelect.options[0].textContent).toContain("Geist");
    expect(fontSelect.options[1].textContent).toContain("Open Runde");
    expect(fontSelect.options[2].textContent).toContain("Geist Mono");

    // Select Open Runde: updates DOM & localStorage override, sends "system" to Core
    fireEvent.change(fontSelect, { target: { value: "open-runde" } });
    expect(document.documentElement.dataset.font).toBe("open-runde");
    expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe("var(--cr-font-runde)");
    expect(localStorage.getItem(FONT_OVERRIDE_STORAGE_KEY)).toBe("open-runde");
    expect(localStorage.getItem(FONT_STORAGE_KEY)).toBe("open-runde");
    await waitFor(() => expect(patchCalls.length).toBeGreaterThanOrEqual(1));
    expect(patchCalls.at(-1).values.font).toBe("system");

    // Simulate reload: initSavedAppearance + SettingsModal hydration keeps "open-runde"
    unmount();
    delete document.documentElement.dataset.font;
    document.documentElement.style.removeProperty("--font-ui");
    initSavedAppearance();
    expect(document.documentElement.dataset.font).toBe("open-runde");

    render(<SettingsModal />);
    const reloadedSelect = (await screen.findByLabelText("字体家族")) as HTMLSelectElement;
    await waitFor(() => expect(reloadedSelect.value).toBe("open-runde"));

    // Select Geist Mono: clears local override and sends "mono" to Core
    fireEvent.change(reloadedSelect, { target: { value: "mono" } });
    expect(document.documentElement.dataset.font).toBe("mono");
    expect(localStorage.getItem(FONT_OVERRIDE_STORAGE_KEY)).toBeNull();
    await waitFor(() => expect(patchCalls.at(-1).values.font).toBe("mono"));
  });

  it("renders Cpu Reicon Outline fallback for unknown brand without shadow-2xs or stray radii", () => {
    const { container } = render(<VendorBrandIcon idOrName="__unknown_vendor__" label="Unknown" />);
    const outer = container.firstElementChild as HTMLElement;
    expect(outer.className).not.toContain("shadow-2xs");
    expect(outer.className).toContain("rounded-[var(--cr-r-1)]");
    const svg = screen.getByRole("img", { name: "Unknown" }).querySelector("svg.reicon");
    expect(svg).toBeInTheDocument();
    expect(svg).toHaveAttribute("data-icon", "Cpu");
  });

  it("enforces zero gradients, zero blurs, zero SVG data URIs, distinct light hover vs active, and <= 3 radius tiers in CSS", () => {
    const cssFiles = [
      "src/styles/tokens.css",
      "src/styles/workspace.css",
      "src/styles/modes.css",
      "src/styles/r176.css",
      "src/styles/r177.css",
      "src/styles/r177-bot-net.css",
      "src/styles/r178.css",
      "src/styles/r179.css",
      "src/styles/system.css",
      "src/modes/bot/bot-inspector.css",
    ];
    for (const rel of cssFiles) {
      const content = readFileSync(resolve(process.cwd(), rel), "utf8");
      expect(content, `${rel} must not contain gradient(`).not.toMatch(/gradient\(/i);
      expect(content, `${rel} must not contain blur(`).not.toMatch(/blur\(/i);
      expect(content, `${rel} must not contain data:image/svg+xml`).not.toMatch(/data:image\/svg\+xml/i);
      expect(content, `${rel} must not contain drop-shadow(`).not.toMatch(/drop-shadow\(/i);
    }

    const systemCss = readFileSync(resolve(process.cwd(), "src/styles/system.css"), "utf8");
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
    // R1-06/R1-07: radius tiers (@theme) and the --cr-* colour tokens live only in tokens.css; system.css defines none.
    expect(tokensCss).toMatch(/@theme static \{[^}]*--radius-sm: 8px;[^}]*--radius-lg: 14px;[^}]*--radius-full: 9999px;/);
    expect(tokensCss).toContain("--cr-r-1: var(--radius-sm);");
    expect(systemCss).not.toMatch(/--cr-r-[\w-]+\s*:/);
    expect(systemCss).not.toMatch(/--radius-[\w-]+\s*:/);
    expect(systemCss).not.toMatch(/--cr-[\w-]+\s*:/);
    // R1c fix S-2: system.css defines no design tokens at all (the last re-point, --code-muted, moved to tokens.css);
    // the only custom properties left are .crane-bot-center's component-local layout vars.
    expect(systemCss).not.toMatch(/(^|[;{ ])--(?!bot-chat-)[\w-]+\s*:/m);
    expect(systemCss).not.toContain(":root:not(#\\#), :root:not(#\\#) [data-mode-stage] {");
    expect(tokensCss).toMatch(/:root:not\(#\\#\), :root:not\(#\\#\) \[data-mode-stage\] \{[^}]*--code-muted: var\(--cr-ink-2\);/);
    // R1c fix S-1: one custom property per line in tokens.css (never pack lines to stay under the max-lines ratchet)
    const packed = tokensCss.split("\n").filter((line) => (line.match(/(?:^\s*|[;{]\s*)--[\w-]+\s*:/g) ?? []).length > 1);
    expect(packed).toEqual([]);
    // the light-dark() fallback block keeps only the code-syntax colours nothing re-points
    const lightDark = tokensCss.match(/@supports \(color: light-dark\(white, black\)\) \{([^}]*)\}/)?.[1] ?? "";
    expect(lightDark.match(/--[\w-]+(?=\s*:)/g)).toEqual(["--code-fg", "--code-string", "--code-number", "--code-type", "--code-fn", "--code-keyword"]);
    expect(tokensCss).toContain("--cr-hover: #F5F5F7;");
    expect(tokensCss).toContain("--cr-fill: #EAEAEE;");
    expect(systemCss).toContain("font-family: var(--font-ui);");
    expect(tokensCss).toContain("--font-sans: var(--font-ui);");
    expect(tokensCss).toContain("--font-display: var(--font-ui);");

    // Zero circularity: --font-ui must never reference var(--font-sans) or var(--font-display)
    for (const choice of ["system", "sans", "open-runde", "mono", "serif", "dyslexic"] as const) {
      applyTypographyToDocument({ font: choice });
      const fontUi = document.documentElement.style.getPropertyValue("--font-ui");
      expect(fontUi).not.toMatch(/var\(--font-(sans|display)\b/);
    }

    // Dark-mode dialog & .crane-bot-tile differentiate hover from active
    const darkDialogMatch = tokensCss.match(/:root\[data-theme="dark"\]:not\(#\\#\) dialog\s*\{([\s\S]*?)\}/);
    expect(darkDialogMatch).not.toBeNull();
    const darkHover = darkDialogMatch![1].match(/--cr-hover:\s*([^;]+);/)?.[1]?.trim();
    const darkFill = darkDialogMatch![1].match(/--cr-fill:\s*([^;]+);/)?.[1]?.trim();
    expect(darkHover).toBeTruthy();
    expect(darkFill).toBeTruthy();
    expect(darkHover).not.toBe(darkFill);

    expect(systemCss).toContain(".crane-bot-tile:hover { background: var(--cr-hover);");
    expect(systemCss).toContain('.crane-bot-tile[data-active="true"] { background: var(--cr-fill);');
  });

  it("R1-09: chat bubbles keep 18px through --radius-bubble; Bot/room stages and streaming blocks use radius tokens only", () => {
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
    expect(tokensCss).toMatch(/@theme static \{[^}]*--radius-bubble: 18px;/);
    const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");
    const botStage = read("src/modes/bot/BotStage.tsx");
    const roomStage = read("src/modes/bot/RoomStage.tsx");
    const streaming = read("src/stream/StreamingMessage.tsx");
    expect(botStage.match(/rounded-\[var\(--radius-bubble\)\]/g)).toHaveLength(2);
    expect(roomStage.match(/rounded-\[var\(--radius-bubble\)\]/g)).toHaveLength(1);
    expect(tokensCss).toMatch(/@theme static \{[^}]*--radius-code: 12px;/);
    expect(streaming.match(/rounded-\[var\(--radius-code\)\]/g)).toHaveLength(2);
    for (const src of [botStage, roomStage, streaming]) {
      expect(src).not.toMatch(/rounded(?:-[tblrsexy]{1,2})?-\[\d/);
      expect(src).not.toMatch(/borderRadius\s*:\s*["'`]?\d/);
    }
  });

  it("preserves open-runde across App boot hydration and settings_updated SSE events when Core returns font: 'system'", async () => {
    localStorage.setItem("crane_token", "test-device");
    localStorage.setItem(FONT_OVERRIDE_STORAGE_KEY, "open-runde");
    localStorage.setItem(FONT_STORAGE_KEY, "open-runde");

    const eventSources: Array<{
      onopen: ((ev: Event) => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      close: () => void;
    }> = [];

    class MockEventSource {
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      close = vi.fn();
      constructor(_url: string) {
        eventSources.push(this);
      }
    }

    let settingsFetchCount = 0;
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
        if (url.startsWith("/api/settings")) {
          settingsFetchCount += 1;
          return Response.json({
            revision: settingsFetchCount,
            values: { theme: "light", language: "zh-CN", font: "system", fontSize: 16 },
          });
        }
        if (url.startsWith("/api/tickets")) return Response.json({ ticket: "ticket-1" });
        if (url.startsWith("/api/demo-environment")) return Response.json({ demo: false });
        if (url.startsWith("/api/bots/compute-capabilities")) return Response.json({ clis: [], providers: [] });
        if (url === "/api/bots") return Response.json({ bots: [], presets: [] });
        if (url === "/api/rooms") return Response.json([]);
        if (url.startsWith("/api/threads")) return Response.json([]);
        if (url.startsWith("/api/projects")) return Response.json([]);
        if (url.startsWith("/api/roles")) return Response.json([]);
        if (url.startsWith("/api/approvals")) return Response.json([]);
        if (url.startsWith("/api/provider-instances")) return Response.json({ instances: [] });
        if (url.startsWith("/api/quotas/unified")) return Response.json({ at: 0, bars: [], summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 } });
        if (url.startsWith("/api/bot-accounts")) return Response.json({ summary: { totalAccounts: 0, signedIn: 0, withProxy: 0 }, accounts: [] });
        return Response.json({});
      }),
    );

    render(<App />);

    // Boot hydration applies /api/settings (font: "system") while keeping "open-runde" override
    await waitFor(() => expect(settingsFetchCount).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(eventSources.length).toBeGreaterThanOrEqual(1));
    expect(document.documentElement.dataset.font).toBe("open-runde");
    expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe("var(--cr-font-runde)");
    expect(localStorage.getItem(FONT_OVERRIDE_STORAGE_KEY)).toBe("open-runde");

    const beforeSseFetches = settingsFetchCount;
    await act(async () => {
      eventSources[0].onopen?.(new Event("open"));
      eventSources[0].onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "settings_updated", revision: 2 }) }));
    });

    await waitFor(() => expect(settingsFetchCount).toBeGreaterThan(beforeSseFetches));
    expect(document.documentElement.dataset.font).toBe("open-runde");
    expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe("var(--cr-font-runde)");
    expect(localStorage.getItem(FONT_OVERRIDE_STORAGE_KEY)).toBe("open-runde");
  });
});
