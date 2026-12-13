/**
 * iter-1203 补漏 B — 审查器「模型复核层」in the UI: the badge detail carries the model's verdict, reason and per-claim
 * findings (or why it fell back to the rule verdict); 设置 → 审查器 turns the layer on (default off) via PUT /api/reviewer.
 * Mocked fetch only; no model is called.
 */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnReviewBadge } from "../modes/agent/TurnReviewBadge.tsx";
import { ReviewerSettings } from "../components/ReviewerSettings.tsx";
import { SettingsModal } from "../components/FlowDownKit.tsx";
import { useAppStore } from "../store/app-store.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const rule = { turn: 1, notes: [], evidence: { filesChanged: ["src/a.ts"], testRuns: [{ command: "npm test", ok: true }] } };

describe("iter-1203 审查器模型复核", () => {
  it("the badge shows the merged verdict, and its detail the model's verdict, reason, claims and the rule verdict", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...rule, verdict: "verified", label: "已核验", ruleVerdict: "unverified",
      model: { status: "ok", verdict: "verified", label: "已核验", reason: "测试输出 # fail 0", model: "m-review", claims: [{ claim: "测试通过", status: "backed", reason: "# fail 0" }] },
    })));
    render(<TurnReviewBadge roleId="coder" sessionId="s1" turn={1} />);
    const badge = await screen.findByTestId("turn-review");
    expect(badge).toHaveTextContent("已核验");
    expect(badge).toHaveAttribute("data-model-review", "ok");
    const detail = badge.getAttribute("title")!;
    expect(detail).toContain("模型复核（m-review，只读）：已核验 — 测试输出 # fail 0");
    expect(detail).toContain("· 测试通过：有证据（# fail 0）");
    expect(detail).toContain("规则结论：未核验");
  });

  it("a fallback says the model pass was not used and why; the rule verdict stays", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...rule, verdict: "doubtful", label: "存疑", ruleVerdict: "doubtful", model: { status: "fallback", reason: "模型复核失败，沿用规则结论：超时（20 秒）" },
    })));
    render(<TurnReviewBadge roleId="coder" sessionId="s1" turn={1} />);
    const badge = await screen.findByTestId("turn-review");
    expect(badge).toHaveTextContent("存疑");
    expect(badge).toHaveAttribute("data-model-review", "fallback");
    expect(badge.getAttribute("title")).toContain("模型复核未采用：模型复核失败，沿用规则结论：超时（20 秒）");
  });

  it("without the model layer the badge is the rule badge as before (no data-model-review)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...rule, verdict: "unverified", label: "未核验" })));
    render(<TurnReviewBadge roleId="coder" sessionId="s1" turn={1} />);
    const badge = await screen.findByTestId("turn-review");
    expect(badge).not.toHaveAttribute("data-model-review");
    expect(badge.getAttribute("title")).not.toContain("模型复核");
  });

  it("设置 → 审查器: off by default; turning it on and naming a review model PUTs /api/reviewer", async () => {
    const puts: unknown[] = [];
    let current: Record<string, unknown> = { modelReview: false, timeoutMs: 20_000 };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/api/reviewer") && init?.method === "PUT") {
        const patch = JSON.parse(String(init.body));
        puts.push(patch);
        current = { ...current, ...patch };
        if (current.model === null) delete current.model;
        return Response.json(current);
      }
      return Response.json(String(url).includes("/api/reviewer") ? current : {});
    }));
    render(<ReviewerSettings />);
    const toggle = await screen.findByRole("checkbox", { name: /用模型复核/ });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole("textbox", { name: "审查模型" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(screen.getByRole("textbox", { name: "审查模型" })).toBeEnabled();
    const model = screen.getByPlaceholderText("留空 = 使用该会话自己的模型");
    fireEvent.change(model, { target: { value: "review" } });
    fireEvent.blur(model);
    await waitFor(() => expect(puts).toEqual([{ modelReview: true }, { model: "review" }]));
    expect(screen.getByTestId("reviewer-settings")).toHaveTextContent("不带任何工具，不写文件、不执行命令");
  });

  it("the settings dialog has a 审查器 tab that shows the reviewer settings", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).includes("/api/reviewer") ? { modelReview: false, timeoutMs: 20_000 } : String(url).includes("/api/settings") ? { revision: 1, values: {} } : [])));
    useAppStore.setState({ settingsOpen: true, settingsEntry: "appearance" } as never);
    render(<SettingsModal />);
    fireEvent.click(await screen.findByRole("tab", { name: "审查器" }));
    expect(await screen.findByTestId("reviewer-settings")).toBeInTheDocument();
  });

  it("distinguishes a failed settings read from an off switch and offers recovery", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ modelReview: false, timeoutMs: 20_000 }));
    vi.stubGlobal("fetch", fetch);
    render(<ReviewerSettings />);
    expect(await screen.findByRole("alert")).toHaveTextContent("无法读取审查设置");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("checkbox", { name: /用模型复核/ })).not.toBeChecked();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
