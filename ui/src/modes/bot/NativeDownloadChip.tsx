// The download chip over a native Bot page: state, percent, and bytes while the file comes in.
import type React from "react";
import { ArrowDownToLine, FolderSearch, X } from "../../components/Icons.tsx";
import type { NativeDownloadState } from "../../lib/bot-native-view.ts";

/** 1023 B, 1.5 KB, 12.3 MB, 1.02 GB: what a download chip shows while bytes come in. */
function formatDownloadBytes(n: number): string {
  if (!Number.isFinite(n) || n < 1024) return `${Math.max(0, Math.round(Number.isFinite(n) ? n : 0))} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export function NativeDownloadChip({ download, onShow, onDismiss }: {
  download: NativeDownloadState;
  onShow?: () => void;
  onDismiss: () => void;
}) {
  const total = download.totalBytes ?? 0;
  const received = download.receivedBytes ?? 0;
  const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null;
  // Bytes while it comes in (the total is unknown on macOS and for servers that do not send a length).
  const bytes = download.state === "progressing" && received > 0 ? (total > 0 ? `${formatDownloadBytes(received)} / ${formatDownloadBytes(total)}` : formatDownloadBytes(received)) : null;
  const label = download.state === "progressing" ? `正在下载${pct === null ? "" : ` ${pct}%`}`
    : download.state === "completed" ? "已下载" : download.state === "cancelled" ? "已取消" : "下载中断";
  return <span className="crane-native-download" data-state={download.state} role="status" aria-live="polite"
    style={pct === null ? undefined : { "--dl": `${pct}%` } as React.CSSProperties}>
    <ArrowDownToLine aria-hidden />
    <span className="truncate" title={download.filename}>{label} · {download.filename}</span>
    {bytes && <span className="crane-native-download-bytes" data-testid="native-download-bytes">{bytes}</span>}
    <span className="crane-native-download-short" aria-hidden>{download.state === "progressing" ? (pct === null ? (bytes ?? "…") : `${pct}%`)
      : download.state === "completed" ? "完成" : download.state === "cancelled" ? "取消" : "中断"}</span>
    {onShow && <button type="button" className="crane-native-download-btn crane-native-download-show" onClick={onShow} title="在文件夹中显示" aria-label={`在文件夹中显示 ${download.filename}`}><FolderSearch aria-hidden /></button>}
    {download.state !== "progressing" && <button type="button" className="crane-native-download-btn" onClick={onDismiss} title="关闭" aria-label="关闭下载提示"><X aria-hidden /></button>}
  </span>;
}
