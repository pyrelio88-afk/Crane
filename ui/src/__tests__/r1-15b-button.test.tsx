import React from "react";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Button, IconButton } from "../components/ui/Button.tsx";
import { AgentWorkbench } from "../modes/agent/AgentWorkbench.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.doUnmock("../components/ui/is-dev.ts");
  vi.unstubAllGlobals();
});

describe("R1-15b Button loading", () => {
  it("swallows pointer and keyboard activation (both arrive as click) and marks aria-busy + aria-disabled", () => {
    const onClick = vi.fn();
    render(<Button variant="primary" loading onClick={onClick}>运行</Button>);
    const button = screen.getByRole("button", { name: "运行" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    expect(fireEvent.click(button)).toBe(false);
    // Enter/Space reach a <button> as a click with detail 0 (jsdom does not synthesise it from keyDown): also prevented.
    expect(fireEvent.click(button, { detail: 0 })).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("a loading submit button does not submit its form; the same button submits once loading ends", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    const { rerender } = render(<form onSubmit={onSubmit}><Button type="submit" variant="primary" loading>创建</Button></form>);
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(<form onSubmit={onSubmit}><Button type="submit" variant="primary" loading={false}>创建</Button></form>);
    const idle = screen.getByRole("button", { name: "创建" });
    expect(idle).not.toHaveAttribute("aria-disabled");
    fireEvent.click(idle);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe("R1-15b asChild trade-offs", () => {
  it("the parent's onClick replaces the child's own (no handler merging) and dev builds warn about it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parent = vi.fn();
    const child = vi.fn();
    render(<Button asChild onClick={parent}><a href="#x" onClick={child}>打开</a></Button>);
    fireEvent.click(screen.getByRole("link", { name: "打开" }));
    expect(parent).toHaveBeenCalledTimes(1);
    expect(child).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("onClick"));
  });

  it("maps disabled to aria-disabled on the child (a link or label has no disabled state) and stays quiet without clashes", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<Button asChild disabled><a href="#y">链接</a></Button>);
    const link = screen.getByRole("link", { name: "链接" });
    expect(link).toHaveAttribute("aria-disabled", "true");
    expect(link).not.toHaveAttribute("disabled");
    expect(warn).not.toHaveBeenCalled();
  });

  it("a disabled asChild swallows activation: the caller's onClick is not called and the link's default (navigation) is prevented", () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button asChild disabled onClick={onClick}><a href="#z">跳转</a></Button>);
    const link = screen.getByRole("link", { name: "跳转" });
    expect(fireEvent.click(link)).toBe(false);
    expect(fireEvent.click(link, { detail: 0 })).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
    rerender(<Button asChild onClick={onClick}><a href="#z">跳转</a></Button>);
    const enabled = screen.getByRole("link", { name: "跳转" });
    expect(enabled).not.toHaveAttribute("aria-disabled");
    expect(fireEvent.click(enabled)).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("R1h S-1 git discard guards confirm in the danger look", () => {
  it("both armed 确认丢弃 buttons (file row and hunk) carry crane-ui-button--danger, unlike Cancel", async () => {
    const thread = { key: "coder/test", roleId: "coder", sessionId: "test", title: "Test", updated: 1, running: false };
    const rawDiff = ["diff --git a/src/test.ts b/src/test.ts", "@@ -1 +1 @@", "-index", "+working copy", ""].join("\n");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.endsWith("/diff")
      ? { rawDiff } : { git: true, entries: [{ path: "src/test.ts", staged: false, unstaged: true }] })));
    render(<AgentWorkbench embedded thread={thread} activeTab="diff" onChangeTab={() => {}} onAddReviewComment={() => {}} />);
    await screen.findByText("working copy");
    fireEvent.click(screen.getByRole("button", { name: "丢弃 src/test.ts 未提交改动" }));
    fireEvent.click(screen.getByRole("button", { name: "丢弃修改块 1" }));
    const confirms = screen.getAllByRole("button", { name: "确认丢弃" });
    expect(confirms).toHaveLength(2);
    for (const confirm of confirms) {
      expect(confirm).toHaveClass("crane-ui-button", "crane-ui-button--danger", "crane-ui-button--sm");
      expect(confirm).not.toHaveClass("crane-ui-button--secondary");
      expect(confirm).toBeEnabled();
    }
    for (const cancel of screen.getAllByRole("button", { name: "取消" })) expect(cancel).not.toHaveClass("crane-ui-button--danger");
  });
});

describe("R1-15b IconButton accessible name", () => {
  it("accepts a non-empty aria-labelledby instead of aria-label", () => {
    render(<><span id="lbl">关闭面板</span><IconButton aria-labelledby="lbl">x</IconButton></>);
    expect(screen.getByRole("button", { name: "关闭面板" })).toHaveClass("crane-ui-icon-button");
  });

  it("production builds (DEV=false) only console.error a nameless IconButton instead of throwing", async () => {
    vi.resetModules();
    vi.doMock("../components/ui/is-dev.ts", () => ({ isDev: () => false }));
    const { IconButton: ProdIconButton } = await import("../components/ui/Button.tsx");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<ProdIconButton aria-label=" ">x</ProdIconButton>)).not.toThrow();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("IconButton needs a non-empty aria-label"));
    expect(screen.getByRole("button")).toHaveClass("crane-ui-icon-button");
  });

  it("dev builds still throw when both aria-label and aria-labelledby are blank", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<IconButton aria-label="" aria-labelledby=" ">x</IconButton>)).toThrow(/aria-labelledby/);
  });
});

describe("R1-15b modes/agent uses only the button primitives", () => {
  const dir = resolve(process.cwd(), "src/modes/agent");
  const legacy = /crane-(?:(?:primary|secondary|icon-button|danger|ghost|btn-sm|btn-lg|round-btn)(?![\w-])|pill-[\w-]+)/;
  it("has no legacy button class in any modes/agent source file", () => {
    const hits = readdirSync(dir).filter((file) => /\.tsx?$/.test(file))
      .flatMap((file) => readFileSync(resolve(dir, file), "utf8").split("\n").map((line, i) => [file, i + 1, line] as const))
      .filter(([, , line]) => legacy.test(line))
      .map(([file, line]) => `${file}:${line}`);
    expect(hits).toEqual([]);
  });
});
