/**
 * 云栖台 iteration (2026-12-03) — 审查器 in the Code thread: the final reply of each finished turn shows Core's verdict
 * (已核验 / 未核验 / 存疑) from GET /api/roles/:rid/sessions/:sid/review?turn=N; a turn without `done` gets nothing.
 */
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentThreadView, type SessionEventRecord } from "../modes/agent/AgentThreadView.tsx";

const thread = { key: "coder/s1", roleId: "coder", sessionId: "s1", title: "修复", updated: 1, running: false };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("iter-1203 turn review badge", () => {
  it("asks for the finished turn only and shows its label, with the notes in the title", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      asked.push(String(url));
      if (String(url).includes("/review?turn=1")) return Response.json({ turn: 1, verdict: "doubtful", label: "存疑", notes: ["回复说测试通过，本轮没有运行测试的记录"], evidence: { filesChanged: ["src/a.ts"], testRuns: [] } });
      return Response.json({ checkpoints: [] });
    }));
    const events: SessionEventRecord[] = [
      { id: 1, type: "user", turn: 1, text: "修" },
      { id: 2, type: "assistant", turn: 1, text: "先看看" },
      { id: 3, type: "assistant", turn: 1, text: "已修改 src/a.ts，测试通过。" },
      { id: 4, type: "done", turn: 1, text: "", status: "done" },
      { id: 5, type: "user", turn: 2, text: "继续" },
      { id: 6, type: "assistant", turn: 2, text: "处理中" },
    ];
    render(<AgentThreadView thread={thread as never} events={events} running={false} />);
    const badge = await screen.findByTestId("turn-review");
    expect(badge).toHaveTextContent("存疑");
    expect(badge).toHaveAttribute("data-verdict", "doubtful");
    expect(badge.getAttribute("title")).toContain("本轮没有运行测试的记录");
    expect(badge.closest("[data-event-id]")).toHaveAttribute("data-event-id", "3");
    await waitFor(() => expect(asked.filter((u) => u.includes("/review")).length).toBe(1));
    expect(asked.filter((u) => u.includes("/review"))[0]).toContain("/api/roles/coder/sessions/s1/review?turn=1");
    expect(screen.getAllByTestId("turn-review")).toHaveLength(1);
  });
});
