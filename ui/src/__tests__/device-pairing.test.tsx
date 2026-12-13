import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsModal } from "../components/FlowDownKit.tsx";
import { useAppStore } from "../store/app-store.ts";

const name = "生成新设备配对码";
const sample = () => ({ code: "ABCDE-23456", check: "DBBE-1200", expires: Date.now() + 120_000 });
const pair = "/api/devices/pair";
const button = (label: string) => screen.getByRole("button", { name: label });
const tab = (label: string) => screen.getByRole("tab", { name: label });
const result = () => screen.findByText(/ABCDE-23456/);
const noCode = () => expect(screen.queryByText(/ABCDE-23456|DBBE-1200/)).toBeNull();
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

async function start(reply: () => Response | Promise<Response> = () => Response.json(sample()), connection: unknown = { lan: true }) {
  const posts = vi.fn((_init?: RequestInit) => reply());
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === pair) return posts(init);
    if (path === "/api/devices") return Response.json([]);
    if (path === "/api/connection") return Response.json(connection);
    throw new Error("unexpected request");
  });
  render(<SettingsModal />);
  const trigger = await screen.findByRole("button", { name });
  expect(posts).not.toHaveBeenCalled();
  return { posts, trigger };
}
beforeEach(() => { useAppStore.setState({ settingsEntry: "devices", settingsOpen: true }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAppStore.setState({ settingsOpen: false });
});

it.each([
  [{ lan: true, addresses: ["example.invalid"] }, "电脑已开启局域网监听", "局域网可访问性：尚未在手机验证"],
  [{ lan: false, addresses: [] }, "仅本机环回", "地址未知"],
  [{}, "访问范围未知", "地址未知"],
  [{ lan: "yes", addresses: "bad" }, "访问范围未知", "地址未知"],
  [null, "访问范围未知", "地址未知"],
] as const)("distinguishes listener scope, not successful phone access: %j", async (connection, scope, detail) => {
  await start(undefined, connection);
  expect(screen.getByText(scope)).toBeVisible();
  expect(screen.getByText(detail)).toBeVisible();
  expect(screen.queryByText("局域网可访问")).toBeNull();
});

it("uses one explicit create even on repeated activation, and exposes a check with an absolute latest expiry", async () => {
  const pending = deferred<Response>();
  const { posts, trigger } = await start(() => pending.promise);
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  expect(posts).toHaveBeenCalledOnce();
  expect(posts.mock.calls[0][0]).toMatchObject({ method: "POST", body: "{}", cache: "no-store", redirect: "error" });
  expect(trigger).toHaveAttribute("aria-busy", "true");
  expect(trigger).toHaveFocus();
  const receipt = sample();
  pending.resolve(Response.json(receipt));
  expect(await result()).toBeVisible();
  expect(screen.getByText(/核对码.*DBBE-1200/)).toBeVisible();
  expect(screen.getByText(/最晚到期/)).toHaveTextContent(new Date(receipt.expires).toLocaleTimeString());
  expect(button("隐藏配对码")).toHaveFocus();
  fireEvent.click(button("隐藏配对码"));
  noCode();
  expect(screen.getByText(/隐藏不会撤销配对码/)).toBeVisible();
  expect(button(name)).toHaveFocus();
  expect(posts).toHaveBeenCalledOnce();
});

it("continues to allow explicit local use; only the one-time code is copied", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { trigger } = await start(undefined, { lan: false });
  fireEvent.click(trigger);
  await result();
  fireEvent.click(button("复制配对码"));
  await screen.findByText("已复制");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(sample().code);
});

it.each(["close", "tab"])("discards late responses after %s, even when the same tab reopens", async (kind) => {
  const pending = deferred<Response>();
  const { trigger } = await start(() => pending.promise);
  fireEvent.click(trigger);
  if (kind === "close") {
    act(() => useAppStore.setState({ settingsOpen: false }));
    act(() => useAppStore.setState({ settingsOpen: true }));
  } else {
    fireEvent.click(tab("快捷键"));
    fireEvent.click(tab("设备与局域网接入"));
  }
  await screen.findByRole("button", { name });
  await act(async () => pending.resolve(Response.json(sample())));
  noCode();
  expect(button(name)).toBeEnabled();
});

it("forgets a shown code on tab switch, ignores late clipboard errors", async () => {
  const pending = deferred<void>();
  vi.stubGlobal("navigator", { clipboard: { writeText: () => pending.promise.then(() => { throw new Error("old"); }) } });
  const { trigger } = await start();
  fireEvent.click(trigger);
  await result();
  fireEvent.click(button("复制配对码"));
  fireEvent.click(tab("快捷键"));
  await act(async () => pending.resolve());
  fireEvent.click(tab("设备与局域网接入"));
  await screen.findByRole("button", { name });
  noCode();
  expect(screen.queryByText(/无法访问剪贴板/)).toBeNull();
});

it.each(["check", "wrong-shape", "time", "non-200", "rejected"])("does not reveal invalid metadata or echo provider errors (%s)", async kind => {
  const { trigger, posts } = await start(() => {
    if (kind === "rejected") return Response.json({ error: "ABCDE-23456" }, { status: 401, headers: { "www-authenticate": 'Bearer realm="Crane Core"' } });
    const record = sample();
    if (kind === "check") record.check = "";
    if (kind === "wrong-shape") record.code = "unexpected";
    if (kind === "time") record.expires = 0;
    return Response.json(record, { status: kind === "non-200" ? 202 : 200 });
  });
  trigger.focus();
  fireEvent.click(trigger);
  expect(await screen.findByRole("alert")).toHaveTextContent(/到期|生成配对码失败/);
  expect(posts).toHaveBeenCalledOnce();
  noCode();
  expect(trigger).toHaveFocus();
  expect(trigger).toBeEnabled();
});

it.each(["timer", "focus", "pageshow", "visibilitychange", "copy"])("expires after delay or wake (%s), including a click before pending timers run", async kind => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { trigger } = await start();
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(trigger); });
  const copy = button("复制配对码");
  copy.focus();
  act(() => {
    if (kind === "timer") vi.advanceTimersByTime(120_000);
    else {
      vi.setSystemTime(Date.now() + 125_000);
      if (kind === "copy") fireEvent.click(copy);
      else (kind === "visibilitychange" ? document : window).dispatchEvent(new Event(kind));
    }
  });
  noCode();
  expect(writeText).not.toHaveBeenCalled();
  expect(button(name)).toHaveFocus();
  expect(screen.getByText(/配对码已到期/)).toBeVisible();
});
