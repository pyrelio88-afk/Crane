import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EvaluationRunnerModal } from "../components/parallel/ParallelWorkspace.tsx";
import { initial, run, type Result } from "../components/parallel/run.ts";
import { useAppStore } from "../store/app-store.ts";
import { useSidebarSources } from "../features/sidebar/sources.ts";

const roles = [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }];
const frames = (...events: object[]) => events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
const done = { type: "done", text: "最终版本", status: "done" };

beforeEach(() => {
  useAppStore.setState({ evalOpen: true, openOverlayCount: 1 });
  useSidebarSources.setState({ code: { projects: [{ id: "p", name: "Atlas" }], activeKey: null, threads: [], roles, actions: {} } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useSidebarSources.setState({ code: null });
  useAppStore.setState({ evalOpen: false, openOverlayCount: 0, pendingNavigation: null });
});

async function launch() {
  render(<EvaluationRunnerModal />);
  await screen.findByText("Alpha");
  fireEvent.change(screen.getByLabelText("运行目录"), { target: { value: "p" } });
  fireEvent.change(screen.getByLabelText("并行评测提示词"), { target: { value: "共同目标" } });
}

it("shows both worktree limits without disclosure, and blocks a vanished project instead of defaulting", async () => {
  const fetch = vi.fn(async () => Response.json(roles));
  vi.stubGlobal("fetch", fetch);
  await launch();
  const directory = screen.getByLabelText("运行目录");
  const prompt = screen.getByLabelText("并行评测提示词");
  const run = screen.getByRole("button", { name: "开始并行对比" });
  const warning = screen.getByText(/仅包含已提交内容.*创建失败不会回退到原目录/);
  expect(warning).toBeVisible();
  expect(warning.closest("details")).toBeNull();
  expect(directory).toHaveAccessibleDescription(warning.textContent!);
  expect(run).toBeEnabled();

  act(() => useSidebarSources.setState({ code: null }));
  expect(directory).toHaveAccessibleDescription(/项目不可用/);
  expect(run).toBeDisabled();
  fireEvent.keyDown(prompt, { ctrlKey: true, key: "Enter" });
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.change(directory, { target: { value: "" } });
  expect(directory).toHaveAccessibleDescription(/默认目录可能重叠/);
  expect(prompt).toHaveValue("共同目标");
  expect(run).toBeEnabled();
});

it("splits prompts, creates independent worktrees, and compares matching paths without sending extra turns", async () => {
  const messages: string[] = [];
  const creations: object[] = [];
  const paths: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, opts: RequestInit) => {
    if (url === "/api/roles") return Response.json(roles);
    if (url.endsWith("/sessions")) {
      creations.push(JSON.parse(String(opts.body)));
      return Response.json({ id: "s" });
    }
    if (url.endsWith("/messages")) {
      messages.push(JSON.parse(String(opts.body)).text);
      return new Response(frames({ type: "user" }, { type: "delta", text: "部分" }, done));
    }
    if (url.endsWith("/status")) return Response.json({ git: true, branch: "branch", entries: [{ path: "file #1" }] });
    paths.push(url);
    return Response.json({ rawDiff: "+change" });
  }));
  await launch();
  fireEvent.click(screen.getByText("分工协作"));
  fireEvent.change(screen.getByLabelText("Alpha"), { target: { value: "第一项" } });
  fireEvent.click(screen.getByText("开始分工协作"));
  fireEvent.click(await screen.findByText("对比 file #1"));
  expect(await screen.findAllByText("+change")).toHaveLength(2);
  expect(paths.sort()).toEqual(["a", "b"].map((role) => "/api/worktrees/" + role + "%2Fs/diff?base=HEAD&path=file%20%231"));
  expect(messages.sort()).toEqual(["共同目标", "共同目标\n\n第一项"]);
  expect(creations).toEqual(roles.map(() => ({ projectId: "p", worktree: true, greet: false })));
  expect(screen.getAllByText("最终版本")).toHaveLength(2);
  expect(screen.queryByText("部分")).toBeNull();
});

it("never falls back after a worktree error and retries just that role with the original input", async () => {
  let first = true;
  const messages: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/api/roles") return Response.json(roles);
    if (url.endsWith("/sessions")) {
      if (url.includes("/a/") && first) {
        first = false;
        return Response.json({ error: "工作树创建失败" }, { status: 400 });
      }
      return Response.json({ id: "s" });
    }
    if (url.endsWith("/messages")) {
      messages.push(url + JSON.parse(String(init.body)).text);
      return new Response(frames(done));
    }
    return Response.json({ git: true, entries: [] });
  }));
  await launch();
  fireEvent.click(screen.getByText("开始并行对比"));
  const retry = await screen.findByText("新会话重试");
  expect(messages).toEqual(["/api/roles/b/sessions/s/messages共同目标"]);
  fireEvent.click(screen.getByText("调整任务"));
  fireEvent.change(screen.getByLabelText("并行评测提示词"), { target: { value: "新目标" } });
  fireEvent.click(retry);
  await screen.findByText("Atlas · 2/2 完成");
  expect(messages).toEqual(["/api/roles/b/sessions/s/messages共同目标", "/api/roles/a/sessions/s/messages共同目标"]);
});

it("cancels only the selected turn through the server and keeps the other approval actionable", async () => {
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const cancelled: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const role = url.split("/")[3];
    if (url === "/api/roles") return Response.json(roles);
    if (url.endsWith("/sessions")) return Response.json({ id: "s" });
    if (url.endsWith("/messages")) return new Response(new ReadableStream({
      start(controller) {
        streams.set(role, controller);
        controller.enqueue(new TextEncoder().encode(frames({ type: "user" }, { type: "approval", requestId: "req" })));
      },
    }));
    if (url.endsWith("/cancel")) {
      cancelled.push(url);
      streams.get(role)!.enqueue(new TextEncoder().encode(frames({ type: "done", status: "cancelled" })));
      streams.get(role)!.close();
    }
    return Response.json({ git: true, entries: [] });
  }));
  await launch();
  fireEvent.click(screen.getByText("开始并行对比"));
  const alpha = within(await screen.findByRole("article", { name: "Alpha" }));
  fireEvent.click(await alpha.findByText("停止"));
  await alpha.findByText("已停止");
  expect(cancelled).toEqual(["/api/roles/a/sessions/s/cancel"]);
  fireEvent.click(within(screen.getByRole("article", { name: "Beta" })).getByText("处理审批"));
  expect(useAppStore.getState().pendingNavigation?.target).toEqual({ kind: "code", roleId: "b", sessionId: "s" });
  streams.get("b")!.close();
});

it.each([
  [frames({ type: "delta", text: "partial" }), "unknown"],
  [frames({ type: "error", text: "model failed" }, { type: "done", status: "error" }), "error"],
  [frames({ type: "done", status: "budget" }), "error"],
  [frames({ type: "done", status: "interrupted" }), "error"],
])("does not count incomplete runs as success (%s)", async (body, expected) => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/sessions") ? Response.json({ id: "s" }) : new Response(body)));
  const result: Result = initial({ role: roles[0], prompt: "test" });
  await run(result.task, (patch) => Object.assign(result, patch));
  expect(result.status).toBe(expected);
  expect(result.error).toBeTruthy();
});
