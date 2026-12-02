import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendVoiceSegment, useVoiceCaret } from "../lib/use-voice-caret.ts";
import { AgentThreadView } from "../modes/agent/AgentThreadView.tsx";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import type { BotItem, RoomItem } from "../lib/types/bot.ts";

class MockSpeechRecognition {
  static instances: MockSpeechRecognition[] = [];
  continuous = false;
  interimResults = false;
  lang = "";
  onstart: (() => void) | null = null;
  onaudiostart: (() => void) | null = null;
  onspeechstart: (() => void) | null = null;
  onresult: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;
  stopped = false;
  aborted = false;

  constructor() {
    MockSpeechRecognition.instances.push(this);
  }

  start() {
    this.started = true;
  }

  stop() {
    this.stopped = true;
  }

  abort() {
    this.aborted = true;
  }

  emitStart() {
    this.onstart?.();
  }

  emitResult(results: Array<{ transcript: string; isFinal: boolean }>, resultIndex = 0) {
    const list: any = results.map((r) => ({ isFinal: r.isFinal, 0: { transcript: r.transcript }, length: 1 }));
    this.onresult?.({ resultIndex, results: list });
  }

  emitError(error: string) {
    this.onerror?.({ error });
  }
}

function VoiceHarness({ onCommit }: { onCommit: (s: string) => void }) {
  const voice = useVoiceCaret({ onCommitTranscript: onCommit });
  return (
    <div>
      <span data-testid="state">{voice.state}</span>
      <span data-testid="active">{String(voice.isActive)}</span>
      <span data-testid="supported">{String(voice.supported)}</span>
      <span data-testid="level">{String(voice.level)}</span>
      <span data-testid="interim">{voice.interimTranscript}</span>
      <span data-testid="spark">{String(voice.sparkActive)}</span>
      <button type="button" onClick={voice.start}>start</button>
      <button type="button" onClick={voice.stop}>stop</button>
      <button type="button" onClick={voice.cancel}>cancel</button>
      <button type="button" onClick={voice.dismiss}>dismiss</button>
    </div>
  );
}

function stubBaseFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = url.includes("/role-cards")
      ? { cards: [] }
      : url.includes("/models")
        ? { models: [] }
        : url.includes("/messages")
          ? { messages: [], running: false }
          : url.includes("/events")
            ? { entries: [], running: false }
            : {};
    return new Response(JSON.stringify(body), { status: 200 });
  }));
}

beforeEach(() => {
  MockSpeechRecognition.instances = [];
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).SpeechRecognition;
  delete (window as any).webkitSpeechRecognition;
});

