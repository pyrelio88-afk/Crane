import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceCaretButton } from "../components/VoiceCaretButton.tsx";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";

type SpeechResult = { results: { isFinal: boolean; 0: { transcript: string } }[] };
const start = vi.fn();
const abort = vi.fn();
const commit = vi.fn();
const media = vi.fn();
const network = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"cards":[],"bots":[]}'));
const send = vi.fn(async () => {});
class LocalSpeech {
  static available = vi.fn(async () => "available");
  static install = vi.fn(async () => true);
  static instances: LocalSpeech[] = [];
  private local = false;
  get processLocally() { return this.local; }
  set processLocally(value: boolean) { this.local = value; }
  lang = "";
  onresult?: (event: SpeechResult) => void;
  onend?: () => void;
  onerror?: (event: { error: string }) => void;
  constructor() { LocalSpeech.instances.push(this); }
  start() { start(this.processLocally, this.lang); }
  stop() {}
  abort = abort;
}
const result = (transcript: string, isFinal = true) => ({ results: [{ isFinal, 0: { transcript } }] });
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const open = async () => { await act(async () => { click("语音输入"); }); };
const startVoice = async () => {
  await open();
  click("开始听写");
  return LocalSpeech.instances.at(-1)!;
};
const renderVoice = () => render(<VoiceCaretButton onCommitTranscript={commit} lang="zh-CN" />);
const localOptions = { langs: ["zh-CN"], processLocally: true, quality: "dictation" };
beforeEach(() => {
  vi.clearAllMocks();
  LocalSpeech.instances = [];
  vi.stubGlobal("SpeechRecognition", LocalSpeech);
  vi.stubGlobal("webkitSpeechRecognition", undefined);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("navigator", { language: "zh-CN", mediaDevices: { getUserMedia: media } });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  expect(media).not.toHaveBeenCalled();
  for (const [url, init] of network.mock.calls) {
    expect(["/api/role-cards", "/api/bots"]).toContain(url);
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
  }
  expect(send).not.toHaveBeenCalled();
});

describe("local-only dictation, synthetic provider", () => {
  it("does not probe, install, start or insert without distinct gestures", async () => {
    LocalSpeech.available.mockResolvedValueOnce("downloadable");
    renderVoice();
    expect(LocalSpeech.available).not.toHaveBeenCalled();
    await open();
    expect(LocalSpeech.available.mock.calls).toEqual([[localOptions]]);
    expect(LocalSpeech.install).not.toHaveBeenCalled();
    expect(LocalSpeech.instances).toHaveLength(0);
    await act(async () => { click("启用本机识别"); });
    expect(LocalSpeech.install.mock.calls).toEqual([[localOptions]]);
    expect(LocalSpeech.available.mock.calls).toEqual([[localOptions], [localOptions]]);
    expect(LocalSpeech.instances).toHaveLength(0);
    click("开始听写");
    expect(start.mock.calls).toEqual([[true, "zh-CN"]]);
    const rec = LocalSpeech.instances[0];
    act(() => {
      rec.onresult!(result("旧片段", false));
      rec.onresult!(result("最终文本"));
      rec.onend!();
    });
    expect(commit).not.toHaveBeenCalled();
    expect(screen.getByText("最终文本")).toBeInTheDocument();
    click("插入草稿");
    expect(commit.mock.calls).toEqual([["最终文本"]]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it.each(["insecure", "expando", "ignored", "changed"])("does not start with %s local capability", async mode => {
    if (mode === "insecure") vi.stubGlobal("isSecureContext", false);
    if (mode === "expando") vi.stubGlobal("SpeechRecognition", class {
      static available = LocalSpeech.available;
      static install = LocalSpeech.install;
      processLocally = false;
      start = start;
    });
    if (mode === "ignored") vi.stubGlobal("SpeechRecognition", class extends LocalSpeech {
      get processLocally() { return false; }
      set processLocally(_value: boolean) {}
    });
    renderVoice();
    await open();
    if (mode === "changed") vi.stubGlobal("SpeechRecognition", class extends LocalSpeech {});
    if (mode === "ignored" || mode === "changed") click("开始听写");
    else expect(LocalSpeech.available).not.toHaveBeenCalled();
    expect(screen.getByText(/不支持本机听写/)).toBeInTheDocument();
    expect(LocalSpeech.install).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
  it.each(["checking", "installing"])("ignores a late %s response after closing", async phase => {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    if (phase === "checking") LocalSpeech.available.mockImplementationOnce(async () => { await waiting; return "available"; });
    else {
      LocalSpeech.available.mockResolvedValueOnce("downloadable");
      LocalSpeech.install.mockImplementationOnce(async () => { await waiting; return true; });
    }
    renderVoice();
    await open();
    if (phase === "installing") click("启用本机识别");
    click("关闭语音提示");
    await act(async () => { release(); await waiting; });
    expect(LocalSpeech.available).toHaveBeenCalledTimes(1);
    expect(LocalSpeech.instances).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(commit).not.toHaveBeenCalled();
  });
  it("rejects saved callbacks from a cancelled run during a new partial preview", async () => {
    renderVoice();
    const old = await startVoice();
    const stale = { result: old.onresult!, end: old.onend!, error: old.onerror! };
    click("关闭语音提示");
    expect(abort).toHaveBeenCalledOnce();
    const current = await startVoice();
    act(() => {
      current.onresult!(result("新片段", false));
      stale.result(result("过期"));
      stale.error({ error: "not-allowed" });
      stale.end();
      current.onend!();
    });
    expect(screen.getByText(/含未确认的片段/)).toBeInTheDocument();
    expect(commit).not.toHaveBeenCalled();
    click("插入草稿");
    expect(commit.mock.calls).toEqual([["新片段"]]);
  });
});

describe("Code dictation insertion", () => {
  const key = "crane_code_draft:coder/s1";
  async function preview() {
    localStorage.setItem(key, JSON.stringify("旧草稿"));
    render(<UnifiedComposer
      thread={{ key: "coder/s1", roleId: "coder", sessionId: "s1", title: "T1", updated: 1, running: false }}
      runtime={null} running={false} reviewComments={[]} onRemoveComment={() => {}}
      onClearComments={() => {}} onSend={send} onCancel={async () => {}}
      onRuntimeUpdated={() => {}} onProjectUpdated={() => {}}
    />);
    const rec = await startVoice();
    act(() => { rec.onresult!(result("新听写")); rec.onend!(); });
    expect(screen.getByRole("textbox", { name: "开发指令" })).toHaveValue("旧草稿");
  }
  it("appends confirmed text only once to an unchanged draft", async () => {
    await preview();
    click("插入草稿");
    expect(localStorage.getItem(key)).toBe(JSON.stringify("旧草稿新听写"));
    expect(screen.getByRole("textbox", { name: "开发指令" })).toHaveValue("旧草稿新听写");
  });
  it.each([JSON.stringify("另一个标签页的新稿"), null])("does not overwrite a newer saved draft (%s)", async newValue => {
    await preview();
    const oldValue = localStorage.getItem(key);
    if (newValue === null) localStorage.removeItem(key);
    else localStorage.setItem(key, newValue);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue, storageArea: localStorage })); });
    click("插入草稿");
    expect(localStorage.getItem(key)).toBe(newValue);
    expect(screen.getByText("新听写")).toBeInTheDocument();
    expect(screen.getByText(/草稿已变更/)).toBeInTheDocument();
  });
});
