import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import { Dialog } from "../components/ui/Dialog.tsx";
import { useSidebarSources } from "../features/sidebar/sources.ts";
import { useAppStore } from "../store/app-store.ts";

const request = vi.fn<typeof fetch>();
const preview = (rev = "a") => Response.json({
  projectId: "b", projectName: "同名", revision: rev.repeat(64), count: 0, rooms: [], sessions: [], botSessions: [],
});
const writes = () => request.mock.calls.filter(([, init]) => init?.method === "DELETE")
  .map(([path, init]) => [path, new Headers(init?.headers).get("If-Match")]);
const expected = (rev: string) => ["/api/projects/b", '"' + rev.repeat(64) + '"'];
const button = (name: string) => screen.getByRole("button", { name });
const decision = () => button("删除");
const launcher = { clientX: 81, clientY: 23 }, destination = { clientX: 73, clientY: 31 };
// Otherwise jsdom's 0x0 dialog treats every nonzero client position as a backdrop dismissal.
function placeDialog() {
  screen.getByRole("dialog", { name: "删除项目" }).getBoundingClientRect = () => new DOMRect(0, 0, 140, 100);
}
const open = async (point = launcher) => {
  render(<UnifiedShell><div /></UnifiedShell>);
  fireEvent.click(button("删除项目 同名 · b"), { detail: 1, ...point });
  placeDialog();
  await waitFor(() => expect(decision()).toBeEnabled());
  decision().getBoundingClientRect = () => new DOMRect(41, 15, 64, 32);
};
// jsdom has no native PointerEvent. Include both the pointer identity and actual client coordinates.
function pointer(target: HTMLElement, type: string, point = destination, pointerId = 7) {
  const event = new MouseEvent("pointer" + type, { bubbles: true, ...point });
  fireEvent(target, Object.assign(event, { pointerId, isPrimary: true }));
}
function tap(target: HTMLElement, detail: number, point = destination) {
  pointer(target, "down", point);
  pointer(target, "up", point);
  fireEvent.click(target, { ...point, detail });
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ mode: "code", navigationOpen: false, sideOpen: true, toasts: [] });
  useSidebarSources.setState({ code: { projects: ["a", "b"].map(id => ({ id, name: "同名" })), threads: [], roles: [], activeKey: null, actions: {} } });
  vi.stubGlobal("fetch", request.mockReset().mockImplementation(() => new Promise(() => {})));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useSidebarSources.setState({ code: null, bot: null });
  useAppStore.setState({ toasts: [], openOverlayCount: 0 });
});

it("accepts the first targeted press at the new decision even inside the old 24px opener", async () => {
  request.mockResolvedValueOnce(preview());
  await open();
  tap(decision(), 2);
  expect(writes()).toEqual([expected("a")]);
  expect(screen.getByRole("status")).toHaveFocus();
  expect(decision()).toBeDisabled();
  tap(decision(), 3);
  expect(writes()).toHaveLength(1);
});

it.each([launcher, { clientX: 79, clientY: 25 }, { clientX: 77, clientY: 27 }])(
  "a repeated opener, slight drift or tie asks for separate confirmation %#", async point => {
    request.mockResolvedValueOnce(preview());
    await open();
    tap(decision(), 2, point);
    expect(writes()).toEqual([]);
    expect(screen.getByRole("status")).toHaveTextContent("请单独点击确认");
    expect(screen.getByRole("status")).toHaveFocus();
    tap(decision(), 1);
    expect(writes()).toEqual([expected("a")]);
  },
);

it("does not guess when the opener and confirmation coincide exactly", async () => {
  request.mockResolvedValueOnce(preview());
  await open(destination);
  tap(decision(), 2);
  expect(writes()).toEqual([]);
  expect(screen.getByRole("status")).toHaveFocus();
  fireEvent.click(decision(), { detail: 0 });
  expect(writes()).toEqual([expected("a")]);
});

it("ignores orphan, cancelled and mismatched pointer events, without disabling keyboard activation", async () => {
  request.mockResolvedValueOnce(preview());
  await open();
  fireEvent.click(decision(), { detail: 1 });
  pointer(decision(), "down");
  pointer(decision(), "cancel");
  pointer(decision(), "up");
  fireEvent.click(decision(), { detail: 1 });
  pointer(decision(), "down");
  pointer(decision(), "up", destination, 9);
  fireEvent.click(decision(), { detail: 1 });
  pointer(decision(), "down");
  pointer(decision(), "up");
  fireEvent(decision(), Object.assign(new MouseEvent("click", { bubbles: true, detail: 1 }), { pointerId: 9 }));
  expect(writes()).toEqual([]);
  fireEvent.click(decision(), { detail: 0 });
  expect(writes()).toEqual([expected("a")]);
});

