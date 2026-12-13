import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReasoningAccordion } from "../stream/StreamingMessage.tsx";
import { SettingsModal } from "../components/FlowDownKit.tsx";
import { useAppStore } from "../store/app-store.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useAppStore.setState({ settingsOpen: false }); });

describe("QA1 UI NT", () => {
  it("NT-UI-01: a historical reasoning block (no measured duration) never claims 已思考 0.0s", () => {
    render(<ReasoningAccordion reasoning="先列目录" elapsedMs={0} streaming={false} />);
    expect(screen.queryByText(/0\.0s/)).toBeNull();
    expect(screen.getByRole("button", { name: "查看推理过程" })).toBeTruthy();
  });
  it("NT-UI-01: a measured duration is still shown", () => {
    render(<ReasoningAccordion reasoning="先列目录" elapsedMs={1234} streaming={false} />);
    expect(screen.getByRole("button", { name: /已思考 1\.2s/ })).toBeTruthy();
  });
  it("NT-UI-05: Code 算力舱 shows each import action once", () => {
    const src = readFileSync(resolve(__dirname, "../components/QuotaConsoleModal.tsx"), "utf8");
    expect(src.match(/<span>导入本机 T3 Antigravity<\/span>/g)?.length).toBe(1);
    expect(src).not.toMatch(/Magpie/);
  });
});

describe("QA1 UI NT-UI-04", () => {
  it("安全审计 summarizes security status and keeps raw fields in closed credential details", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(path === "/api/security"
      ? { supported: true, ok: true, files: [{ path: "synthetic.json", ok: true }] }
      : { revision: 1, values: {} })));
    useAppStore.getState().setModal("settingsOpen", true);
    render(<SettingsModal />);
    fireEvent.click(await screen.findByRole("tab", { name: "安全审计" }));
    expect(await screen.findByText("凭据权限检查通过")).toBeVisible();
    expect(screen.getByText("凭据文件详情").closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText(/"supported": true/)).not.toBeVisible();
  });
});
