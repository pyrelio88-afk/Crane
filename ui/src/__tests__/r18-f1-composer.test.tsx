import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";
import { filterTemplates, slashQuery } from "../components/SlashTemplateMenu.tsx";

const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body });

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => ok({ cards: [], entries: [] })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function mount(onSend = vi.fn(async () => {})) {
  render(<UnifiedComposer
    thread={{ key: "coder/s9", roleId: "coder", sessionId: "s9", title: "T", updated: 1, running: false }}
    reviewComments={[]} runtime={null} running={false}
    onRuntimeUpdated={() => {}} onProjectUpdated={() => {}}
    onRemoveComment={() => {}} onClearComments={() => {}} onSend={onSend} onCancel={async () => {}} />);
  return { box: screen.getByRole("textbox", { name: "开发指令" }) as HTMLTextAreaElement, onSend };
}

describe("R18-F1 「/」 templates", () => {
  it("filters by trigger or title, slash optional in the query", () => {
    expect(filterTemplates("/").map((t) => t.id)).toEqual(["review", "research", "handoff"]);
    expect(filterTemplates("/re").map((t) => t.id)).toEqual(["review", "research"]);
    expect(filterTemplates("/审查").map((t) => t.id)).toEqual(["review"]);
    expect(filterTemplates("/ＨＡＮＤ").map((t) => t.id)).toEqual(["handoff"]);
    expect(slashQuery("/re")).toBe("/re");
    expect(slashQuery("/re view")).toBeNull();
    expect(slashQuery("a/re")).toBeNull();
  });

  it("「/」 opens a listbox; ↑↓ move, Enter inserts instead of sending", async () => {
    const { box, onSend } = mount();
    fireEvent.change(box, { target: { value: "/" } });
    const list = screen.getByRole("listbox");
    const options = within(list).getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(box).toHaveAttribute("aria-expanded", "true");
    expect(box.getAttribute("aria-activedescendant")).toBe(options[0].id);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(within(screen.getByRole("listbox")).getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(within(screen.getByRole("listbox")).getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toContain("请汇总当前");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("typing narrows the list; Esc closes it and the next keystroke reopens it", () => {
    const { box } = mount();
    fireEvent.change(box, { target: { value: "/rev" } });
    expect(within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent?.trim())).toEqual(["/review深度代码审查"]);
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.change(box, { target: { value: "/re" } });
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2);
    fireEvent.change(box, { target: { value: "/zz" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByText(/没有匹配「\/zz」的模板/)).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "/res" } });
    fireEvent.click(screen.getByRole("option", { name: /research/ }));
    expect(box.value).toContain("请调研");
  });

  it("the mic button exposes aria-pressed", () => {
    mount();
    expect(screen.getByRole("button", { name: "语音输入" })).toHaveAttribute("aria-pressed", "false");
  });
});

describe("R18-F1 「＋」 panel and execution picker are real popovers", () => {
  it("「＋」 opens a labelled dialog with mode radios, image and file actions", () => {
    mount();
    const plus = screen.getByRole("button", { name: "附件和文件" });
    expect(plus).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(plus);
    const panel = screen.getByRole("dialog", { name: "附件选项" });
    expect(within(panel).getByRole("radiogroup", { name: "计划与权限" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: /附加图片/ })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: /引用工作区文件/ })).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "关闭附件选项" }));
    expect(screen.queryByRole("dialog", { name: "附件选项" })).toBeNull();
  });

  it("the 「项目默认」 chip is the execution picker and opens 执行设置", async () => {
    mount();
    const chip = screen.getByRole("button", { name: "供应商、账号和模型" });
    expect(chip.textContent).toContain("项目默认");
    fireEvent.click(chip);
    expect(await screen.findByRole("dialog", { name: "执行设置" })).toBeInTheDocument();
  });
});
