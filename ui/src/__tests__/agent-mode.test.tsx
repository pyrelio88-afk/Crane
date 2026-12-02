import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";
import { AgentWorkbench } from "../modes/agent/AgentWorkbench.tsx";
import { applyVsCodeThemeJson, clearVsCodeThemeVars } from "../lib/appearance.ts";

describe("Code workbench", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const value = url.includes("/role-cards") ? { cards: [{ id: "guard", name: "守卫", prompt: "审阅代码", tools: [] }] }
      : { current: "main", branches: ["main", "feature"], git: true };
    return { ok: true, text: async () => JSON.stringify(value) };
  })));

  afterEach(() => {
    cleanup();
    localStorage.clear();
    clearVsCodeThemeVars();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("filters threads, displays snoozed items, and restores a closed thread", () => {
    const onSnoozeThread = vi.fn();
    const onRestoreClosedThread = vi.fn();

    render(
      <ProjectSidebar
        projects={[{ id: "p1", name: "Crane", color: "#d9381e", monogram: "CR", repos: ["/repo"], primaryRepo: "/repo", scripts: [] }]}
        threads={[
          { key: "coder/s1", roleId: "coder", sessionId: "s1", title: "Worktree Diff", updated: 100, running: false, projectId: "p1" },
          { key: "coder/s2", roleId: "coder", sessionId: "s2", title: "Snoozed Task", updated: 90, running: false, snoozedUntil: Date.now() + 60_000 },
        ]}
        roles={[{ id: "coder", name: "码匠" }]}
        activeThreadKey="coder/s1"
        hasClosedThreads
        onSelectThread={() => {}}
        onCloseThread={() => {}}
        onRestoreClosedThread={onRestoreClosedThread}
        onTogglePin={() => {}}
        onSnoozeThread={onSnoozeThread}
        onCreateThread={async () => {}}
        onProjectCreated={() => {}}
        onRunScript={() => {}}
      />,
    );

    // R6: was 2 (the thread was rendered under its project AND again under 最近) — the user-reported duplicate.
    expect(screen.getAllByText("Worktree Diff")).toHaveLength(1);
    expect(screen.queryByText("Snoozed Task")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /恢复/ }));
    expect(onRestoreClosedThread).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "延后" }));
    expect(screen.getByText("Snoozed Task")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索线程" }), { target: { value: "missing" } });
    expect(screen.queryByText("Snoozed Task")).not.toBeInTheDocument();
  });

  it("creates a thread for the visible role and project selection after loading roles", async () => {
    const onCreateThread = vi.fn().mockResolvedValue(undefined);
    const sidebar = (roles: Array<{ id: string; name: string }>) => (
      <ProjectSidebar
        projects={[{ id: "p1", name: "Crane", color: "#d9381e", monogram: "CR", repos: ["/repo"], primaryRepo: "/repo", scripts: [] }]}
        threads={[]}
        roles={roles}
        activeThreadKey={null}
        hasClosedThreads={false}
        onSelectThread={() => {}}
        onCloseThread={() => {}}
        onRestoreClosedThread={() => {}}
        onTogglePin={() => {}}
        onSnoozeThread={() => {}}
        onCreateThread={onCreateThread}
        onProjectCreated={() => {}}
        onRunScript={() => {}}
      />
    );
    const { rerender } = render(sidebar([]));
    fireEvent.click(screen.getByRole("button", { name: "新建线程" }));
    expect(screen.getByRole("button", { name: "创建会话" })).toBeDisabled();
    rerender(sidebar([{ id: "reviewer", name: "复核员" }]));
    fireEvent.change(screen.getByRole("combobox", { name: "关联项目" }), { target: { value: "p1" } });
    await screen.findByRole("option", { name: "独立 Worktree" });
    fireEvent.change(screen.getByRole("combobox", { name: "线程工作目录" }), { target: { value: "worktree" } });
    fireEvent.change(screen.getByRole("combobox", { name: "基准分支" }), { target: { value: "feature" } });
    fireEvent.click(screen.getByRole("button", { name: "创建会话" }));
    expect(onCreateThread).toHaveBeenCalledWith({ roleId: "reviewer", projectId: "p1", useWorktree: true, baseBranch: "feature" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "创建会话" })).not.toBeInTheDocument());
  });

  it("supports Prompt Stash park/restore and ReviewComment chips on send", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onClearComments = vi.fn();

    render(
      <UnifiedComposer
        thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
        reviewComments={[{ id: "rc-1", file: "src/app.ts", line: 12, comment: "Use atomic write", createdAt: 1 }]}
        runtime={null}
        running={false}
        onRuntimeUpdated={() => {}}
        onProjectUpdated={() => {}}
        onRemoveComment={() => {}}
        onClearComments={onClearComments}
        onSend={onSend}
        onCancel={async () => {}}
      />,
    );

    expect(screen.getByText("src/app.ts:12")).toBeInTheDocument();

    const textarea = screen.getByRole("textbox", { name: "开发指令" });
    fireEvent.change(textarea, { target: { value: "Draft half thought" } });
    fireEvent.click(screen.getByRole("button", { name: "附件和文件" }));
    fireEvent.click(screen.getByRole("button", { name: "暂存当前草稿" }));
    expect((textarea as HTMLTextAreaElement).value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "附件和文件" }));
    fireEvent.click(screen.getByRole("button", { name: "暂存草稿 (1)" }));
    fireEvent.click(screen.getByText("Draft half thought"));
    expect((textarea as HTMLTextAreaElement).value).toBe("Draft half thought");

    fireEvent.click(screen.getByRole("button", { name: /发送/ }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0].text).toContain("src/app.ts:12 Use atomic write");
    await waitFor(() => expect(onClearComments).toHaveBeenCalled());
  });

  it("parses unified diff and creates ReviewComment chip from clicked diff line", async () => {
    const rawDiff = [
      "diff --git a/src/demo.ts b/src/demo.ts",
      "index 111..222 100644",
      "--- a/src/demo.ts",
      "+++ b/src/demo.ts",
      "@@ -1,2 +1,2 @@",
      "-const oldVal = 1;",
      "+const newVal = 2;",
    ].join("\n");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = url.includes("/diff")
          ? { rawDiff, files: [] }
          : { git: true, branch: "main", entries: [] };
        return { ok: true, text: async () => JSON.stringify(body) };
      }),
    );

    const onAddReviewComment = vi.fn();
    render(
      <AgentWorkbench
        thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
        activeTab="diff"
        onChangeTab={() => {}}
        onAddReviewComment={onAddReviewComment}
      />,
    );

    const addedLine = await screen.findByText("const newVal = 2;");
    fireEvent.click(addedLine);

    const commentInput = screen.getByPlaceholderText(/输入审阅修改要求/);
    fireEvent.change(commentInput, { target: { value: "Rename to nextVal" } });
    fireEvent.click(screen.getByRole("button", { name: /插入输入栏/ }));

    expect(onAddReviewComment).toHaveBeenCalledTimes(1);
    expect(onAddReviewComment.mock.calls[0][0].file).toBe("src/demo.ts");
    expect(onAddReviewComment.mock.calls[0][0].comment).toBe("Rename to nextVal");
  });

  it("imports VS Code JSON color theme variables cleanly", () => {
    const vars = applyVsCodeThemeJson(JSON.stringify({
      colors: {
        "editor.background": "#0f172a",
        "editor.foreground": "#f8fafc",
        "button.background": "#38bdf8",
      },
    }));
    expect(vars["--bg"]).toBe("#0f172a");
    expect(vars["--accent"]).toBe("#38bdf8");
    expect(document.documentElement.style.getPropertyValue("--bg")).toBe("#0f172a");
  });

  it("attaches a role card to a Code message and can explicitly clear it", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(
      <UnifiedComposer
        thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
        reviewComments={[]}
        runtime={null}
        running={false}
        onRuntimeUpdated={() => {}}
        onProjectUpdated={() => {}}
        onRemoveComment={() => {}}
        onClearComments={() => {}}
        onSend={onSend}
        onCancel={async () => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "附件和文件" }));
    fireEvent.click(screen.getByRole("button", { name: "角色卡" }));
    fireEvent.click(screen.getByRole("button", { name: "无附加角色卡" }));
    const textarea = screen.getByRole("textbox", { name: "开发指令" });
    fireEvent.change(textarea, { target: { value: "Pure execution test" } });
    fireEvent.click(screen.getByRole("button", { name: /发送/ }));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ text: "Pure execution test", roleCardId: null }));
    fireEvent.click(screen.getByRole("button", { name: "附件和文件" }));
    fireEvent.click(screen.getByRole("radio", { name: "逐次审批" }));
    expect(screen.getByRole("button", { name: /逐次审批/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "角色卡" }));
    fireEvent.click(await screen.findByRole("button", { name: "守卫" }));
    fireEvent.change(textarea, { target: { value: "Guard audit test" } });
    fireEvent.click(screen.getByRole("button", { name: /发送/ }));

    await waitFor(() => expect(onSend).toHaveBeenLastCalledWith({ text: "Guard audit test", mode: "ask", roleCardId: "guard" }));
  });

  it("lets the user retry a failed file listing without leaving the current draft", async () => {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.includes("/files?")) return new Response(JSON.stringify({ cards: [] }));
      reads++;
      if (reads === 1) return new Response(JSON.stringify({ error: "temporarily unavailable" }), { status: 503 });
      return new Response(JSON.stringify({ items: [{ name: "notes.md", dir: false }] }));
    }));
    render(<UnifiedComposer
      thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
      reviewComments={[]} runtime={null} running={false}
      onRuntimeUpdated={() => {}} onProjectUpdated={() => {}}
      onRemoveComment={() => {}} onClearComments={() => {}} onSend={async () => {}} onCancel={async () => {}}
    />);
    fireEvent.change(screen.getByRole("textbox", { name: "开发指令" }), { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "附件和文件" }));
    fireEvent.click(screen.getByRole("button", { name: "引用工作区文件" }));
    expect(await screen.findByText("无法读取此目录")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^重试$/ }));
    expect(await screen.findByRole("button", { name: "notes.md" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "开发指令" })).toHaveValue("Keep this draft");
  });
});
