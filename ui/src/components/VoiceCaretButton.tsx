import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, Mic, MicOff, Square, X } from "./Icons.tsx";
import { useVoiceCaret, type VoiceCaretState } from "../lib/use-voice-caret.ts";

const VOICE_STATUS_COPY: Partial<Record<VoiceCaretState, { tone: "info" | "warn" | "error"; text: string }>> = {
  "mic-blocked": {
    tone: "error",
    text: "麦克风权限受限 · 请在浏览器或系统设置允许访问麦克风后重试",
  },
  "mic-lost": {
    tone: "error",
    text: "麦克风连接中断 · 请检查音频输入设备后再试",
  },
  "nothing-heard": {
    tone: "warn",
    text: "未检测到清晰语音 · 请靠近麦克风再试一次",
  },
  unsupported: {
    tone: "info",
    text: "当前环境不支持浏览器语音识别 · 请继续使用键盘输入",
  },
};

function activeHint(state: VoiceCaretState): string {
  switch (state) {
    case "waking":
      return "正在唤醒麦克风…";
    case "thinking":
      return "正在整理语义…";
    case "settling":
      return "已填入草稿";
    default:
      return "正在聆听…";
  }
}

export function VoiceCaretButton({
  onCommitTranscript,
  compact = false,
  disabled = false,
  lang,
  className = "",
}: {
  onCommitTranscript: (segment: string) => void;
  compact?: boolean;
  disabled?: boolean;
  lang?: string;
  className?: string;
}) {
  const {
    state,
    isActive,
    level,
    interimTranscript,
    sparkActive,
    start,
    stop,
    cancel,
    dismiss,
  } = useVoiceCaret({ onCommitTranscript, lang });

  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, cancel]);

  const statusInfo = VOICE_STATUS_COPY[state] ?? null;
  const isSettlingPhase = state === "thinking" || state === "settling";

  function handleMicClick() {
    if (disabled) return;
    if (state === "waking" || state === "listening") {
      stop();
    } else if (!isSettlingPhase) {
      start();
    }
  }

  return (
    <div
      className={`relative inline-flex items-center gap-1.5 ${className}`.trim()}
      data-voice-compact={compact ? "true" : "false"}
    >
      {isActive && (
        <div
          className="crane-voice-caret"
          data-voice-state={state}
          style={{ "--voice-level": String(level) } as React.CSSProperties}
        >
          <span className="crane-voice-bars" aria-hidden="true">
            <span className="crane-voice-bar" />
            <span className="crane-voice-bar" />
            <span className="crane-voice-bar" />
            <span className="crane-voice-bar" />
            <span className="crane-voice-bar" />
          </span>
          <span className="crane-voice-spark" data-active={sparkActive ? "true" : "false"} aria-hidden="true" />
          <span className="crane-voice-interim">
            {interimTranscript || activeHint(state)}
          </span>
          <button
            type="button"
            className="crane-voice-cancel"
            aria-label="取消语音输入"
            title="取消语音输入 (Esc)"
            onClick={cancel}
          >
            <X />
          </button>
        </div>
      )}

      <button
        type="button"
        className={`crane-voice-btn ${compact ? "crane-voice-btn-compact" : ""}`.trim()}
        data-voice-state={state}
        data-compact={compact ? "true" : "false"}
        aria-pressed={isActive}
        aria-label={isActive ? "停止语音输入" : "语音输入"}
        title={isActive ? "停止语音输入" : "语音输入"}
        disabled={disabled}
        onClick={handleMicClick}
      >
        {state === "mic-blocked" || state === "unsupported" ? (
          <MicOff />
        ) : isActive ? (
          <Square />
        ) : (
          <Mic />
        )}
      </button>

      {statusInfo && (
        <div
          className="crane-voice-status"
          role="status"
          aria-live="polite"
          data-tone={statusInfo.tone}
        >
          <span>{statusInfo.text}</span>
          <button
            type="button"
            className="crane-voice-status-dismiss"
            aria-label="关闭语音提示"
            onClick={dismiss}
          >
            <X />
          </button>
        </div>
      )}
    </div>
  );
}

/** Shared restrained copy-reply button for completed assistant messages across Code and Bot stages. */
export function CopyReplyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  return (
    <button
      type="button"
      className="crane-msg-copy-btn"
      aria-label="复制回复"
      title={copied ? "已复制" : "复制回复"}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          if (timerRef.current !== null) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            setCopied(false);
          }, 1600);
        }).catch(() => {});
      }}
    >
      <span key={copied ? "ok" : "cp"} className="crane-icon-swap">
        {copied ? <Check className="text-[var(--ok)]" /> : <Copy />}
      </span>
    </button>
  );
}
