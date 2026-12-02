import { afterEach, expect, it, vi } from "vitest";
import { connectTicketSSE, streamPostSSE } from "../lib/api.ts";
import { afterVisualExit } from "../lib/visual-exit.ts";
import { mergedWorktreePr, type ThreadPullRequest } from "../modes/agent/merged-pr.ts";
import type { WorktreeBinding } from "../modes/agent/types.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("does not mistake a CRLF split across chunks for an empty SSE line", async () => {
  const bytes = new TextEncoder();
  const body = new ReadableStream({
    start(writer) {
      for (const text of ["event: reply\r", "\n", "id: 6\r\ndata: {\"t\":\r", "\ndata: \"鹤\"}\r\n\r", "\n"]) {
        writer.enqueue(bytes.encode(text));
      }
      writer.close();
    },
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  const event = vi.fn();
  await streamPostSSE("/api/test", {}, event);
  expect(event).toHaveBeenCalledTimes(1);
  expect(event).toHaveBeenCalledWith({ id: "6", event: "reply", data: { t: "鹤" } });
});

it("retries an empty stream ticket and aborts its outstanding request on disposal", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(async () => Response.json({}));
  const status = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", vi.fn());
  const dispose = connectTicketSSE("/api/events", () => {}, status);
  await vi.advanceTimersByTimeAsync(1001);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(status).toHaveBeenCalledWith("closed");
  dispose();
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("waits for the declared exit transition, ignoring indefinite child animations", () => {
  vi.useFakeTimers();
  const element = document.createElement("div");
  const clip = (endTime: number) => ({
    effect: { getComputedTiming: () => ({ endTime }) }, currentTime: 0, playbackRate: 1, playState: "running",
    finished: new Promise(() => {}),
  });
  Object.defineProperty(element, "getAnimations", { value: () => [clip(380), clip(Infinity)] });
  const done = vi.fn();
  afterVisualExit(element, done, true);
  vi.advanceTimersByTime(340);
  expect(done).not.toHaveBeenCalled();
  vi.advanceTimersByTime(90);
  expect(done).toHaveBeenCalledOnce();
});

it("cancels the scheduled exit when a panel opens again", () => {
  vi.useFakeTimers();
  const element = document.createElement("div");
  Object.defineProperty(element, "getAnimations", { value: () => [{
    effect: { getComputedTiming: () => ({ endTime: 150 }) },
    currentTime: 0, playbackRate: 1, playState: "running", finished: new Promise(() => {}),
  }] });
  const done = vi.fn();
  afterVisualExit(element, done)();
  vi.advanceTimersByTime(250);
  expect(done).not.toHaveBeenCalled();
});

it("only auto archives a verified same-origin merge for the current worktree branch and base", () => {
  const worktree: WorktreeBinding = {
    mode: "worktree", threadKey: "r/s", projectId: "p", repoPath: "repo", worktreePath: "worktree",
    createdAt: 10, branch: "feature", baseBranch: "main",
  };
  const pr: ThreadPullRequest = {
    number: 1, url: "https://example.invalid/pr/1", state: "merged", headBranch: "feature",
    baseBranch: "main", headFromOrigin: true, createdAt: 11, mergedAt: 12,
  };
  expect(mergedWorktreePr(worktree, [pr])).toBe(pr);
  expect(mergedWorktreePr({ ...worktree, mode: "local" }, [pr])).toBeUndefined();
  expect(mergedWorktreePr(worktree, [
    { ...pr, headFromOrigin: false }, { ...pr, createdAt: 9 }, { ...pr, state: "closed" },
    { ...pr, baseBranch: "release" }, { ...pr, mergedAt: undefined },
  ])).toBeUndefined();
});