describe("useVoiceCaret state machine", () => {
  it("handles missing SpeechRecognition without throwing and enters unsupported on start", () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    render(<VoiceHarness onCommit={onCommit} />);
    expect(screen.getByTestId("supported").textContent).toBe("false");
    expect(screen.getByTestId("state").textContent).toBe("idle");

    fireEvent.click(screen.getByText("start"));
    expect(screen.getByTestId("state").textContent).toBe("unsupported");

    act(() => { vi.advanceTimersByTime(3200); });
    expect(screen.getByTestId("state").textContent).toBe("idle");
  });

  it("drives waking -> listening -> interim/final commit + spark -> thinking -> settling -> idle", () => {
    vi.useFakeTimers();
    (window as any).SpeechRecognition = MockSpeechRecognition;
    const onCommit = vi.fn();
    render(<VoiceHarness onCommit={onCommit} />);
    expect(screen.getByTestId("supported").textContent).toBe("true");

    fireEvent.click(screen.getByText("start"));
    expect(screen.getByTestId("state").textContent).toBe("waking");
    const rec = MockSpeechRecognition.instances[0];
    expect(rec.started).toBe(true);
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);

    act(() => rec.emitStart());
    expect(screen.getByTestId("state").textContent).toBe("listening");

    act(() => rec.emitResult([{ transcript: "正在", isFinal: false }]));
    expect(screen.getByTestId("interim").textContent).toBe("正在");
    expect(Number(screen.getByTestId("level").textContent)).toBeGreaterThan(0);

    act(() => rec.emitResult([{ transcript: "正在整理代码", isFinal: true }]));
    expect(onCommit).toHaveBeenCalledWith("正在整理代码");
    expect(screen.getByTestId("interim").textContent).toBe("");
    expect(screen.getByTestId("spark").textContent).toBe("true");

    act(() => { vi.advanceTimersByTime(520); });
    expect(screen.getByTestId("spark").textContent).toBe("false");

    fireEvent.click(screen.getByText("stop"));
    expect(screen.getByTestId("state").textContent).toBe("thinking");
    expect(rec.stopped).toBe(true);

    act(() => { vi.advanceTimersByTime(160); });
    expect(screen.getByTestId("state").textContent).toBe("settling");

    act(() => { vi.advanceTimersByTime(240); });
    expect(screen.getByTestId("state").textContent).toBe("idle");
  });

  it("auto-converges on 2400ms silence after speech and commits remaining interim", () => {
    vi.useFakeTimers();
    (window as any).webkitSpeechRecognition = MockSpeechRecognition;
    const onCommit = vi.fn();
    render(<VoiceHarness onCommit={onCommit} />);

    fireEvent.click(screen.getByText("start"));
    const rec = MockSpeechRecognition.instances[0];
    act(() => rec.emitStart());
    act(() => rec.emitResult([{ transcript: "自动收口片段", isFinal: false }]));

    act(() => { vi.advanceTimersByTime(2400); });
    expect(screen.getByTestId("state").textContent).toBe("thinking");

    act(() => { vi.advanceTimersByTime(160); });
    expect(onCommit).toHaveBeenCalledWith("自动收口片段");
    expect(screen.getByTestId("state").textContent).toBe("settling");

    act(() => { vi.advanceTimersByTime(240); });
    expect(screen.getByTestId("state").textContent).toBe("idle");
  });

  it("transitions to nothing-heard after 3600ms with no speech and resets after 3200ms", () => {
    vi.useFakeTimers();
    (window as any).SpeechRecognition = MockSpeechRecognition;
    render(<VoiceHarness onCommit={vi.fn()} />);

    fireEvent.click(screen.getByText("start"));
    act(() => { vi.advanceTimersByTime(3600); });
    expect(screen.getByTestId("state").textContent).toBe("nothing-heard");

    act(() => { vi.advanceTimersByTime(3200); });
    expect(screen.getByTestId("state").textContent).toBe("idle");
  });

  it("maps SpeechRecognition errors accurately and supports dismiss", () => {
    vi.useFakeTimers();
    (window as any).SpeechRecognition = MockSpeechRecognition;
    render(<VoiceHarness onCommit={vi.fn()} />);

    const triggerAndCheck = (code: string, expected: string) => {
      fireEvent.click(screen.getByText("start"));
      const rec = MockSpeechRecognition.instances.at(-1)!;
      act(() => rec.emitError(code));
      expect(screen.getByTestId("state").textContent).toBe(expected);
      fireEvent.click(screen.getByText("dismiss"));
      expect(screen.getByTestId("state").textContent).toBe("idle");
    };

    triggerAndCheck("not-allowed", "mic-blocked");
    triggerAndCheck("service-not-allowed", "mic-blocked");
    triggerAndCheck("audio-capture", "mic-lost");
    triggerAndCheck("aborted", "mic-lost");
    triggerAndCheck("network", "mic-lost");
    triggerAndCheck("no-speech", "nothing-heard");
  });

  it("discards interim on cancel and cleans up recognition, MediaStream, AudioContext and RAF on unmount", async () => {
    (window as any).SpeechRecognition = MockSpeechRecognition;
    const trackStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const getByteTimeDomainData = vi.fn((arr: Uint8Array) => {
      arr.fill(190);
    });
    const rafCancel = vi.fn();
    let rafCalled = false;
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      if (!rafCalled) {
        rafCalled = true;
        queueMicrotask(() => cb(16));
      }
      return 42;
    }));
    vi.stubGlobal("cancelAnimationFrame", rafCancel);
    vi.stubGlobal("AudioContext", class {
      state = "running";
      createMediaStreamSource = () => ({ connect: vi.fn() });
      createAnalyser = () => ({ fftSize: 256, frequencyBinCount: 16, getByteTimeDomainData });
      close = ctxClose;
      resume = vi.fn().mockResolvedValue(undefined);
    });
    const prevMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: trackStop }] }) },
    });

    const onCommit = vi.fn();
    const { unmount } = render(<VoiceHarness onCommit={onCommit} />);

    try {
      fireEvent.click(screen.getByText("start"));
      await waitFor(() => expect(getByteTimeDomainData).toHaveBeenCalled());
      const rec = MockSpeechRecognition.instances[0];
      act(() => rec.emitResult([{ transcript: "取消前文本", isFinal: false }]));
      expect(screen.getByTestId("interim").textContent).toBe("取消前文本");

      fireEvent.click(screen.getByText("cancel"));
      expect(screen.getByTestId("state").textContent).toBe("idle");
      expect(screen.getByTestId("interim").textContent).toBe("");
      expect(onCommit).not.toHaveBeenCalled();

      rafCalled = false;
      fireEvent.click(screen.getByText("start"));
      await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
      unmount();

      expect(MockSpeechRecognition.instances.at(-1)?.aborted).toBe(true);
      expect(trackStop).toHaveBeenCalledTimes(2);
      expect(ctxClose).toHaveBeenCalled();
      expect(rafCancel).toHaveBeenCalledWith(42);
    } finally {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: prevMediaDevices });
    }
  });

  it("joins CJK and ASCII segments cleanly via appendVoiceSegment", () => {
    expect(appendVoiceSegment("", "你好")).toBe("你好");
    expect(appendVoiceSegment("请帮我", "检查代码")).toBe("请帮我检查代码");
    expect(appendVoiceSegment("hello", "world")).toBe("hello world");
    expect(appendVoiceSegment("line ", "next")).toBe("line next");
  });
});

