// RL1: 「重置本机凭证库」 — the way out of a credential store this machine cannot decrypt.
// Only offered while the core reports locked stores; only acts after a danger-styled second confirmation.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";
import { RESET_CONFIRMATION } from "../components/LockedCredentialsReset.tsx";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount(locked: string[]) {
  let stores = locked;
  const posts: { url: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/quotas/unified") return jsonRes({ at: 0, summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 }, bars: [] });
    if (url === "/api/pool/reset-locked-credentials") {
      posts.push({ url, body: JSON.parse(String(init?.body ?? "null")) });
      stores = [];
      return jsonRes({ backupDir: "secrets/locked-backup-20261130T071500Z", moved: locked });
    }
    if (url === "/api/pool") return jsonRes({ presets: [], providers: [], lockedCredentialStores: stores });
    if (url === "/api/gateway/status") return jsonRes({ enabled: false, running: false, port: 7790, maskingEnabled: true, autoPickGroups: [] });
    return jsonRes({ providers: [], instances: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  useAppStore.setState({ mode: "code", quotaOpen: true });
  render(<QuotaConsoleModal />);
  return { posts };
}

describe("RL1 locked credential reset", () => {
  it("is not offered when nothing is locked", async () => {
    mount([]);
    fireEvent.click(await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/ }));
    await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/, selected: true });
    expect(screen.queryByRole("button", { name: "重置本机凭证库" })).toBeNull();
  });

  it("explains the backup, needs a second danger confirmation, then backs up and reloads", async () => {
    const { posts } = mount(["keys.json", "plugin-accounts.json"]);
    fireEvent.click(await screen.findByRole("tab", { name: /API 渠道 & 多密钥池/ }));
    const trigger = await screen.findByRole("button", { name: "重置本机凭证库" });
    expect(trigger).toHaveClass("crane-ui-button--danger");
    const banner = screen.getByTestId("locked-credentials-reset");
    expect(banner).toHaveTextContent("keys.json、plugin-accounts.json");
    expect(banner).toHaveTextContent("备份到 secrets/locked-backup-");
    expect(banner).toHaveTextContent("本机仍无法解密");
    fireEvent.click(trigger);
    expect(posts).toHaveLength(0);
    const confirm = await screen.findByRole("button", { name: /确认重置/ });
    expect(confirm).toHaveClass("crane-ui-button--danger");
    expect(confirm).toHaveTextContent("旧凭证将备份");
    fireEvent.click(confirm);
    await waitFor(() => expect(posts).toEqual([{ url: "/api/pool/reset-locked-credentials", body: { confirm: RESET_CONFIRMATION } }]));
    expect(await screen.findByText(/旧凭证已备份到 secrets\/locked-backup-20261130T071500Z/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重置本机凭证库" })).toBeNull();
  });
});
