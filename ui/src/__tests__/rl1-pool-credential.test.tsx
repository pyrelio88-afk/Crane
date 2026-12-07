// RL1: a pool whose saved credentials cannot be used on this machine (copied home, other OS account)
// shows 「需重新登录」 instead of looking healthy. Synthetic data only.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";
import { keyNeedsReauth, providerNeedsReauth, REAUTH_LABEL } from "../lib/pool-credential.ts";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("RL1 pool credential state", () => {
  it("only locked keys and locked/missing plugin accounts need a new sign-in", () => {
    expect(keyNeedsReauth({ credential: "locked" })).toBe(true);
    expect(keyNeedsReauth({ credential: "missing" })).toBe(false);
    expect(keyNeedsReauth({})).toBe(false);
    expect(providerNeedsReauth({ keys: [{ credential: "present" }, { credential: "locked" }] })).toBe(true);
    expect(providerNeedsReauth({ accounts: [{ plugin: { id: "p" }, credential: "missing" }] })).toBe(true);
    expect(providerNeedsReauth({ accounts: [{ credential: "missing" }] })).toBe(false);
    expect(providerNeedsReauth({ keys: [{ credential: "present" }], accounts: [{ plugin: {}, credential: "present" }] })).toBe(false);
    expect(providerNeedsReauth({ keys: "bad", accounts: null })).toBe(false);
  });

  it("the Code pool shows 「需重新登录」 on the provider and on the locked key", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/quotas/unified") return jsonRes({ at: 0, summary: { totalAccounts: 1, healthyAccounts: 0, activeLeases: 0 }, bars: [] });
      if (url === "/api/pool") {
        return jsonRes({ presets: [], providers: [
          { id: "locked-p", name: "Locked Provider", protocol: "openai", mode: "rotate", baseUrl: "https://example.test/v1", models: ["m"],
            keys: [{ id: "k1", name: "主密钥", fp: "fp1", hint: "abcd", enabled: true, credential: "locked", live: { state: "ok" } }] },
          { id: "fine-p", name: "Fine Provider", protocol: "openai", mode: "rotate", baseUrl: "https://example.test/v1", models: ["m"],
            keys: [{ id: "k2", name: "备用", fp: "fp2", hint: "wxyz", enabled: true, credential: "present", live: { state: "ok" } }] },
        ] });
      }
      if (url === "/api/gateway/status") return jsonRes({ enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] });
      return jsonRes({ providers: [], instances: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/ }));
    const badges = await screen.findAllByText(REAUTH_LABEL);
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveAttribute("title", expect.stringContaining("另一台机器"));
    const buttons = await screen.findAllByRole("button", { name: /密钥与映射/ });
    fireEvent.click(buttons[0]);
    const drawer = await screen.findByTestId("provider-drawer-locked-p");
    expect(within(drawer).getByText(REAUTH_LABEL)).toBeInTheDocument();
    fireEvent.click(buttons[1]);
    expect(within(await screen.findByTestId("provider-drawer-fine-p")).queryByText(REAUTH_LABEL)).toBeNull();
  });
});