describe("Code mode UX & VoiceCaret integration", () => {
  it("renders VoiceCaretButton in UnifiedComposer, appends transcript, cancels with Esc, and shows hints", () => {
    stubBaseFetch();
    (window as any).SpeechRecognition = MockSpeechRecognition;
    const { container } = render(
      <UnifiedComposer
        thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
        runtime={null}
        running={false}
        reviewComments={[]}
        onRemoveComment={() => {}}
        onClearComments={() => {}}
        onSend={async () => {}}
        onCancel={async () => {}}
        onRuntimeUpdated={() => {}}
        onProjectUpdated={() => {}}
      />,
    );

    expect(container.querySelector(".crane-composer-hints")).toBeNull();
    const textarea = screen.getByRole("textbox", { name: "开发指令" }) as HTMLTextAreaElement;
    const micBtn = screen.getByRole("button", { name: "语音输入" });
    expect(micBtn).toHaveClass("crane-voice-btn");
    expect(micBtn).toHaveAttribute("data-voice-state", "idle");
    expect(micBtn).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(micBtn);
    const rec = MockSpeechRecognition.instances[0];
    act(() => rec.emitStart());

    const caret = container.querySelector(".crane-voice-caret");
    expect(caret).not.toBeNull();
    expect(caret?.querySelectorAll(".crane-voice-bar")).toHaveLength(5);
    expect(caret?.querySelector(".crane-voice-spark")).not.toBeNull();
    expect(caret?.querySelector(".crane-voice-interim")).not.toBeNull();
    expect(caret?.querySelector(".crane-voice-cancel")).not.toBeNull();

    act(() => rec.emitResult([{ transcript: "新增语音功能", isFinal: true }]));
    expect(textarea.value).toBe("新增语音功能");
    expect(document.activeElement).toBe(textarea);

    act(() => rec.emitResult([{ transcript: "未提交片段", isFinal: false }]));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".crane-voice-caret")).toBeNull();
    expect(textarea.value).toBe("新增语音功能");
  });

  it("shows Mobbin starter chips in AgentThreadView empty state, fills composer without sending, and copies completed assistant replies", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onSend = vi.fn().mockResolvedValue(undefined);

    function Harness() {
      const [starter, setStarter] = React.useState<{ nonce: number; text: string } | null>(null);
      const nonce = React.useRef(0);
      return (
        <>
          <AgentThreadView
            thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
            events={[]}
            running={false}
            onPickStarter={(prompt) => setStarter({ nonce: ++nonce.current, text: prompt })}
          />
          <UnifiedComposer
            thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
            runtime={null}
            running={false}
            reviewComments={[]}
            pendingStarter={starter}
            onRemoveComment={() => {}}
            onClearComments={() => {}}
            onSend={onSend}
            onCancel={async () => {}}
            onRuntimeUpdated={() => {}}
            onProjectUpdated={() => {}}
          />
        </>
      );
    }

    stubBaseFetch();
    const { container, rerender } = render(<Harness />);
    expect(container.querySelector(".crane-empty-hero")).not.toBeNull();
    expect(container.querySelector(".crane-empty-title")).not.toBeNull();
    expect(container.querySelector(".crane-empty-sub")).toBeNull();
    const chips = container.querySelectorAll(".crane-starter-chips .crane-starter-chip");
    expect(chips.length).toBeGreaterThan(0);
    expect(chips.length).toBeLessThanOrEqual(4);

    fireEvent.click(chips[0]);
    const textarea = screen.getByRole("textbox", { name: "开发指令" }) as HTMLTextAreaElement;
    expect(textarea.value).toBe(chips[0].textContent);
    expect(document.activeElement).toBe(textarea);
    expect(onSend).not.toHaveBeenCalled();

    // Completed vs live assistant messages copy toolbar
    cleanup();
    const { container: c2 } = render(
      <AgentThreadView
        thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: true }}
        events={[
          { id: 1, type: "assistant", text: "已完成的分析结果" },
          { id: 2, type: "assistant", text: "正在流式输出", liveTurnId: "live-1" },
        ]}
        running={true}
      />,
    );
    const copyButtons = c2.querySelectorAll(".crane-msg-toolbar .crane-msg-copy-btn");
    expect(copyButtons).toHaveLength(1);
    fireEvent.click(copyButtons[0]);
    await act(async () => { await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith("已完成的分析结果");
    expect(copyButtons[0].getAttribute("title")).toBe("已复制");

    act(() => { vi.advanceTimersByTime(1600); });
    expect(copyButtons[0].getAttribute("title")).toBe("复制回复");
    void rerender;
  });
});

