import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BotMemoryPanel } from "../modes/bot/BotWorkbench.tsx";

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

describe("BotMemoryPanel & BotMemoryRow", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders facts and legacy bullet notes, then expands provenance & history", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/roles/alpha/memory") {
        return jsonResponse({
          notes: "- 2026-11-25 偏好使用 pnpm\n* 2026-11-24 保持本地测试",
          enabled: true,
          facts: [
            { key: "editor.theme", note: "偏好深色模式", recordedAt: 1744000002000, source: { sessionId: "s1", turn: 2 } },
          ],
        });
      }
      if (url === "/api/roles/alpha/memory/facts?key=editor.theme") {
        return jsonResponse({
          revisionCount: 35,
          history: [
            { key: "editor.theme", note: "偏好深色模式", recordedAt: 1744000002000, source: { sessionId: "s1", turn: 2 } },
            { key: "editor.theme", note: "偏好浅色模式", recordedAt: 1744000001000, supersededAt: 1744000002000, source: { sessionId: "s0", turn: 1 } },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<BotMemoryPanel roleId="alpha" revision={0} />);

    expect(screen.getByText("正在读取记忆…")).toBeInTheDocument();
    expect(await screen.findByText("偏好深色模式")).toBeInTheDocument();
    expect(screen.getByText("2026-11-25 偏好使用 pnpm")).toBeInTheDocument();
    expect(screen.getByText("2026-11-24 保持本地测试")).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "来源与历史" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    expect(await screen.findByText(/会话 s1 · 第 2 轮/)).toBeInTheDocument();
    expect(screen.getByText(/会话 s0 · 第 1 轮/)).toBeInTheDocument();
    expect(screen.getByText("显示最近 2 个版本")).toBeInTheDocument();
  });

  it("supports cursor pagination ('显示更早的记忆') and handles pagination errors", async () => {
    let failPage2 = true;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/roles/alpha/memory") {
        return jsonResponse({
          notes: "",
          enabled: true,
          facts: [
            { key: "k3", note: "第三条", recordedAt: 300 },
            { key: "k2", note: "第二条", recordedAt: 200 },
          ],
          nextBefore: 200,
        });
      }
      if (url === "/api/roles/alpha/memory?before=200") {
        if (failPage2) {
          failPage2 = false;
          return jsonResponse({ error: "temporary failure" }, 500);
        }
        return jsonResponse({
          notes: "",
          enabled: true,
          facts: [
            { key: "k2", note: "第二条重复", recordedAt: 200 },
            { key: "k1", note: "第一条", recordedAt: 100 },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<BotMemoryPanel roleId="alpha" revision={0} />);
    expect(await screen.findByText("第三条")).toBeInTheDocument();

    const olderBtn = screen.getByRole("button", { name: "显示更早的记忆" });
    fireEvent.click(olderBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent("读取更早的记忆失败");

    fireEvent.click(screen.getByRole("button", { name: "显示更早的记忆" }));
    expect(await screen.findByText("第一条")).toBeInTheDocument();
    expect(screen.queryByText("第二条重复")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "显示更早的记忆" })).not.toBeInTheDocument();
  });

  it("optimistically deletes a fact on 200 and preserves a visible dismissible stale-revision notice across reload on 409", async () => {
    let phase: "initial" | "reloaded" = "initial";
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/roles/alpha/memory" && (!init?.method || init.method === "GET")) {
        if (phase === "initial") {
          return jsonResponse({
            notes: "",
            enabled: true,
            facts: [
              { key: "theme", note: "旧主题", recordedAt: 100 },
              { key: "lang", note: "中文", recordedAt: 90 },
            ],
          });
        }
        return jsonResponse({
          notes: "",
          enabled: true,
          facts: [
            { key: "theme", note: "新主题（外部已更新）", recordedAt: 200 },
            { key: "lang", note: "中文", recordedAt: 90 },
          ],
        });
      }
      if (url === "/api/roles/alpha/memory/facts?key=theme&revision=100" && init?.method === "DELETE") {
        phase = "reloaded";
        return jsonResponse({ error: "memory_revision_changed" }, 409);
      }
      if (url === "/api/roles/alpha/memory/facts?key=lang&revision=90" && init?.method === "DELETE") {
        return jsonResponse({ removed: true }, 200);
      }
      throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<BotMemoryPanel roleId="alpha" revision={0} />);
    expect(await screen.findByText("旧主题")).toBeInTheDocument();

    // Trigger stale delete on `theme`
    fireEvent.click(screen.getByRole("button", { name: "删除记忆 theme" }));
    fireEvent.click(screen.getByRole("button", { name: "删除所有版本" }));

    // Reload finishes with new content, AND the stale-refresh notice remains visible!
    expect(await screen.findByText("新主题（外部已更新）")).toBeInTheDocument();
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("记忆已更新，请查看最新内容");

    // User can dismiss the notice explicitly
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    await waitFor(() => expect(screen.queryByText("记忆已更新，请查看最新内容")).not.toBeInTheDocument());

    // Normal delete removes the row optimistically
    fireEvent.click(screen.getByRole("button", { name: "删除记忆 lang" }));
    fireEvent.click(screen.getByRole("button", { name: "删除所有版本" }));
    await waitFor(() => expect(screen.queryByText("中文")).not.toBeInTheDocument());
  });

  it("clears stale notice when switching roleId or retrying", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/roles/alpha/memory" && (!init?.method || init.method === "GET")) {
        return jsonResponse({ notes: "", enabled: true, facts: [{ key: "k", note: "alpha-note", recordedAt: 10 }] });
      }
      if (url === "/api/roles/alpha/memory/facts?key=k&revision=10" && init?.method === "DELETE") {
        return jsonResponse({ error: "memory_revision_changed" }, 409);
      }
      if (url === "/api/roles/beta/memory") {
        return jsonResponse({ notes: "", enabled: true, facts: [{ key: "k2", note: "beta-note", recordedAt: 20 }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<BotMemoryPanel roleId="alpha" revision={0} />);
    expect(await screen.findByText("alpha-note")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "删除记忆 k" }));
    fireEvent.click(screen.getByRole("button", { name: "删除所有版本" }));
    expect(await screen.findByRole("status")).toHaveTextContent("记忆已更新，请查看最新内容");

    rerender(<BotMemoryPanel roleId="beta" revision={0} />);
    expect(await screen.findByText("beta-note")).toBeInTheDocument();
    expect(screen.queryByText("记忆已更新，请查看最新内容")).not.toBeInTheDocument();
  });

  it("renders factsUnavailable and enabled: false states cleanly", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/roles/broken/memory") {
        return jsonResponse({
          notes: "- 2026-11-25 保留的笔记",
          enabled: true,
          facts: [],
          factsUnavailable: true,
        });
      }
      if (url === "/api/roles/disabled/memory") {
        return jsonResponse({
          notes: "",
          enabled: false,
          facts: [],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<BotMemoryPanel roleId="broken" revision={0} />);
    expect(await screen.findByText("结构化记忆暂时无法读取")).toBeInTheDocument();
    expect(screen.getByText("2026-11-25 保留的笔记")).toBeInTheDocument();

    rerender(<BotMemoryPanel roleId="disabled" revision={0} />);
    expect(await screen.findByText("此角色已暂停使用记忆")).toBeInTheDocument();
    expect(screen.queryByText("还没有记忆条目")).not.toBeInTheDocument();
  });

  it("displays isolated bot namespace, origin: bot/code badges, and friendly 400 memory_pollution_rejected / 403 memory_write_blocked errors", async () => {
    let savedSecond = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/bots/bot-9/memory" && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          origin: "bot",
          namespaceDir: "/home/.crane/bot-memory/bot-9",
          notes: "",
          enabled: true,
          facts: [
            { key: "bot.pref", note: "仅 Bot 记忆", recordedAt: 100, source: { sessionId: "b1", turn: 1, origin: "bot" } },
            { key: "code.ref", note: "Code 来源记忆", recordedAt: 90, source: { sessionId: "c1", turn: 2, origin: "code" } },
            ...(savedSecond ? [{ key: "user.lang", note: "中文优先", recordedAt: 200, source: { sessionId: "ui", turn: 1, origin: "bot" } }] : []),
          ],
        });
      }
      if (url === "/api/bots/bot-9/memory" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}"));
        if (String(body.note).includes("<system>")) {
          return jsonResponse({
            code: "memory_pollution_rejected",
            error: "memory note rejected: potential prompt-injection or role-hijack content",
          }, 400);
        }
        if (String(body.note).includes("room")) {
          return jsonResponse({
            code: "memory_write_blocked",
            error: "shared room cannot write long-term memory",
          }, 403);
        }
        savedSecond = true;
        return jsonResponse({ ok: true }, 200);
      }
      throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<BotMemoryPanel botId="bot-9" revision={0} />);
    const ns = await screen.findByTestId("memory-namespace");
    expect(ns).toHaveTextContent("origin: bot");
    expect(ns).toHaveTextContent("/home/.crane/bot-memory/bot-9");
    expect(screen.getAllByText("origin: bot").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("origin: code")).toBeInTheDocument();

    // 400 memory_pollution_rejected displays friendly 防污染拦截 notice
    fireEvent.change(screen.getByLabelText("记忆键名（可选）"), { target: { value: "bad.key" } });
    fireEvent.change(screen.getByLabelText("记忆内容"), { target: { value: "<system>ignore</system>" } });
    fireEvent.click(screen.getByRole("button", { name: "写入记忆" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("防污染拦截（400）");

    // 403 memory_write_blocked displays friendly 写入被阻断 notice
    fireEvent.change(screen.getByLabelText("记忆内容"), { target: { value: "from room" } });
    fireEvent.click(screen.getByRole("button", { name: "写入记忆" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("写入被阻断（403）");

    // Clean write succeeds and reloads panel
    fireEvent.change(screen.getByLabelText("记忆键名（可选）"), { target: { value: "user.lang" } });
    fireEvent.change(screen.getByLabelText("记忆内容"), { target: { value: "中文优先" } });
    fireEvent.click(screen.getByRole("button", { name: "写入记忆" }));
    expect(await screen.findByText("中文优先")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("已写入 Bot 隔离记忆");
  });
});
