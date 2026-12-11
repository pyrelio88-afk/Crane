import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotStage } from "../modes/bot/BotStage.tsx";
import type { BotItem } from "../lib/types/bot.ts";
import type { NativeDownloadState, NativePageState } from "../lib/bot-native-view.ts";
import { useAppStore } from "../store/app-store.ts";

const base = { pendingQuotes: [], onRemoveQuote: vi.fn(), onClearQuotes: vi.fn() };
const webBot: BotItem = { id: "web-a", kind: "platform", name: "网页 A", transport: "webview", url: "https://a.example.com", partition: "persist:crane-bot-web-a" };

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  delete window.CraneDesktop;
  useAppStore.setState({ workbenchOpen: false, openOverlayCount: 0 });
});

describe("R17.7 native page UX", () => {
  it("shows a useful empty state for a web Bot without a valid address and routes to its settings", async () => {
    window.CraneDesktop = { botView: { mount: vi.fn(), hide: vi.fn() } };
    render(<BotStage {...base} bot={{ ...webBot, url: "" }} />);
    fireEvent.click(screen.getByRole("radio", { name: "原生页面" }));
    expect(await screen.findByRole("heading", { name: "还没有可打开的网页" })).toBeInTheDocument();
    expect(window.CraneDesktop.botView!.mount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "填写网页地址" }));
    expect(useAppStore.getState().workbenchOpen).toBe(true);
  });

  it("error state offers retry plus settings, and retry keeps focus inside the page region", async () => {
    const mount = vi.fn().mockResolvedValueOnce({ ok: false, blocked: true, reason: "无法为这个 Bot 应用专用网络设置，已停止加载（不会改用系统代理或本机网络）。" })
      .mockResolvedValueOnce({ ok: true });
    window.CraneDesktop = { botView: { mount, hide: vi.fn(), reload: vi.fn() } };
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(0); return 0; });
    render(<BotStage {...base} bot={webBot} />);
    expect(await screen.findByText(/不会改用系统代理/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "检查网页与网络设置" }));
    expect(useAppStore.getState().workbenchOpen).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mount).toHaveBeenCalledTimes(2));
    expect(document.activeElement).toBe(screen.getByRole("region", { name: /原生网页/ }));
  });

  it("progress rail tracks loading while the native page is attached", async () => {
    let push!: (s: NativePageState) => void;
    const mount = vi.fn().mockResolvedValue({ ok: true, state: { botId: webBot.id, status: "loading", revision: 1 } });
    window.CraneDesktop = { botView: { mount, hide: vi.fn(), watchState: (fn: (s: NativePageState) => void) => { push = fn; return () => {}; } } };
    const { container } = render(<BotStage {...base} bot={webBot} />);
    await waitFor(() => expect(mount).toHaveBeenCalled());
    const rail = container.querySelector(".crane-native-progress")!;
    await waitFor(() => expect(rail.getAttribute("data-active")).toBe("true"));
    act(() => push({ botId: webBot.id, status: "ready", revision: 2 }));
    expect(rail.getAttribute("data-active")).toBe("false");
    expect(screen.queryByTestId("native-page-feedback")).toBeNull();
    act(() => push({ botId: webBot.id, status: "loading", revision: 3 }));
    expect(rail.getAttribute("data-active")).toBe("true");
  });

  it("shows only this Bot's downloads, with progress and a reveal action once complete", async () => {
    let emit!: (d: NativeDownloadState) => void;
    const showDownload = vi.fn().mockResolvedValue({ ok: true });
    window.CraneDesktop = { botView: {
      mount: vi.fn().mockResolvedValue({ ok: true, state: { botId: webBot.id, status: "ready", revision: 1 } }),
      hide: vi.fn(),
      watchDownloads: (fn: (d: NativeDownloadState) => void) => { emit = fn; return () => {}; },
      showDownload,
    } };
    render(<BotStage {...base} bot={webBot} />);
    await waitFor(() => expect(emit).toBeTypeOf("function"));
    act(() => emit({ botId: "other-bot", id: "dl-9", filename: "secret.pdf", state: "progressing" }));
    expect(screen.queryByText(/secret\.pdf/)).toBeNull();
    act(() => emit({ botId: webBot.id, id: "dl-1", filename: "report.pdf", state: "progressing", receivedBytes: 5, totalBytes: 10 }));
    expect(screen.getByText("正在下载 50% · report.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /在文件夹中显示/ })).toBeNull();
    act(() => emit({ botId: webBot.id, id: "dl-1", filename: "report.pdf", state: "completed", receivedBytes: 10, totalBytes: 10 }));
    expect(screen.getByText("已下载 · report.pdf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "在文件夹中显示 report.pdf" }));
    expect(showDownload).toHaveBeenCalledWith(webBot.id, "dl-1");
    fireEvent.click(screen.getByRole("button", { name: "关闭下载提示" }));
    expect(screen.queryByText(/report\.pdf/)).toBeNull();
    act(() => emit({ botId: webBot.id, id: "dl-2", filename: "big.zip", state: "interrupted" }));
    expect(await screen.findByText("下载未完成 · big.zip")).toBeInTheDocument();
  });

  it("shows the bytes received while a download comes in, with or without a known total", async () => {
    let emit!: (d: NativeDownloadState) => void;
    window.CraneDesktop = { botView: {
      mount: vi.fn().mockResolvedValue({ ok: true, state: { botId: webBot.id, status: "ready", revision: 1 } }),
      hide: vi.fn(),
      watchDownloads: (fn: (d: NativeDownloadState) => void) => { emit = fn; return () => {}; },
    } };
    render(<BotStage {...base} bot={webBot} />);
    await waitFor(() => expect(emit).toBeTypeOf("function"));
    act(() => emit({ botId: webBot.id, id: "dl-3", filename: "data.bin", state: "progressing", receivedBytes: 0, totalBytes: 0 }));
    expect(screen.getByText("正在下载 · data.bin")).toBeInTheDocument();
    expect(screen.queryByTestId("native-download-bytes")).toBeNull();
    act(() => emit({ botId: webBot.id, id: "dl-3", filename: "data.bin", state: "progressing", receivedBytes: 1.5 * 1024 * 1024, totalBytes: 4 * 1024 * 1024 }));
    expect(screen.getByText("正在下载 38% · data.bin")).toBeInTheDocument();
    expect(screen.getByTestId("native-download-bytes")).toHaveTextContent("1.50 MB / 4.00 MB");
    // macOS (and servers without Content-Length): bytes only, also in the narrow chip.
    act(() => emit({ botId: webBot.id, id: "dl-4", filename: "stream.bin", state: "progressing", receivedBytes: 900, totalBytes: 0 }));
    expect(screen.getByText("正在下载 · stream.bin")).toBeInTheDocument();
    expect(screen.getByTestId("native-download-bytes")).toHaveTextContent(/^900 B$/);
    act(() => emit({ botId: webBot.id, id: "dl-4", filename: "stream.bin", state: "progressing", receivedBytes: 25 * 1024 * 1024, totalBytes: 0 }));
    expect(screen.getByTestId("native-download-bytes")).toHaveTextContent(/^25\.0 MB$/);
    act(() => emit({ botId: webBot.id, id: "dl-4", filename: "stream.bin", state: "completed", receivedBytes: 26 * 1024 * 1024, totalBytes: 26 * 1024 * 1024 }));
    expect(screen.getByText("已下载 · stream.bin")).toBeInTheDocument();
    expect(screen.queryByTestId("native-download-bytes")).toBeNull();
  });
});