describe("BotStage & RoomStage UX & VoiceCaret integration", () => {
  const baseBot: BotItem = { id: "b1", kind: "persona", name: "小鹤", transport: "native", partition: "p1" };
  const agentBot: BotItem = {
    ...baseBot,
    id: "b2",
    name: "OpenBot",
    runtimeBinding: { mode: "agent", credentialSource: "subscription-cli", subscriptionAgent: "codex" },
  };
  const room: RoomItem = { id: "r1", title: "研发讨论室", members: ["b1"], mode: "manual", created: 1 };

  it("renders stationary Bot hero button, context-aware starter chips, voice caret, and reply copy in BotStage", async () => {
    stubBaseFetch();
    (window as any).SpeechRecognition = MockSpeechRecognition;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const { container, rerender } = render(
      <BotStage bot={agentBot} pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} />,
    );

    const heroBtn = await screen.findByRole("button", { name: "与 OpenBot 形象互动" });
    expect(heroBtn).toHaveClass("crane-bot-hero-btn");
    expect(heroBtn.className).not.toContain("hover:-translate-y-0.5");
    expect(heroBtn.querySelector(".crane-bot-hero-inner")).not.toBeNull();

    const agentChips = Array.from(container.querySelectorAll(".crane-starter-chips .crane-starter-chip")).map((el) => el.textContent);
    expect(agentChips).toHaveLength(3);
    expect(agentChips.some((t) => t?.includes("工作区环境"))).toBe(true);

    rerender(<BotStage bot={baseBot} pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} />);
    await screen.findByRole("button", { name: "与 小鹤 形象互动" });
    const chatChips = Array.from(container.querySelectorAll(".crane-starter-chips .crane-starter-chip")).map((el) => el.textContent);
    expect(chatChips).toHaveLength(3);
    expect(chatChips).not.toEqual(agentChips);

    const botInput = screen.getByRole("textbox", { name: "Bot 消息" }) as HTMLTextAreaElement;
    expect(screen.getByRole("button", { name: "发送 Bot 消息" })).toBeInTheDocument();
    fireEvent.click(container.querySelector(".crane-starter-chip")!);
    expect(botInput.value).toBe(chatChips[0]);
    expect(document.activeElement).toBe(botInput);

    // Voice input appends to BotStage composer
    fireEvent.change(botInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    const rec = MockSpeechRecognition.instances[0];
    act(() => {
      rec.emitStart();
      rec.emitResult([{ transcript: "查看最新日志", isFinal: true }]);
    });
    expect(botInput.value).toBe("查看最新日志");
    expect(document.activeElement).toBe(botInput);

    // Completed assistant message copy button
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/messages")) {
        return new Response(JSON.stringify({
          messages: [
            { id: "m1", type: "user", text: "你好" },
            { id: "m2", type: "assistant", text: "这是完整的 Bot 回复" },
          ],
          running: false,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    }));

    render(<BotStage bot={baseBot} pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} />);
    const copyBtn = await screen.findByRole("button", { name: "复制回复" });
    expect(copyBtn).toHaveClass("crane-msg-copy-btn");
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("这是完整的 Bot 回复"));
  });

  it("renders compact VoiceCaretButton in RoomStage, preserves labels, and shows accessible status on unsupported", () => {
    stubBaseFetch();
    const { container } = render(
      <RoomStage
        room={room}
        bots={[baseBot]}
        pendingQuotes={[]}
        onRemoveQuote={vi.fn()}
        onClearQuotes={vi.fn()}
        onRefreshRoom={vi.fn()}
      />,
    );

    const roomInput = screen.getByRole("textbox", { name: "群聊消息" }) as HTMLTextAreaElement;
    expect(screen.getByRole("button", { name: "发送房间消息" })).toBeInTheDocument();

    const voiceBtn = screen.getByRole("button", { name: "语音输入" });
    expect(voiceBtn).toHaveAttribute("data-compact", "true");

    // Clicking without SpeechRecognition shows accessible status bar with data-tone="info"
    fireEvent.click(voiceBtn);
    const status = container.querySelector(".crane-voice-status");
    expect(status).not.toBeNull();
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveAttribute("data-tone", "info");

    // Now test transcript appending when SpeechRecognition is available
    fireEvent.click(screen.getByRole("button", { name: "关闭语音提示" }));
    expect(container.querySelector(".crane-voice-status")).toBeNull();

    (window as any).SpeechRecognition = MockSpeechRecognition;
    fireEvent.click(voiceBtn);
    const rec = MockSpeechRecognition.instances[0];
    act(() => {
      rec.emitStart();
      rec.emitResult([{ transcript: "同步群聊结论", isFinal: true }]);
    });
    expect(roomInput.value).toBe("同步群聊结论");
    expect(document.activeElement).toBe(roomInput);
  });
});
