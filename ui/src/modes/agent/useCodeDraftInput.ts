import { useEffect, useRef } from "react";

/** Keep the Code draft's native editing and scroll state local to the textarea. */
export function useCodeDraftInput(
  threadKey: string,
  pendingStarter: { nonce: number; text: string } | null | undefined,
  setText: (value: string) => void,
) {
  const input = useRef<HTMLTextAreaElement>(null);
  // Chromium keeps the old pixel scroll offset when a draft rewraps.
  // Follow only a focused trailing caret that was already at the bottom.
  useEffect(() => {
    const el = input.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // Native caret reveal can leave the bottom padding and a few pixels of leading.
    const nearEnd = () => el.scrollHeight - el.clientHeight - el.scrollTop <= 8;
    let pinned = nearEnd();
    let width = el.clientWidth;
    let height = el.clientHeight;
    let composing = false;
    const start = () => { composing = true; };
    const end = () => { composing = false; };
    const remember = () => {
      // A native scroll caused by reflow can precede ResizeObserver.
      if (width === el.clientWidth && height === el.clientHeight) pinned = nearEnd();
    };
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth && height === el.clientHeight) return;
      width = el.clientWidth;
      height = el.clientHeight;
      if (pinned && !composing && document.activeElement === el && el.selectionStart === el.value.length) {
        el.scrollTop = el.scrollHeight;
      }
      pinned = nearEnd();
    });
    el.addEventListener("scroll", remember);
    el.addEventListener("compositionstart", start);
    el.addEventListener("compositionend", end);
    observer.observe(el);
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", remember);
      el.removeEventListener("compositionstart", start);
      el.removeEventListener("compositionend", end);
    };
  }, [threadKey]);
  const lastStarterNonce = useRef(0);
  useEffect(() => {
    if (!pendingStarter || pendingStarter.nonce === lastStarterNonce.current) return;
    lastStarterNonce.current = pendingStarter.nonce;
    setText(pendingStarter.text);
    const el = input.current;
    if (el) {
      el.focus();
      const len = pendingStarter.text.length;
      try { el.setSelectionRange(len, len); } catch {}
    }
  }, [pendingStarter, setText]);
  return input;
}
