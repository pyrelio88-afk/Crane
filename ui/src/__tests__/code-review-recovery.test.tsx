import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentWorkbench } from "../modes/agent/AgentWorkbench.tsx";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";

const thread = { key: "coder/review", roleId: "coder", sessionId: "review", title: "Test", updated: 1, running: false };
const path = "src/components/a-long-directory-name/review-note.ts";
const patch = (text: string) => [`diff --git a/${path} b/${path}`, "@@ -1 +1 @@", "-before", `+${text}`, ""].join("\n");
const button = (name: string) => screen.getByRole("button", { name });
const response = (url: string) => Response.json(
  url.endsWith("/status") ? { git: true, branch: "feature/review", entries: [
    { path, staged: true, unstaged: true }, { path: "tests/binary.bin", staged: true },
  ] } : url.includes("/diff") ? { rawDiff: patch(url.includes("staged=1") ? "cached" : "current") }
    : { cards: [], bots: [], items: [{ name: path, dir: false }] },
);
const composer = {
  thread, reviewComments: [], runtime: { mode: "ask" as const }, running: false,
  onRuntimeUpdated() {}, onProjectUpdated() {}, onRemoveComment() {}, onClearComments() {}, async onCancel() {},
};
const bench = { thread, activeTab: "diff" as const, onChangeTab() {}, onAddReviewComment() {} };

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => response(url)));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps approval active when inspecting its chip, locks it during a turn, and preserves queue input", async () => {
  const send = vi.fn(async () => {});
  const { rerender } = render(<UnifiedComposer {...composer} onSend={send} />);
  const chip = button("逐次审批");
  fireEvent.click(chip);
  const mode = screen.getByRole("dialog", { name: "执行模式" });
  expect(within(mode).getByRole("radio", { name: "逐次审批" })).toBeChecked();
  expect(within(mode).getByRole("radio", { name: "逐次审批" })).toHaveFocus();
  expect(within(mode).queryByText("附加图片")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(chip).toHaveFocus();
  rerender(<UnifiedComposer {...composer} onSend={send} running />);
  expect(chip).toBeDisabled();
  fireEvent.click(button("附件和文件"));
  screen.getAllByRole("radio").forEach((radio) => expect(radio).toBeDisabled());
  fireEvent.click(button("关闭附件选项"));
  const box = screen.getByRole("textbox", { name: "开发指令" });
  fireEvent.change(box, { target: { value: "保留当前审批" } });
  fireEvent.keyDown(box, { key: "Enter", isComposing: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(button("补充或排队"));
  await waitFor(() => expect(send).toHaveBeenCalledWith({ text: "保留当前审批" }));
});

it("puts files first, supports in-place return, and restores draft, mode and references after a failed send", async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error("临时离线")).mockResolvedValueOnce(undefined);
  render(<UnifiedComposer {...composer} onSend={send} />);
  const box = screen.getByRole("textbox", { name: "开发指令" });
  fireEvent.change(box, { target: { value: "检查这里" } });
  fireEvent.click(button("附件和文件"));
  expect(button("附加图片")).toHaveFocus();
  fireEvent.click(button("引用工作区文件"));
  expect(button("返回附件选项")).toHaveFocus();
  fireEvent.click(button("返回附件选项"));
  fireEvent.click(screen.getByRole("radio", { name: "计划" }));
  fireEvent.click(button("引用工作区文件"));
  fireEvent.click(await screen.findByRole("button", { name: path }));
  expect(box).toHaveFocus();
  fireEvent.click(button("发送"));
  expect(await screen.findByRole("alert")).toHaveTextContent("临时离线");
  expect(box).toHaveValue("检查这里");
  expect(button("计划")).toBeEnabled();
  expect(button(`移除引用 ${path}`)).toHaveAttribute("title", path);
  fireEvent.click(button("附件和文件"));
  expect(screen.getByRole("alert")).toHaveTextContent("临时离线");
  fireEvent.click(button("关闭附件选项"));
  fireEvent.click(button("发送"));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][0]).toEqual({ mode: "plan", text: `[工作区文件]\n- ${path}\n\n检查这里` });
});

