import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentThreadView } from "../modes/agent/AgentThreadView.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("previews the previous turn and guards both rollback and undo against stale files", async () => {
  const previousTurn = { id: "pre-turn", label: "上一轮开始前", treeSha: "recorded-tree", createdAt: 1 };
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/restore")) {
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ undoCheckpoint: { id: "undo-point" }, restoredTreeSha: "restored-tree" });
    }
    if (url.endsWith("/diff")) return Response.json({ patch: "+preview", currentTreeSha: "previewed-tree" });
    return Response.json({ checkpoints: [previousTurn], previousTurn });
  }));
  render(<AgentThreadView thread={{ key: "r/s", title: "Test", roleId: "r", sessionId: "s", updated: 1, running: false }}
    events={[]} running={false} />);
  fireEvent.click(screen.getByRole("button", { name: "检查点" }));
  fireEvent.click(await screen.findByRole("button", { name: "回滚上一轮文件改动" }));
  expect(await screen.findByText("+preview")).toBeInTheDocument();
  expect(posts).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
  const undo = await screen.findByRole("button", { name: "撤销恢复" });
  await waitFor(() => expect(undo).toBeEnabled());
  fireEvent.click(undo);
  await waitFor(() => expect(posts).toEqual([
    { checkpointId: "pre-turn", expectedTree: "previewed-tree" },
    { checkpointId: "undo-point", expectedTree: "restored-tree" },
  ]));
});