it("does not carry a disabled press through an overview load", async () => {
  let release!: (value: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  render(<UnifiedShell><div /></UnifiedShell>);
  fireEvent.click(button("删除项目 同名 · b"));
  placeDialog();
  expect(decision()).toBeDisabled();
  pointer(decision(), "down");
  await act(async () => release(preview()));
  expect(decision()).toBeEnabled();
  pointer(decision(), "up");
  fireEvent.click(decision(), { detail: 1 });
  expect(writes()).toEqual([]);
  tap(decision(), 1);
  expect(writes()).toEqual([expected("a")]);
});

it("does not reuse launch intent for a reload or transfer a held press to it", async () => {
  request.mockResolvedValueOnce(preview()).mockResolvedValueOnce(
    Response.json({ code: "project_contents_changed" }, { status: 409 }),
  ).mockResolvedValueOnce(preview("c"));
  await open();
  pointer(decision(), "down");
  fireEvent.click(decision(), { detail: 0 });
  await screen.findByText(/请重新确认/);
  const current = button("确认删除");
  current.getBoundingClientRect = () => new DOMRect(41, 15, 64, 32);
  pointer(current, "up");
  fireEvent.click(current, { detail: 1 });
  tap(current, 2);
  expect(writes()).toEqual([expected("a")]);
  tap(current, 1);
  expect(writes()).toEqual([expected("a"), expected("c")]);
});

it("does not authorize a covered target", async () => {
  request.mockResolvedValueOnce(preview());
  await open();
  const target = decision();
  const overlay = render(<Dialog open title="另一个操作" onClose={() => {}}><button data-autofocus>查看</button></Dialog>);
  expect(button("查看")).toHaveFocus();
  fireEvent.click(target, { detail: 0 });
  tap(target, 1);
  expect(writes()).toEqual([]);
  overlay.unmount();
  tap(target, 1);
  expect(writes()).toEqual([expected("a")]);
});

it("cancels a held press when another modal takes focus, even if it has since closed", async () => {
  request.mockResolvedValueOnce(preview());
  await open();
  const target = decision();
  pointer(target, "down");
  const overlay = render(<Dialog open title="另一个操作" onClose={() => {}}><button data-autofocus>查看</button></Dialog>);
  expect(button("查看")).toHaveFocus();
  overlay.unmount();
  pointer(target, "up");
  fireEvent.click(target, { detail: 1 });
  expect(writes()).toEqual([]);
  tap(target, 1);
  expect(writes()).toEqual([expected("a")]);
});

it("does not let a repeated Retry press acknowledge a newly loaded decision", async () => {
  request.mockResolvedValueOnce(Response.json({ error: "请稍后重试" }, { status: 503 })).mockResolvedValueOnce(preview("d"));
  render(<UnifiedShell><div /></UnifiedShell>);
  fireEvent.click(button("删除项目 同名 · b"), { detail: 1, ...launcher });
  placeDialog();
  await screen.findByRole("alert");
  tap(button("重新统计"), 1);
  await waitFor(() => expect(decision()).toBeEnabled());
  decision().getBoundingClientRect = () => new DOMRect(41, 15, 64, 32);
  tap(decision(), 2);
  expect(writes()).toEqual([]);
  expect(screen.getByRole("status")).toHaveFocus();
  tap(decision(), 1);
  expect(writes()).toEqual([expected("d")]);
});

it("a disabled repeat can reset the click count: require an explicit review of the replacement", async () => {
  let rejectOld!: (value: Response) => void;
  request.mockResolvedValueOnce(preview()).mockReturnValueOnce(new Promise(resolve => { rejectOld = resolve; }))
    .mockResolvedValueOnce(preview("e"));
  await open();
  tap(decision(), 2);
  tap(decision(), 3);
  await act(async () => rejectOld(Response.json({ code: "project_contents_changed" }, { status: 409 })));
  await screen.findByText(/请重新确认/);
  const fresh = button("确认删除");
  fresh.getBoundingClientRect = () => new DOMRect(30, 24, 68, 32);
  expect(fresh).toBeEnabled();
  tap(fresh, 1);
  expect(writes()).toEqual([expected("a")]);
  expect(screen.getByRole("alert")).toHaveFocus();
  expect(screen.getByRole("alert")).toHaveTextContent("请先核对变更");
  expect(fresh).toBeDisabled();
  tap(fresh, 1);
  expect(writes()).toEqual([expected("a")]);
  fireEvent.click(button("已核对变更"));
  expect(screen.getByRole("alert")).toHaveFocus();
  expect(fresh).toBeEnabled();
  expect(writes()).toEqual([expected("a")]);
  tap(fresh, 1);
  expect(writes()).toEqual([expected("a"), expected("e")]);
});

it("an exact repeated launch point needs a separate click even when the count resets", async () => {
  request.mockResolvedValueOnce(preview());
  await open(destination);
  tap(decision(), 1);
  expect(writes()).toEqual([]);
  expect(screen.getByRole("status")).toHaveTextContent("请单独点击确认");
  tap(decision(), 1);
  expect(writes()).toEqual([expected("a")]);
});

const retryPoint = { clientX: 59, clientY: 31 };

async function retryOverview(taps: number, waitingPoint = retryPoint) {
  let release!: (value: Response) => void;
  request.mockResolvedValueOnce(Response.json({ error: "请稍后重试" }, { status: 503 }))
    .mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  render(<UnifiedShell><div /></UnifiedShell>);
  fireEvent.click(button("删除项目 同名 · b"), { detail: 1, ...launcher });
  placeDialog();
  await screen.findByRole("alert");
  const retry = button("重新统计");
  retry.getBoundingClientRect = () => new DOMRect(13, 15, 92, 32);
  tap(retry, 1, retryPoint);
  expect(decision()).toBeDisabled();
  for (let i = 0; i < taps; i++) tap(decision(), i + 2, waitingPoint);
  await act(async () => release(preview("d")));
  decision().getBoundingClientRect = () => new DOMRect(41, 15, 64, 32);
  expect(decision()).toBeEnabled();
  expect(writes()).toEqual([]);
}

it.each([[0, 2], [0, 1], [1, 3], [2, 1]])(
  "a repeated Retry contact after %i disabled taps (detail %i) needs an explicit review, not another tap",
  async (taps, detail) => {
    await retryOverview(taps);
    tap(decision(), detail, retryPoint);
    expect(writes()).toEqual([]);
    expect(screen.getByRole("status")).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("重复点击未生效。请先核对项目。");
    expect(decision()).toBeDisabled();
    tap(decision(), 1, retryPoint);
    const check = button("已核对项目");
    expect(check).toHaveAccessibleDescription(/同名.*重复点击未生效/);
    fireEvent.click(check, { detail: 0 });
    expect(screen.getByRole("status")).toHaveFocus();
    expect(writes()).toEqual([]);
    expect(decision()).toBeEnabled();
    tap(decision(), 1);
    tap(decision(), 2);
    expect(writes()).toEqual([expected("d")]);
  },
);

it.each([[0, 2], [1, 3], [2, 1]])(
  "allows one distinct press at the new center after %i disabled taps even with detail %i", async (taps, detail) => {
    await retryOverview(taps);
    tap(decision(), detail);
    expect(writes()).toEqual([expected("d")]);
  },
);

it("does not transfer the latest waiting contact even when different from Retry", async () => {
  await retryOverview(2, destination);
  tap(decision(), 1);
  expect(decision()).toBeDisabled();
  expect(writes()).toEqual([]);
  fireEvent.click(button("已核对项目"));
  fireEvent.click(decision(), { detail: 0 });
  expect(writes()).toEqual([expected("d")]);
});

it("keeps Retry apart from a finished tap on the initially disabled overview", async () => {
  let release!: (value: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  render(<UnifiedShell><div /></UnifiedShell>);
  fireEvent.click(button("删除项目 同名 · b"));
  placeDialog();
  tap(decision(), 1);
  await act(async () => release(preview()));
  decision().getBoundingClientRect = () => new DOMRect(41, 15, 64, 32);
  tap(decision(), 1);
  expect(writes()).toEqual([]);
  expect(button("已核对项目")).toBeEnabled();
  expect(decision()).toBeDisabled();
});
