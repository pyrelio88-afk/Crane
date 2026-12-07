/**
 * RB1 / BC-11：「今天」按用户本机的日期算，不按 UTC。
 * 北京时间 00:00–08:00 用 UTC 日期，模型会以为还是昨天；记忆条目的日期和用量统计（usage.ts 的 dayKey）口径也不一致。
 * 这里是本地日期的单一来源：usage.ts 的 dayKey、系统提示的 `Current date`、记忆条目的日期都用它。
 */
const pad = (n: number) => String(n).padStart(2, "0");

/** The local calendar day, `YYYY-MM-DD`. */
export function localDayKey(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The local UTC offset of `d`, `UTC+08:00` / `UTC-05:00` / `UTC+00:00`. */
export function utcOffsetLabel(d = new Date()): string {
  const minutes = -d.getTimezoneOffset();
  const abs = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The system prompt's date line: `Current date: 2026-12-01 (Asia/Shanghai, UTC+08:00)`. */
export function currentDateLine(d = new Date()): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  return `Current date: ${localDayKey(d)} (${zone}, ${utcOffsetLabel(d)})`;
}
