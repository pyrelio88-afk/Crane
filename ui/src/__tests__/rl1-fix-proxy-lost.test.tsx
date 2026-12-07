// RL1 复审 N-9：渠道配置了专属代理、但代理地址在本机读不到（凭证库锁定或已重置）时，
// 界面显示「需重新填写代理」，而不是看起来一切正常（核心侧该渠道的账号此时 fail closed）。合成数据。
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";
import { PROXY_LOST_LABEL, providerProxyLost } from "../lib/pool-credential.ts";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("RL1 N-9 lost proxy state", () => {
  it("only an unreadable proxy (locked/missing) counts as lost", () => {
    expect(providerProxyLost({ proxyCredential: "locked" })).toBe(true);
    expect(providerProxyLost({ proxyCredential: "missing" })).toBe(true);
    expect(providerProxyLost({ proxyCredential: "present" })).toBe(false);
    expect(providerProxyLost({})).toBe(false);
    expect(providerProxyLost({ proxyCredential: 1 })).toBe(false);
  });

  it("the Code pool marks the provider whose proxy is lost, and only that one", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/quotas/unified") return jsonRes({ at: 0, summary: { totalAccounts: 1, healthyAccounts: 0, activeLeases: 0 }, bars: [] });
      if (url === "/api/pool") {
        return jsonRes({ presets: [], providers: [
          { id: "lost-p", name: "Lost Proxy Provider", protocol: "openai", mode: "rotate", baseUrl: "https://example.test/v1", models: ["m"],
            proxiesRedacted: ["http://***@127.0.0.1:3128"], proxyCredential: "missing",
            keys: [{ id: "k1", name: "主密钥", fp: "fp1", hint: "abcd", enabled: true, credential: "present", live: { state: "ok" } }] },
          { id: "fine-p", name: "Fine Provider", protocol: "openai", mode: "rotate", baseUrl: "https://example.test/v1", models: ["m"],
            proxiesRedacted: ["http://***@127.0.0.1:3129"], proxyCredential: "present",
            keys: [{ id: "k2", name: "备用", fp: "fp2", hint: "wxyz", enabled: true, credential: "present", live: { state: "ok" } }] },
        ] });
      }
      if (url === "/api/gateway/status") return jsonRes({ enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] });
      return jsonRes({ providers: [], instances: [] });
    }));
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    fireEvent.click(await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/ }));
    const badges = await screen.findAllByText(PROXY_LOST_LABEL);
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveAttribute("title", expect.stringContaining("不会直连"));
    expect(badges[0].closest("div")?.textContent).toContain("Lost Proxy Provider");
  });
});
