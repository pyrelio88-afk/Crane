// LV-R09：用量账单「渠道 / 角色」列以前只显示协议（provider），几行都是「openai」，分不清是哪个角色 / Bot 用的。
// 修复后显示角色或 Bot 的名字（服务端给 roleName），协议跟在后面；旧服务端没有 roleName 时退回角色 id。
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";

const jsonRes = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

describe("LV-R09 usage ledger rows name the role / Bot", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("shows roleName (or the role id) beside the protocol for every row", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/pool") return jsonRes({ providers: [{ id: "direct", enabled: true }], presets: [] });
      if (url === "/api/quotas/unified") return jsonRes({ summary: { healthyAccounts: 1 }, bars: [] });
      if (url.startsWith("/api/usage")) {
        return jsonRes({
          totals: { calls: 3, ok: 3, failed: 0, input: 30, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0, costKnown: true, craneCalls: 3, magpieCalls: 0, cacheRate: 0 },
          rows: [
            { role: "coder", roleName: "码匠", account: "a", model: "glm-4.6", provider: "openai", source: "crane", calls: 1, input: 10, output: 1, cacheRead: 0, cacheRate: 0, cost: 0 },
            { role: "bot-bot-1", roleName: "丙鹤", account: "a", model: "glm-4.6", provider: "openai", source: "crane", calls: 1, input: 10, output: 1, cacheRead: 0, cacheRate: 0, cost: 0 },
            { role: "gateway", account: "a", model: "glm-4.6", provider: "openai", source: "crane", calls: 1, input: 10, output: 1, cacheRead: 0, cacheRate: 0, cost: 0 },
          ],
        });
      }
      return jsonRes({ providers: [], instances: [] });
    }));
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: /用量账单/ }));
    const panel = await screen.findByTestId("usage-ledger-panel");
    const rows = await within(panel).findAllByRole("row");
    const cells = rows.slice(1).map((r) => within(r).getAllByRole("cell")[1].textContent);
    expect(cells).toEqual(["码匠 · openai", "丙鹤 · openai", "gateway · openai"]);
  });
});
