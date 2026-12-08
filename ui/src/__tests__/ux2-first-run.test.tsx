import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FirstRunGuide } from "../features/onboarding/FirstRunGuide.tsx";
import { FIRST_RUN_KEY, OPEN_LOCAL_IMPORT_EVENT, firstRunSteps } from "../features/onboarding/first-run.ts";
import { useAppStore } from "../store/app-store.ts";

// UX 第 2 批 · 首次启动三步引导（进度可见、可跳过、只出现一次）与一键导入已有配置（导入前预览）。
let world: { providers: unknown[]; bots: unknown[]; threads: Array<Record<string, unknown>> };
let posts: Array<{ url: string; body: any }>;
const CANDIDATES = [
  { id: "claude-code:a", source: "claude-code", file: "~/.claude/settings.json", name: "Claude Code 导入", baseUrl: "https://relay.example.test", protocol: "anthropic", model: "claude-sonnet-4-5", keyHint: "0001", importable: true },
  { id: "codex:b", source: "codex", file: "~/.codex/config.toml", name: "Codex 导入", baseUrl: "https://codex.example.test/v1", protocol: "openai-responses", keyHint: "0002", importable: true, duplicate: true },
  { id: "cc-switch:c", source: "cc-switch", file: "~/.cc-switch/cc-switch.db", name: "CC Switch · Routed", baseUrl: "http://127.0.0.1:15721/v1", protocol: "openai-responses", importable: false, note: "这一项由 CC Switch 的本地路由托管" },
];

beforeEach(() => {
  localStorage.clear();
  world = { providers: [], bots: [], threads: [] };
  posts = [];
  useAppStore.setState({ quotaOpen: false });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ imported: [{ id: "claude-code:a", providerId: "p1", name: "Claude Code 导入" }], skipped: [] });
    }
    if (url === "/api/pool") return Response.json({ providers: world.providers });
    if (url === "/api/bots") return Response.json({ bots: world.bots, presets: [] });
    if (url === "/api/threads") return Response.json(world.threads);
    if (url === "/api/import/local-configs") return Response.json({ candidates: CANDIDATES, problems: [] });
    return Response.json({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const guide = () => screen.queryByRole("complementary", { name: "新手引导" });

describe("firstRunSteps", () => {
  it("counts accounts, then a Bot or a thread, then an answered message", () => {
    expect(firstRunSteps({ providers: 0, bots: 0, threads: [] }).map((s) => s.done)).toEqual([false, false, false]);
    // Found in the real browser (e2e): Core marks a brand-new empty session `answered` (its creation event counts),
    // so step 3 must look for a finished turn (turnStatus "done"), not `answered`.
    expect(firstRunSteps({ providers: 1, bots: 0, threads: [{ kind: "dm", answered: true }] }).map((s) => s.done)).toEqual([true, true, false]);
    expect(firstRunSteps({ providers: 1, bots: 0, threads: [{ kind: "dm", answered: true, turnStatus: "error" }] }).map((s) => s.done)).toEqual([true, true, false]);
    expect(firstRunSteps({ providers: 1, bots: 1, threads: [{ kind: "dm", answered: true, turnStatus: "done" }] }).map((s) => s.done)).toEqual([true, true, true]);
    expect(firstRunSteps({ providers: 1, bots: 1, threads: [{ kind: "room", answered: true }] }).map((s) => s.done)).toEqual([true, true, true]);
  });
});

describe("FirstRunGuide", () => {
  it("shows three steps with visible progress on a fresh install, and skipping hides it for good", async () => {
    const { unmount } = render(<FirstRunGuide />);
    await waitFor(() => expect(guide()).not.toBeNull());
    const box = within(guide()!);
    expect(box.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
    expect(box.getByText("还剩 3 步")).toBeInTheDocument();
    expect(box.getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(box.getByRole("button", { name: "收起" }));
    expect(guide()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开新手引导" }));
    fireEvent.click(within(guide()!).getByRole("button", { name: "跳过引导" }));
    expect(guide()).toBeNull();
    expect(localStorage.getItem(FIRST_RUN_KEY)).toBe("skipped");
    unmount();
    render(<FirstRunGuide />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(guide()).toBeNull();
  });

  it("does not appear for someone who already has accounts the first time it checks", async () => {
    world.providers = [{ id: "p" }];
    render(<FirstRunGuide />);
    await waitFor(() => expect(localStorage.getItem(FIRST_RUN_KEY)).toBe("done"));
    expect(guide()).toBeNull();
  });

  it("follows progress as steps get done, and after all three it says so once and never comes back", async () => {
    const { unmount } = render(<FirstRunGuide />);
    await waitFor(() => expect(guide()).not.toBeNull());
    world.providers = [{ id: "p" }];
    world.threads = [{ kind: "dm", key: "coder/1", answered: true }];
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(within(guide()!).getByText("还剩 1 步")).toBeInTheDocument());
    expect(within(guide()!).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2");
    world.threads = [{ kind: "dm", key: "coder/1", answered: true, turnStatus: "done" }];
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(within(guide()!).getByText("三步都完成了")).toBeInTheDocument());
    expect(localStorage.getItem(FIRST_RUN_KEY)).toBe("done");
    fireEvent.click(within(guide()!).getByRole("button", { name: "完成" }));
    expect(guide()).toBeNull();
    unmount();
    render(<FirstRunGuide />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(guide()).toBeNull();
  });

  it("step 1 opens the compute pool and the import preview", async () => {
    render(<FirstRunGuide />);
    await waitFor(() => expect(guide()).not.toBeNull());
    fireEvent.click(within(guide()!).getByRole("button", { name: "打开算力舱" }));
    expect(useAppStore.getState().quotaOpen).toBe(true);
    fireEvent.click(within(guide()!).getByRole("button", { name: /导入已有配置/ }));
    expect(await screen.findByRole("dialog", { name: /导入已有配置/ })).toBeInTheDocument();
  });
});

describe("Import preview", () => {
  it("lists what was found with only the key's last 4 characters, and imports only what is ticked", async () => {
    world.providers = [{ id: "p" }]; // the guide itself stays hidden; the import dialog still opens from anywhere
    render(<FirstRunGuide />);
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_LOCAL_IMPORT_EVENT)); });
    const dialog = await screen.findByRole("dialog", { name: /导入已有配置/ });
    const box = within(dialog);
    await box.findByText("Claude Code 导入");
    expect(box.getByText(/•••• 0001/)).toBeInTheDocument();
    const boxes = box.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([[true, false], [false, true], [false, true]]);
    expect(box.getByText("已在算力舱中")).toBeInTheDocument();
    expect(box.getByText(/本地路由托管/)).toBeInTheDocument();
    fireEvent.click(box.getByRole("button", { name: "导入所选（1）" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: "/api/import/local-configs", body: { ids: ["claude-code:a"] } });
    expect(await box.findByText("已导入 1 项")).toBeInTheDocument();
  });
});