it("keeps failed and unknown checks visible, groups successes below the file tree, and counts all changed paths", async () => {
  render(<AgentWorkbench {...bench} checks={[
    { id: 1, name: "lint", ok: true, output: "ok" },
    { id: 2, name: "unit", ok: false, output: "failed" },
    { id: 3, name: "typecheck" },
  ]} />);
  const tree = await screen.findByRole("region", { name: "变更文件" });
  expect(screen.getByRole("tab", { name: /改动/ })).toHaveTextContent("2");
  expect(screen.getByText("失败 · unit").compareDocumentPosition(tree) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText("结果待确认 · typecheck")).toBeVisible();
  const successes = screen.getByText("1 项检查已通过");
  expect(tree.compareDocumentPosition(successes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(successes.closest("details")).not.toHaveAttribute("open");
  fireEvent.click(successes);
  expect(screen.getByText("lint")).toBeVisible();
  expect(screen.getByRole("heading", { name: path })).toHaveAttribute("title", path);
  fireEvent.click(button("tests/binary.bin"));
  expect(screen.getByText("此文件没有可显示的逐行差异")).toBeVisible();
});

it("keeps a draft attached to the correct diff line across a staged-side switch, and returns keyboard focus", async () => {
  const add = vi.fn();
  render(<AgentWorkbench {...bench} onAddReviewComment={add} />);
  const line = (await screen.findByText("current")).closest("button")!;
  fireEvent.click(line);
  const edit = () => screen.getByRole("textbox", { name: `批注 ${path}:1` });
  expect(edit()).toHaveFocus();
  expect(line.nextElementSibling).toBe(screen.getByRole("form", { name: "行级批注" }));
  expect(button("插入输入栏")).toBeDisabled();
  fireEvent.change(edit(), { target: { value: "注释" } });
  fireEvent.click(button("已暂存"));
  expect(button("已暂存")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByText("cached"));
  expect(edit()).toHaveValue("注释");
  fireEvent.submit(screen.getByRole("form", { name: "行级批注" }));
  expect(add).toHaveBeenCalledWith(expect.objectContaining({ file: path, line: 1, snippet: "current", comment: "注释" }));
  const cached = screen.getByText("cached").closest("button")!;
  fireEvent.click(cached);
  fireEvent.keyDown(edit(), { key: "Escape" });
  expect(cached).toHaveFocus();
  expect(add).toHaveBeenCalledTimes(1);
});

it("labels stale results and disables every Git mutation through refresh failure and recovery", async () => {
  let offline = false;
  const fetch = vi.fn(async (url: string) => offline && url.endsWith("/status")
    ? Response.json({ error: "offline" }, { status: 503 }) : response(url));
  vi.stubGlobal("fetch", fetch);
  render(<AgentWorkbench {...bench} />);
  await screen.findByText("current");
  offline = true;
  fireEvent.click(button("刷新工作台"));
  expect(await screen.findByRole("alert")).toHaveTextContent("当前显示上次结果");
  for (const label of ["提交", "推送", "暂存全部", "取消暂存", "暂存此块", `丢弃 ${path} 未提交改动`, "丢弃修改块 1"]) {
    expect(button(label)).toBeDisabled();
  }
  expect(screen.getByText("current")).toBeVisible();
  offline = false;
  fireEvent.click(button("重试"));
  await waitFor(() => expect(button("提交")).toBeEnabled());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("blocks competing worktree writes while committing, preserving the commit draft on error", async () => {
  let settle!: (res: Response) => void;
  const pending = new Promise<Response>((resolve) => { settle = resolve; });
  const posts = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") { posts(url, init.body); return pending; }
    return response(url);
  }));
  render(<AgentWorkbench {...bench} />);
  const input = await screen.findByRole("textbox", { name: "提交说明" });
  fireEvent.change(input, { target: { value: "update review" } });
  fireEvent.click(button("提交"));
  expect(screen.getByRole("status")).toHaveTextContent("正在提交");
  expect(input).toBeDisabled();
  for (const label of ["提交", "推送", "暂存全部"]) {
    expect(button(label)).toBeDisabled();
    fireEvent.click(button(label));
  }
  expect(posts).toHaveBeenCalledTimes(1);
  expect(posts).toHaveBeenCalledWith("/api/worktrees/coder%2Freview/commit", JSON.stringify({ message: "update review", amend: false }));
  settle(Response.json({ error: "未提交" }, { status: 503 }));
  await screen.findByRole("alert");
  expect(input).toBeEnabled();
  expect(input).toHaveValue("update review");
  expect(button("推送")).toBeEnabled();
});
