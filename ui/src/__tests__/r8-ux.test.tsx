import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { REFRESH_COALESCE_MS, useAppStore } from "../store/app-store.ts";
import { InlineBanner } from "../components/InlineFeedback.tsx";
import { describeError } from "../lib/error-copy.ts";

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("R8 不打断：server-pushed refreshes are coalesced", () => {
  it("a burst of 25 SSE-driven refresh requests bumps the workspace revision once", () => {
    vi.useFakeTimers();
    const start = useAppStore.getState().workspaceRevision;
    for (let i = 0; i < 25; i++) useAppStore.getState().requestWorkspaceRefresh();
    expect(useAppStore.getState().workspaceRevision).toBe(start);
    vi.advanceTimersByTime(REFRESH_COALESCE_MS + 1);
    expect(useAppStore.getState().workspaceRevision).toBe(start + 1);
    useAppStore.getState().requestWorkspaceRefresh();
    vi.advanceTimersByTime(REFRESH_COALESCE_MS + 1);
    expect(useAppStore.getState().workspaceRevision).toBe(start + 2);
  });
});

describe("R8 界面自己说明自己：outcome-unknown errors in plain words", () => {
  const raw = "server: upstream accepted the request but the reply was lost or corrupt; not re-sent to another account (no double delivery): socket hang up";
  it("maps the three-state delivery error to 结果未知 + what to do, keeping the raw detail", () => {
    render(<InlineBanner tone="error" message={raw} />);
    expect(screen.getByRole("alert")).toHaveTextContent("结果未知");
    expect(screen.getByRole("alert")).toHaveTextContent("没有自动重发");
    expect(screen.getByText("技术细节")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("socket hang up");
  });
  it("unknown messages pass through untouched", () => {
    expect(describeError("ECONNREFUSED 127.0.0.1:1")).toBeNull();
    render(<InlineBanner tone="error" message="ECONNREFUSED 127.0.0.1:1" />);
    expect(screen.getByRole("alert")).toHaveTextContent("ECONNREFUSED 127.0.0.1:1");
  });
});
