import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Button, IconButton } from "../components/ui/Button.tsx";
import { ConfirmActionButton } from "../components/InlineFeedback.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const css = (file: string) => readFileSync(resolve(process.cwd(), file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("R1-15a Button", () => {
  it("renders a type=button secondary md button by default", () => {
    render(<Button>保存</Button>);
    const button = screen.getByRole("button", { name: "保存" });
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("type", "button");
    expect(button.className.split(" ")).toEqual(["crane-ui-button", "crane-ui-button--secondary"]);
    expect(button).not.toHaveAttribute("aria-busy");
  });

  it("maps every variant and size to exactly one class each and keeps caller classes last", () => {
    for (const variant of ["primary", "secondary", "ghost", "danger"] as const) {
      for (const size of ["sm", "md", "lg"] as const) {
        const { unmount } = render(<Button variant={variant} size={size} className="w-full">x</Button>);
        const classes = screen.getByRole("button").className.split(" ");
        expect(classes[0]).toBe("crane-ui-button");
        expect(classes.filter((c) => c.startsWith("crane-ui-button--"))).toEqual(
          size === "md" ? [`crane-ui-button--${variant}`] : [`crane-ui-button--${variant}`, `crane-ui-button--${size}`],
        );
        expect(classes.at(-1)).toBe("w-full");
        unmount();
      }
    }
  });

  it("does not fire onClick while disabled", () => {
    const onClick = vi.fn();
    render(<Button variant="primary" disabled onClick={onClick}>提交</Button>);
    const button = screen.getByRole("button", { name: "提交" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("marks loading with aria-busy and drops it when idle", () => {
    const { rerender } = render(<Button variant="primary" loading>运行</Button>);
    expect(screen.getByRole("button", { name: "运行" })).toHaveAttribute("aria-busy", "true");
    rerender(<Button variant="primary" loading={false}>运行</Button>);
    expect(screen.getByRole("button", { name: "运行" })).not.toHaveAttribute("aria-busy");
  });

  it("is a native focusable <button> (the browser maps Enter/Space to click); only type=submit submits its form", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    const onClick = vi.fn();
    render(<form onSubmit={onSubmit}><Button onClick={onClick}>取消</Button><Button type="submit" variant="primary">导入</Button></form>);
    const submit = screen.getByRole("button", { name: "导入" });
    expect(submit).toHaveAttribute("type", "submit");
    submit.focus();
    expect(submit).toHaveFocus();
    // jsdom has no default-action for key presses; a native <button> turns Enter/Space into click, which is what
    // the browser dispatches — so assert the click path (submit) and that the plain button does not submit.
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("forwards keyboard handlers and the ref to the button element", () => {
    const onKeyDown = vi.fn();
    const ref = React.createRef<HTMLButtonElement>();
    render(<Button ref={ref} onKeyDown={onKeyDown}>键</Button>);
    const button = screen.getByRole("button", { name: "键" });
    expect(ref.current).toBe(button);
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyDown(button, { key: " " });
    expect(onKeyDown.mock.calls.map(([event]) => event.key)).toEqual(["Enter", " "]);
  });

  it("asChild renders the child element (link) with the button look merged in and no type attribute", () => {
    render(<Button asChild className="justify-self-start"><a href="https://example.test/login" className="x">登录</a></Button>);
    const link = screen.getByRole("link", { name: "登录" });
    expect(link).toHaveAttribute("href", "https://example.test/login");
    expect(link).not.toHaveAttribute("type");
    expect(link.className.split(" ")).toEqual(["crane-ui-button", "crane-ui-button--secondary", "justify-self-start", "x"]);
  });
});

describe("R1-15a IconButton", () => {
  it("requires an accessible name (type + runtime)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // @ts-expect-error aria-label is required by the type
    expect(() => render(<IconButton><span>x</span></IconButton>)).toThrow(/aria-label/);
    expect(() => render(<IconButton aria-label="  "><span>x</span></IconButton>)).toThrow(/aria-label/);
  });

  it("uses tooltip as the native title unless a title is given, and reflects pressed state", () => {
    const onClick = vi.fn();
    const { rerender } = render(<IconButton aria-label="搜索" tooltip="搜索 (Ctrl+K)" onClick={onClick}><span aria-hidden>s</span></IconButton>);
    const button = screen.getByRole("button", { name: "搜索" });
    expect(button).toHaveAttribute("type", "button");
    expect(button).toHaveAttribute("title", "搜索 (Ctrl+K)");
    expect(button).toHaveClass("crane-ui-icon-button");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(<IconButton aria-label="搜索" tooltip="提示" title="标题" aria-pressed><span aria-hidden>s</span></IconButton>);
    expect(button).toHaveAttribute("title", "标题");
    expect(button).toHaveAttribute("aria-pressed", "true");
  });

  it("asChild (label around a file input) needs no aria-label and keeps the input's own name", () => {
    render(<IconButton asChild><label className="cursor-pointer">导入卡片<input type="file" className="sr-only" aria-label="导入卡片" /></label></IconButton>);
    const input = screen.getByLabelText("导入卡片");
    const label = input.closest("label");
    expect(label).toHaveClass("crane-ui-icon-button", "cursor-pointer");
    expect(label).not.toHaveAttribute("title");
    expect(label).not.toHaveAttribute("aria-label");
  });
});

describe("R1-15a ConfirmActionButton looks", () => {
  it("default trigger is the quiet delete IconButton; default confirm is secondary sm in the error colour", () => {
    render(<ConfirmActionButton ariaLabel="删除密钥" onConfirm={() => {}}>x</ConfirmActionButton>);
    const trigger = screen.getByRole("button", { name: "删除密钥" });
    expect(trigger.className).toBe("crane-ui-icon-button h-7 w-7 min-w-7 p-0 text-[var(--fg-3)] hover:text-[var(--err)]");
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "确认删除" }).className).toBe("crane-ui-button crane-ui-button--secondary crane-ui-button--sm text-[var(--err)]");
    expect(screen.getByRole("button", { name: "取消" }).className).toBe("crane-ui-button crane-ui-button--secondary crane-ui-button--sm text-[var(--fg-2)]");
  });

  it("look / confirmLook draw both parts with Button; the legacy className trigger stays plain but its confirm is a Button", () => {
    const { unmount } = render(
      <ConfirmActionButton ariaLabel="始终允许" confirmLabel="确认" look={{ variant: "secondary", size: "sm" }} confirmLook={{ variant: "primary", size: "sm" }} onConfirm={() => {}}>始终</ConfirmActionButton>,
    );
    fireEvent.click(screen.getByRole("button", { name: "始终允许" }));
    expect(screen.getByRole("button", { name: "确认" }).className).toBe("crane-ui-button crane-ui-button--primary crane-ui-button--sm");
    unmount();
    render(<ConfirmActionButton ariaLabel="吊销" confirmLabel="确认吊销" className="text-xs" onConfirm={() => {}}>吊销</ConfirmActionButton>);
    const trigger = screen.getByRole("button", { name: "吊销" });
    expect(trigger.className).toBe("text-xs");
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "确认吊销" }).className).toBe("crane-ui-button crane-ui-button--secondary crane-ui-button--sm text-[var(--err)]");
  });
});

describe("R1-15a button.css uses tokens only", () => {
  const button = css("src/components/ui/button.css");
  const tokens = css("src/styles/tokens.css");

  it("has no raw colours and no literal radii", () => {
    expect(button).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|(?<![\w-])(white|black)(?![\w-])/);
    for (const [, value] of button.matchAll(/border-radius:\s*([^;}]+)/g)) {
      expect(value.trim()).toMatch(/^(var\(--radius-(sm|full)\)|inherit)$/);
    }
  });

  it("every custom property it reads is defined in tokens.css", () => {
    const used = new Set([...button.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(10);
    for (const name of used) expect(tokens, name).toMatch(new RegExp(`(^|[\\s;{])${name}\\s*:`));
  });

  it("is imported by main.tsx right before r177.css (the legacy rules' cascade slot)", () => {
    const main = readFileSync(resolve(process.cwd(), "src/main.tsx"), "utf8");
    expect(main).toMatch(/import "\.\/components\/ui\/button\.css";\nimport "\.\/styles\/r177\.css";/);
  });
});
