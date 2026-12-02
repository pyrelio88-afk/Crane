import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../modes/agent/AgentWorkbench.tsx";
import { parseUnifiedDiff } from "../modes/agent/diff.worker.ts";

const thread = { key: "coder/test", roleId: "coder", sessionId: "test", title: "Test", updated: 1, running: false };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("preserves CRLF patch bytes and counts source content beginning with +/-", () => {
  const patch = [
    "diff --git a/x b/x", "index 111..222 100644", "--- a/x", "+++ b/x",
    "@@ -1 +1 @@", "--- before\r", "+++ after\r", "",
  ].join("\n");
  const [file] = parseUnifiedDiff(patch);
  expect(file.hunks[0].patch).toBe(patch);
  expect(file.hunks[0].lines).toEqual([
    { type: "del", oldNo: 1, newNo: null, text: "-- before" },
    { type: "add", oldNo: null, newNo: 1, text: "++ after" },
  ]);
});

it("decodes Git-quoted UTF-8 paths for the tree while keeping the original patch", () => {
  const patch = String.raw`diff --git "a/src/\351\271\244.ts" "b/src/\351\271\244.ts"
--- "a/src/\351\271\244.ts"
+++ "b/src/\351\271\244.ts"
@@ -1 +1 @@
-before
+after
`;
  const [file] = parseUnifiedDiff(patch);
  expect(file.path).toBe("src/鹤.ts");
  expect(file.hunks[0].patch).toBe(patch);
});

it("groups changed paths and opens only the chosen patch", async () => {
  const rawDiff = ["one", "two"].map((name) => [
    `diff --git a/src/${name}.ts b/src/${name}.ts`, "@@ -1 +1 @@", "-before", `+after ${name}`,
  ].join("\n")).join("\n");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.endsWith("/diff")
    ? { rawDiff } : { git: true, entries: [{ path: "test/fresh.ts" }] })));
  render(<AgentWorkbench embedded thread={thread} activeTab="diff" onChangeTab={() => {}} onAddReviewComment={() => {}} />);
  const tree = within(await screen.findByRole("region", { name: "变更文件" }));
  expect(tree.getByText("src").closest("details")).toHaveAttribute("open");
  expect(tree.getByRole("button", { name: "test/fresh.ts" })).toBeInTheDocument();
  expect(screen.getByText("after one")).toBeInTheDocument();
  expect(screen.queryByText("after two")).toBeNull();
  fireEvent.click(tree.getByRole("button", { name: "src/two.ts" }));
  expect(screen.getByText("after two")).toBeInTheDocument();
  expect(screen.queryByText("after one")).toBeNull();
});

it("distinguishes failed diff loading from a clean working copy and can retry", async () => {
  const fetchMock = vi.fn(async () => Response.json({ git: true, rawDiff: "" }));
  fetchMock.mockImplementationOnce(async () => Response.json({ error: "offline" }, { status: 503 }));
  vi.stubGlobal("fetch", fetchMock);
  render(<AgentWorkbench embedded thread={thread} activeTab="diff" onChangeTab={() => {}} onAddReviewComment={() => {}} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("无法加载工作区改动");
  expect(screen.queryByText("暂无未提交的文件变更")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("暂无未提交的文件变更")).toBeInTheDocument();
});

it("uses the cached patch to unstage a hunk in a partially staged file", async () => {
  const diff = (before: string, after: string) => [
    "diff --git a/src/test.ts b/src/test.ts", "@@ -1 +1 @@", `-${before}`, `+${after}`, "",
  ].join("\n");
  const staged = diff("HEAD", "index");
  const unstaged = diff("index", "working copy");
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => Response.json(
    init?.method === "POST" ? {} : url.includes("staged=1") ? { rawDiff: staged }
      : url.endsWith("/diff") ? { rawDiff: unstaged }
        : { git: true, entries: [{ path: "src/test.ts", staged: true, unstaged: true }] },
  ));
  vi.stubGlobal("fetch", fetchMock);
  render(<AgentWorkbench embedded thread={thread} activeTab="diff" onChangeTab={() => {}} onAddReviewComment={() => {}} />);
  expect(await screen.findByText("working copy")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "取消暂存此块" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "已暂存" }));
  expect(screen.getByText("HEAD")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "取消暂存此块" }));
  expect(fetchMock.mock.calls.find(([url, init]) => init?.method === "POST" && url.endsWith("/unstage"))?.[1]?.body)
    .toBe(JSON.stringify({ patch: staged }));
  await screen.findByText("HEAD");
});
