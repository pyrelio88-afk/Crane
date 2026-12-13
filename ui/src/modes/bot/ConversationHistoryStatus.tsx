import type { RefObject } from "react";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { Button } from "../../components/ui/Button.tsx";

export type HistoryRead = { state: "loading" } | { state: "ready" } | { state: "error"; message: string };

export function ConversationHistoryStatus({ kind, read, scroll, disabled, hideLoading, onRetry }: {
  kind: "bot" | "room";
  read: HistoryRead;
  scroll: RefObject<HTMLDivElement | null>;
  disabled?: boolean;
  hideLoading?: boolean;
  onRetry: () => void;
}) {
  if (read.state === "ready") return null;
  if (read.state === "loading") {
    if (hideLoading) return null;
    return <p className="px-1 text-xs text-[var(--fg-2)]" role="status">
      {kind === "room" ? "正在读取讨论记录…" : "正在读取对话记录…"}
    </p>;
  }
  return (
    <InlineBanner tone="error" dense>
      <span>{kind === "room" ? "讨论记录读取失败：" : "对话记录加载失败。"}</span>
      {read.message && <span className="ml-1">{read.message}</span>}
      <Button size="sm" className="ml-2" disabled={disabled} onClick={() => {
        // Keep keyboard focus on the transcript when the retry button disappears.
        scroll.current?.focus({ preventScroll: true });
        onRetry();
      }}>重新加载</Button>
    </InlineBanner>
  );
}
