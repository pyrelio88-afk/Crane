import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastStack } from "../components/InlineFeedback.tsx";
import { ApiError } from "../lib/api.ts";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";
import { useAppStore } from "../store/app-store.ts";

const message = "消息未发送。原会话已不可用，请核对会话列表。";
const box = () => screen.getByRole("textbox", { name: "开发指令" });
const send = (value: string) => {
  fireEvent.change(box(), { target: { value } });
  fireEvent.keyDown(box(), { key: "Enter" });
};
function editor(id: string, running: boolean, onSend: () => Promise<void>) {
  return <UnifiedComposer key={id} running={running} onSend={onSend}
    thread={{ key: "role/" + id, roleId: "role", sessionId: id, title: "不应展示的标题", running, updated: 1 }}
    reviewComments={[]} runtime={null} onRuntimeUpdated={() => {}} onProjectUpdated={() => {}}
    onRemoveComment={() => {}} onClearComments={() => {}} onCancel={async () => {}} />;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [], cards: [], items: [] })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useAppStore.setState({ toasts: [], language: "zh-CN" });
});

it.each([true, false])("survives origin loss on either side of rejection (queued: %s)", async (queued) => {
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_, fail) => { reject = fail; });
  const submit = vi.fn(() => pending);
  const other = vi.fn(async () => {});
  const restore = vi.fn();
  const undo = useAppStore.getState().pushToast({ message: "另一个项目", actionLabel: "恢复", durationMs: 0, onAction: restore });
  render(<ToastStack />);
  const pane = render(editor("A", queued, submit));
  send("上一条未发出的输入");
  const switchToB = () => {
    pane.rerender(editor("B", false, other));
    box().focus();
    fireEvent.change(box(), { target: { value: "另一条草稿" } });
  };
  if (!queued) switchToB();
  await act(async () => { reject(new ApiError(410, "不应公开的服务端文本")); });
  expect(screen.queryByRole("alert")).toBeNull();
  const status = screen.getByText(message).closest('[role="status"]');
  if (queued) {
    expect(box()).toHaveValue("上一条未发出的输入");
    switchToB();
  }
  expect(box()).toHaveValue("另一条草稿");
  expect(box()).toHaveFocus();
  expect(screen.getByText(message).closest('[role="status"]')).toBe(status);
  expect(status).toBeVisible();
  expect(useAppStore.getState().toasts.map((item) => item.message)).toEqual(["另一个项目", message]);
  expect(useAppStore.getState().toasts[0].id).toBe(undo);
  expect(useAppStore.getState().toasts[1].onAction).toBeUndefined();
  expect(restore).not.toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
  pane.rerender(editor("A", false, submit));
  expect(box()).toHaveValue("上一条未发出的输入");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps recoverable errors local, respects a newer draft, and does not announce success as a refusal", async () => {
  const submit = vi.fn().mockRejectedValueOnce(new ApiError(409, "会话已删除")).mockResolvedValueOnce(undefined);
  render(<ToastStack />);
  render(editor("A", false, submit));
  await act(async () => {
    send("原内容");
    fireEvent.change(box(), { target: { value: "新内容" } });
  });
  expect(screen.getByRole("alert")).toHaveTextContent("会话已删除");
  expect(box()).toHaveValue("新内容");
  await act(async () => { send("已确认的新内容"); });
  expect(submit).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState().toasts).toHaveLength(0);
});

it("retains distinct refusals without restarting earlier clocks or replaying requests", async () => {
  vi.useFakeTimers();
  useAppStore.setState({ language: "en" });
  const submit = vi.fn().mockRejectedValue(new ApiError(410, "untrusted diagnostic"));
  render(<ToastStack />);
  render(editor("A", false, submit));
  await act(async () => { send("first"); });
  act(() => vi.advanceTimersByTime(1000));
  await act(async () => { send("second"); });
  const notices = useAppStore.getState().toasts;
  expect(notices).toHaveLength(2);
  expect(notices[0].id).not.toBe(notices[1].id);
  expect(screen.getAllByText(/Message not sent/)).toHaveLength(2);
  act(() => vi.advanceTimersByTime(3500));
  expect(useAppStore.getState().toasts).toEqual([notices[1]]);
  act(() => vi.advanceTimersByTime(1000));
  expect(useAppStore.getState().toasts).toHaveLength(0);
  expect(submit).toHaveBeenCalledTimes(2);
});
