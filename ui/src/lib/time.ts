/* One relative-time format for every list (Code threads and Bot roster). */
/** Compact relative time for list rows (Codex/Linear style): 刚刚 · 5分 · 3时 · 2天 · 11/20. */
export function shortAgo(ts: number, now = Date.now()): string {
  if (!ts) return "";
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  if (m < 1) return "刚刚";
  if (m < 60) return `${m}分`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}时`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}天`;
  const date = new Date(ts);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}
