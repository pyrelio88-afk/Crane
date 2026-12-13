import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ToastStack } from "../components/InlineFeedback.tsx";
import { DRAWER_QUERY } from "../lib/layout.ts";
import { useAppStore } from "../store/app-store.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useAppStore.setState({ navigationOpen: false, toasts: [] });
});

it("defers the persistent receipt only while navigation is modal, without resetting a timed Undo", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === DRAWER_QUERY }));
  const restore = vi.fn(), undo = vi.fn();
  const { pushToast, toggleNavigation } = useAppStore.getState();
  const receipt = pushToast({ message: "已删除项目「校对」", actionLabel: "恢复", durationMs: 0, onAction: restore });
  pushToast({ message: "已删除「讨论」", actionLabel: "撤销", durationMs: 8000, onAction: undo });
  render(<ToastStack />);
  const button = (name: string) => screen.queryByRole("button", { name });
  expect(button("恢复")).toBeVisible();
  act(() => { vi.advanceTimersByTime(1000); toggleNavigation(true); });
  expect(button("恢复")).toBeNull();
  expect(button("撤销")).toBeVisible();
  act(() => { vi.advanceTimersByTime(7000); });
  expect(button("撤销")).toBeNull();
  expect(useAppStore.getState().toasts.map((t) => t.id)).toEqual([receipt]);
  expect(restore).not.toHaveBeenCalled();
  expect(undo).not.toHaveBeenCalled();
  act(() => toggleNavigation(false));
  fireEvent.click(button("恢复")!);
  expect(restore).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().toasts).toHaveLength(0);
});

it("docks timed status and real Undo inside navigation without restarting either lifetime", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === DRAWER_QUERY }));
  const { pushToast, toggleNavigation } = useAppStore.getState();
  const undo = vi.fn();
  const message = "已恢复项目「档案」";
  pushToast({ message, tone: "success" });
  pushToast({ message: "已删除「讨论」", actionLabel: "撤销", durationMs: 8000, onAction: undo });
  const { container } = render(<div role="dialog" aria-modal="true" />);
  const dock = container.firstElementChild as HTMLDivElement;
  render(<ToastStack drawerHost={dock} />);
  act(() => { vi.advanceTimersByTime(1600); toggleNavigation(true); });
  const action = screen.getByRole("button", { name: "撤销" });
  expect(dock).toContainElement(screen.getByText(message));
  expect(dock).toContainElement(action);
  expect(action).toHaveAccessibleDescription("已删除「讨论」");
  fireEvent.pointerEnter(action);
  act(() => { vi.advanceTimersByTime(2800); toggleNavigation(false); });
  expect(screen.getByText(message)).toBeVisible();
  act(() => { vi.advanceTimersByTime(100); toggleNavigation(true); });
  expect(screen.queryByText(message)).toBeNull();
  act(() => screen.getByRole("button", { name: "撤销" }).focus());
  act(() => vi.advanceTimersByTime(3499));
  expect(screen.getByRole("button", { name: "撤销" })).toHaveFocus();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
  expect(undo).not.toHaveBeenCalled();
});

it("keeps live receipts, replacing only the selected one through progress and completion", () => {
  vi.useFakeTimers();
  const { pushToast } = useAppStore.getState();
  const actions = ["甲", "乙", "丙", "丁"].map((name) => {
    const receipt = pushToast({ message: name, actionLabel: "恢复", durationMs: 0,
      onAction: () => pushToast({ message: "处理中", durationMs: 0 }, receipt) });
    return receipt;
  });
  render(<ToastStack />);
  const buttons = screen.getAllByRole("button", { name: "恢复" });
  expect(buttons).toHaveLength(4);
  expect(buttons[1]).toHaveAccessibleDescription("乙");
  fireEvent.click(buttons[0]);
  expect(screen.getByText("处理中")).toBeVisible();
  act(() => { pushToast({ message: "已恢复" }, actions[0]); });
  expect(useAppStore.getState().toasts.map((item) => item.id)).toEqual(actions);
  expect(screen.getAllByRole("button", { name: "恢复" })).toEqual(buttons.slice(1));
  act(() => vi.advanceTimersByTime(4500));
  expect(useAppStore.getState().toasts.map((item) => item.id)).toEqual(actions.slice(1));
});
