import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";

const original = "目标：说明变化。限制：不要部署；输出：列出3步。";
const organized = "目标：说明变化。\n限制：不要部署；\n输出：列出3步。";
const thread = { key: "coder/p", roleId: "coder", sessionId: "p", title: "稿件", updated: 1, running: false };
const key = "crane_code_draft:" + thread.key;
const calls: string[] = [];
const button = (name: string) => screen.getByRole("button", { name });
const add = () => fireEvent.click(button("附件和文件"));
const tidy = () => fireEvent.click(button("整理提示词（本机）"));
const open = () => { add(); tidy(); };

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (path: string, options?: RequestInit) => {
    calls.push([options?.method ?? "GET", path, options?.body ?? ""].join(" ").trim());
    const data = { cards: [], entries: [], bots: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(data), json: async () => data };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function mount(value = original) {
  const send = vi.fn(async () => {});
  const mention = vi.fn();
  localStorage.setItem(key, JSON.stringify(value));
  localStorage.setItem("crane_code_refs:" + thread.key, JSON.stringify(["docs/an.md"]));
  localStorage.setItem("crane_code_imgs:" + thread.key, JSON.stringify(["snapshot.png"]));
  const view = <UnifiedComposer thread={thread} reviewComments={[]} runtime={null} running={false}
    onRuntimeUpdated={() => {}} onProjectUpdated={() => {}} onRemoveComment={() => {}} onClearComments={() => {}}
    onSend={send} onCancel={async () => {}} onMentionBot={mention} />;
  const mounted = render(view);
  const box = screen.getByRole("textbox", { name: "开发指令" }) as HTMLTextAreaElement;
  calls.length = 0;
  return { box, mention, send, mounted, view };
}

it("existing + menu makes only its two same-origin role-card reads", () => {
  mount();
  add();
  fireEvent.click(button("关闭附件选项"));
  expect(calls).toEqual(["GET /api/role-cards", "GET /api/role-cards"]);
});

it("keeps both previews in memory, cancels to the exact original, and cannot dispatch", () => {
  const { box, send, mention } = mount();
  const writes = vi.spyOn(Storage.prototype, "setItem");
  open();
  expect(screen.getByRole("dialog", { name: "整理提示词（本机）" })).toHaveTextContent(original);
  expect(screen.getByText(organized, { normalizer: (s) => s }).textContent).toBe(organized);
  expect(box.value).toBe(original);
  fireEvent.click(button("取消"));
  expect(writes).not.toHaveBeenCalled();
  expect(box).toHaveFocus();
  expect(send).not.toHaveBeenCalled();
  expect(mention).not.toHaveBeenCalled();
  expect(calls).toEqual(["GET /api/role-cards", "GET /api/role-cards"]);
});

it("applies once, preserves quoted files and images, and can undo without sending", () => {
  const { box, send, mention } = mount();
  const writes = vi.spyOn(Storage.prototype, "setItem");
  open();
  fireEvent.click(button("应用到草稿"));
  expect(box.value).toBe(organized);
  expect(box).toHaveFocus();
  expect(writes.mock.calls).toEqual([[key, JSON.stringify(organized)]]);
  expect(calls).toEqual(["GET /api/role-cards", "GET /api/role-cards"]);
  calls.length = 0;
  add();
  fireEvent.click(button("撤销整理"));
  expect(box.value).toBe(original);
  expect(JSON.parse(localStorage.getItem(key)!)).toBe(original);
  expect(button("移除引用 docs/an.md")).toBeInTheDocument();
  expect(button("移除图片 snapshot.png")).toBeInTheDocument();
  expect(send).not.toHaveBeenCalled();
  expect(mention).not.toHaveBeenCalled();
  expect(calls).toEqual(["GET /api/role-cards", "GET /api/role-cards"]);
});

it("limits changes to a selected paragraph and restores a reversed selection", () => {
  const prefix = "不作修改。\n";
  const suffix = "\n保留结语。";
  const { box } = mount(prefix + original + suffix);
  box.setSelectionRange(prefix.length, prefix.length + original.length, "backward");
  open();
  fireEvent.click(button("替换选区"));
  expect(box.value).toBe(prefix + organized + suffix);
  expect(box.selectionStart).toBe(prefix.length);
  expect(box.selectionEnd).toBe(prefix.length + organized.length);
  add();
  fireEvent.click(button("撤销整理"));
  expect(box.selectionEnd).toBe(prefix.length + original.length);
  expect(box.selectionDirection).toBe("backward");
});

it.each(["@伙伴 ", "https://example.invalid/", "/review ", "{{文本}}", "代码：\x60x\x60", "😀", "「", "   "])(
  "does not transform structured or ambiguous content %s", (prefix) => {
    const { box, send, mention } = mount(prefix + original);
    open();
    expect(screen.getByRole("status")).toHaveTextContent("暂不调整");
    expect(screen.queryByRole("button", { name: "应用到草稿" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(button("附件和文件")).toHaveFocus();
    expect(box.value).toBe(prefix + original);
    expect(send).not.toHaveBeenCalled();
    expect(mention).not.toHaveBeenCalled();
  },
);

it("does not reuse an old suggestion after edit/revert, or an undo after another edit", () => {
  const { box } = mount();
  open();
  fireEvent.change(box, { target: { value: "改" } });
  fireEvent.change(box, { target: { value: original } });
  expect(screen.queryByRole("button", { name: "应用到草稿" })).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  open();
  fireEvent.click(button("应用到草稿"));
  fireEvent.change(box, { target: { value: "别覆盖" } });
  add();
  expect(screen.queryByRole("button", { name: "撤销整理" })).toBeNull();
  expect(box.value).toBe("别覆盖");
});

it("never overwrites a newer draft in another tab, even before storage notification", () => {
  const { box } = mount();
  open();
  localStorage.setItem(key, JSON.stringify("新版本"));
  fireEvent.click(button("应用到草稿"));
  expect(localStorage.getItem(key)).toBe(JSON.stringify("新版本"));
  expect(box.value).toBe(original);
  expect(screen.getByRole("status")).toHaveTextContent("草稿已变");
});

it("permits no action during composition and leaves composing Enter alone", () => {
  const { box, send } = mount();
  fireEvent.compositionStart(box);
  fireEvent.keyDown(box, { key: "Enter", isComposing: true });
  add();
  expect(button("整理提示词（本机）")).toBeDisabled();
  fireEvent.compositionEnd(box);
  tidy();
  fireEvent.compositionStart(box);
  expect(screen.queryByRole("button", { name: "应用到草稿" })).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("does not claim an optimization when no new structure exists", () => {
  const { box } = mount("目标：请写简报。");
  open();
  expect(screen.getByRole("status")).toHaveTextContent("无需调整");
  expect(screen.queryByRole("button", { name: "应用到草稿" })).toBeNull();
  expect(box.value).toBe("目标：请写简报。");
});
