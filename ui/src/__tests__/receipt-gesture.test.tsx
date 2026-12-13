import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ToastStack } from "../components/InlineFeedback.tsx";
import { useAppStore } from "../store/app-store.ts";

afterEach(() => {
  cleanup();
  useAppStore.setState({ navigationOpen: false, toasts: [] });
});

const { pushToast } = useAppStore.getState();
const action = (name: string) => screen.getByRole("button", { name });
const offer = (name: string, onAction: () => void, actionIntent: "mutate" | "inspect", id?: string) =>
  pushToast({ message: name, actionLabel: name, durationMs: 0, onAction, actionIntent }, id);

function tap(button: HTMLElement, detail: number, clientX = 30) {
  button.getBoundingClientRect = () => new DOMRect(clientX - 20, 20, 40, 20);
  fireEvent.pointerDown(button);
  fireEvent.pointerUp(button);
  fireEvent.click(button, { detail, clientX, clientY: 30 });
}

it("accepts a new press on the same receipt's review action inside the previous hit box", () => {
  const review = vi.fn();
  const id = offer("执行", () => pushToast({ message: "处理中", durationMs: 0 }, id), "mutate");
  render(<ToastStack />);
  tap(action("执行"), 1);
  expect(screen.getByText("处理中")).toBeVisible();
  act(() => { offer("核对", review, "inspect", id); });
  tap(action("核对"), 2, 14);
  expect(review).toHaveBeenCalledOnce();
});

it("does not treat a renamed retry with a new callback as a different operation", () => {
  const retry = vi.fn();
  const id = offer("执行", () => { offer("再试", retry, "mutate", id); }, "mutate");
  render(<ToastStack />);
  tap(action("执行"), 1);
  tap(action("再试"), 2);
  expect(retry).not.toHaveBeenCalled();
  tap(action("再试"), 1);
  expect(retry).toHaveBeenCalledOnce();
});

it("protects a different receipt exposed by reflow, but not a separately targeted one", () => {
  const review = vi.fn();
  offer("甲", vi.fn(), "mutate");
  offer("乙", review, "inspect");
  render(<ToastStack />);
  tap(action("甲"), 1);
  tap(action("乙"), 2);
  expect(review).not.toHaveBeenCalled();
  tap(action("乙"), 3, 95);
  expect(review).toHaveBeenCalledOnce();
});

it("does not transfer a held press to a replacement generation in the same slot", () => {
  const first = vi.fn(), next = vi.fn();
  const id = offer("执行", first, "mutate");
  render(<ToastStack />);
  fireEvent.pointerDown(action("执行"));
  act(() => { offer("核对", next, "inspect", id); });
  fireEvent.pointerUp(action("核对"));
  fireEvent.click(action("核对"), { detail: 1 });
  expect(first).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  tap(action("核对"), 1);
  expect(next).toHaveBeenCalledOnce();
});

it("cancels a press without blocking the focused button's keyboard activation", () => {
  const execute = vi.fn();
  offer("执行", execute, "mutate");
  render(<ToastStack />);
  const button = action("执行");
  act(() => button.focus());
  fireEvent.pointerDown(button);
  fireEvent.pointerCancel(button);
  fireEvent.click(button, { detail: 1 });
  expect(execute).not.toHaveBeenCalled();
  expect(button).toHaveFocus();
  fireEvent.click(button, { detail: 0 });
  expect(execute).toHaveBeenCalledOnce();
});
