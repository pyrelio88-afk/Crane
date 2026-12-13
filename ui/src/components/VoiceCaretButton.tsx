import React, { useEffect, useId, useRef, useState } from "react";
import { Check, Copy, Mic, MicOff, Square, X } from "./Icons.tsx";
import { Button } from "./ui/Button.tsx";
import { Popover } from "./ui/Popover.tsx";
import { useVoiceCaret, type VoiceCaretState } from "../lib/use-voice-caret.ts";

const hints: Record<VoiceCaretState, string> = {
  idle: "",
  checking: "正在检查本机识别…",
  downloadable: "浏览器可能需要下载语言包。启用后不会自动打开麦克风。",
  downloading: "浏览器正在准备语言包，请稍后检查。",
  installing: "浏览器正在启用本机识别…",
  ready: "本机识别已就绪",
  waking: "正在等待麦克风…",
  listening: "正在本机听写…",
  thinking: "正在结束听写…",
  preview: "核对后插入草稿",
  partial: "含未确认的片段，请先核对",
  unsupported: "当前环境不支持本机听写，请继续用键盘输入。",
  unavailable: "当前语言无法在本机识别，请继续用键盘输入。",
  "setup-error": "本机识别尚未就绪，请检查网络和可用空间。",
  "service-blocked": "浏览器限制了本机语音服务，请继续用键盘输入。",
  "mic-blocked": "未获麦克风权限，请检查浏览器或系统设置。",
  "mic-lost": "没有可用的麦克风，请检查输入设备。",
  "nothing-heard": "未检测到清晰语音，请再试一次。",
  "recognition-error": "本机听写中断，请重试或使用键盘。",
};

export function VoiceCaretButton({ onCommitTranscript, isDraftCurrent, compact = false, disabled = false, lang, className = "" }: {
  onCommitTranscript: (segment: string) => void;
  isDraftCurrent?: () => boolean;
  compact?: boolean;
  disabled?: boolean;
  lang?: string;
  className?: string;
}) {
  const voice = useVoiceCaret({ onCommitTranscript, lang });
  const { state, isActive, cancel, interimTranscript } = voice;
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const open = state !== "idle";
  const preview = state === "preview" || state === "partial";
  const [draftConflict, setDraftConflict] = useState(false);
  useEffect(() => { if (!preview) setDraftConflict(false); }, [preview]);
  const insert = () => {
    if (isDraftCurrent && !isDraftCurrent()) { setDraftConflict(true); return; }
    // Rechecking only restores the confirmation action; never insert on a retry.
    if (draftConflict) { setDraftConflict(false); return; }
    voice.insert();
  };
  const title = state === "listening" ? "停止语音输入" : open ? "关闭语音输入" : "语音输入";

  // The shell can retain the entire Code stage, inert, after switching to a Bot.
  useEffect(() => {
    if (!open) return;
    const stage = trigger.current?.closest("[data-mode-stage]");
    if (disabled || stage?.hasAttribute("inert")) { cancel(); return; }
    if (!stage) return;
    const observer = new MutationObserver(() => { if (stage.hasAttribute("inert")) cancel(); });
    observer.observe(stage, { attributes: true, attributeFilter: ["inert"] });
    return () => observer.disconnect();
  }, [open, disabled, cancel]);

  const close = () => { cancel(); trigger.current?.focus(); };
  const action = state === "downloadable" ? { label: "启用本机识别", click: voice.install }
    : state === "setup-error" || state === "downloading" ? { label: "重新检查", click: voice.check }
    : state === "ready" ? { label: "开始听写", click: voice.start }
    : state === "listening" ? { label: "停止听写", click: voice.stop }
    : preview ? { label: draftConflict ? "重新核对" : "插入草稿", click: insert } : null;
  const tone = draftConflict || state === "partial" || state === "nothing-heard" ? "warn"
    : state.endsWith("error") || state.endsWith("blocked") || state === "mic-lost" ? "error" : "info";

  return (
    <div className={`relative inline-flex items-center gap-1.5 ${className}`.trim()} data-voice-compact={String(compact)}>
      <button ref={trigger} type="button"
        className={`crane-voice-btn ${compact ? "crane-voice-btn-compact" : ""}`.trim()}
        data-voice-state={state} data-compact={String(compact)}
        aria-pressed={isActive} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={title} title={title} disabled={disabled}
        onClick={state === "listening" ? voice.stop : open ? cancel : voice.start}>
        {state === "mic-blocked" || state === "unsupported" ? <MicOff /> : isActive ? <Square /> : <Mic />}
      </button>
      <Popover open={open} id={id} triggerRef={trigger} role="dialog" aria-label="本机听写" onClose={cancel}
        initialFocus="self" placement={{ align: "end" }} className="crane-composer-popover max-h-[70vh] overflow-auto"
        style={{ width: "min(320px, calc(100vw - 24px))" }}>
        <div className="crane-voice-status" role="status" aria-live="polite" data-tone={tone}>
          <span>{draftConflict ? "草稿已变更或无法核对，未插入。请核对原稿，或复制下方文字后取消。" : hints[state]} · {voice.lang}</span>
          <button type="button" className="crane-voice-status-dismiss" aria-label="关闭语音提示"
            title="关闭语音提示 (Esc)" onClick={close}><X /></button>
        </div>
        {isActive && <div className="crane-voice-caret mt-2" data-voice-state={state}
          style={{ "--voice-level": String(voice.level) } as React.CSSProperties}>
          <span className="crane-voice-bars" aria-hidden="true">
            {[0, 1, 2, 3, 4].map(i => <span className="crane-voice-bar" key={i} />)}
          </span>
          <span className="crane-voice-interim">{interimTranscript}</span>
        </div>}
        {preview && <p className="my-2 max-h-[36vh] overflow-auto text-sm [overflow-wrap:anywhere]" tabIndex={0}>{interimTranscript}</p>}
        {action && <div className="mt-2 flex flex-wrap justify-end gap-2">
          {(isActive || preview) && <Button variant="ghost" onClick={close}>取消语音输入</Button>}
          <Button variant="primary" disabled={disabled} onClick={action.click}>{action.label}</Button>
        </div>}
      </Popover>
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
