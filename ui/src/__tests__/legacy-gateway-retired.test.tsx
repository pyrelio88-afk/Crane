// The Magpie integration is removed. A channel an older version imported from it (preset "magpie", or another retired
// gateway preset) still lists in the Code pool: Core marks it `retired`, the card says it is 已停用 with the reason, and it
// can be deleted. Synthetic data only.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const REASON = "此旧版网关已停用，请配置直连渠道或原生订阅。";

describe("retired legacy gateway channels", () => {
  it("a leftover Magpie channel shows 已停用 with the reason; a direct channel does not", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/quotas/unified") return jsonRes({ at: 0, summary: { totalAccounts: 1, healthyAccounts: 1, activeLeases: 0 }, bars: [] });
      if (url === "/api/pool") {
        return jsonRes({ presets: [], providers: [
          { id: "legacy-magpie", name: "Legacy Gateway", preset: "magpie", protocol: "openai", mode: "rotate", baseUrl: "http://127.0.0.1:3425/v1",
            models: ["gpt-5"], keys: [], retired: true, retiredReason: REASON, gatewayEligible: false },
          { id: "direct", name: "Direct Provider", protocol: "openai", mode: "rotate", baseUrl: "https://example.test/v1", models: ["m"],
            keys: [{ id: "k1", name: "主密钥", fp: "fp1", hint: "abcd", enabled: true, credential: "present", live: { state: "ok" } }] },
        ] });
      }
      if (url === "/api/gateway/status") return jsonRes({ enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] });
      return jsonRes({ providers: [], instances: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/ }));

    const badge = await screen.findByText("已停用");
    expect(badge).toHaveAttribute("title", REASON);
    const card = badge.closest(".rounded-\\[var\\(--radius-lg\\)\\]") as HTMLElement;
    expect(card).toBeTruthy();
    expect(within(card).getByRole("note")).toHaveTextContent(REASON);
    expect(within(card).getByRole("note")).toHaveTextContent("可直接删除此渠道");
    expect(screen.getAllByText("已停用")).toHaveLength(1);
    expect(screen.getByText("Direct Provider")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/api/") && String(u).includes("magpie"))).toBe(false);
  });
});
