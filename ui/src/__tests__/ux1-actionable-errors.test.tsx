import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InlineBanner } from "../components/InlineFeedback.tsx";
import { describeError } from "../lib/error-copy.ts";
import { useAppStore } from "../store/app-store.ts";

// UX batch 1 · 错误提示可操作：常见的号池 / 代理 / 鉴权 / 限流 / CLI 缺失错误说人话，并给出下一步按钮。
const NO_ACCOUNT = 'no usable account for "deepseek-chat": every account is disabled or does not serve this model';
const PROXY_DOWN = "专属代理不可用（connect ETIMEDOUT 10.0.0.1:1080），已拒绝直连";
const COOLING = "所选渠道正在冷却（429 限流），约 3 分钟后恢复；可稍后重试，或在会话里改选其他渠道 / 自动路由";
const AUTH = "DeepSeek 返回 HTTP 401";
const CLI_MISSING = "spawn claude ENOENT";
const CONTEXT = "400 context_length_exceeded: This model's maximum context length is 65536 tokens";

function resetModals() {
  useAppStore.setState({ mode: "code", quotaOpen: false, botPoolOpen: false, pluginsOpen: false, settingsOpen: false });
}

beforeEach(resetModals);
afterEach(() => { cleanup(); resetModals(); });

describe("describeError: plain words plus the one next step", () => {
  it.each([
    [NO_ACCOUNT, "没有可用", "compute"],
    [PROXY_DOWN, "代理", "compute"],
    [COOLING, "上限", "compute"],
    [AUTH, "鉴权", "compute"],
    [CLI_MISSING, "命令行工具", "plugins"],
    [CONTEXT, "上下文", "compute"],
  ])("%s", (raw, titlePart, action) => {
    const copy = describeError(raw);
    expect(copy?.title).toContain(titlePart);
    expect(copy?.detail).toBeTruthy();
    expect(copy?.action?.kind).toBe(action);
  });

  it("does not read a plain number as an auth failure", () => {
    expect(describeError("第 401 行有语法错误")).toBeNull();
    expect(describeError("找到 429 个文件")).toBeNull();
  });
});

describe("InlineBanner renders the action and keeps the raw detail", () => {
  it("opens the Code 算力舱 from a no-usable-account error and keeps the raw text findable", () => {
    render(<InlineBanner tone="error" message={NO_ACCOUNT} />);
    expect(screen.getByRole("alert")).toHaveTextContent("没有可用");
    expect(screen.getByText(NO_ACCOUNT)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开算力舱" }));
    expect(useAppStore.getState().quotaOpen).toBe(true);
  });

  it("opens the Bot 算力舱 when the error is shown in a Bot conversation", () => {
    useAppStore.setState({ mode: "bot" });
    render(<InlineBanner tone="error" message={PROXY_DOWN} />);
    fireEvent.click(screen.getByRole("button", { name: "打开算力舱" }));
    expect(useAppStore.getState().botPoolOpen).toBe(true);
  });

  it("opens the plugin store for a missing CLI", () => {
    render(<InlineBanner tone="error" message={CLI_MISSING} />);
    fireEvent.click(screen.getByRole("button", { name: "打开插件商店" }));
    expect(useAppStore.getState().pluginsOpen).toBe(true);
  });

  it("hides the button when its target panel is already open (the banner sits inside it)", () => {
    useAppStore.setState({ quotaOpen: true });
    render(<InlineBanner tone="error" message={AUTH} />);
    expect(screen.getByRole("alert")).toHaveTextContent("鉴权");
    expect(screen.queryByRole("button", { name: "打开算力舱" })).toBeNull();
  });
});
