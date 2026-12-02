/** The newest release in CHANGELOG.md, for the web's one-time "Crane 已更新到 vX" notice. Local file only; no network. */
import { readFileSync } from "node:fs";

export interface Release { version: string; date?: string; highlights: string[] }

/** First "## [x.y.z] — date" section; highlights are its first bold bullet titles, or unbolded bullet titles/lines if none are bold (at most 3). */
export function latestRelease(md: string): Release | null {
  const lines = md.split(/\r?\n/);
  const at = lines.findIndex((l) => /^## \[\d+\.\d+\.\d+[^\]]*\]/.test(l));
  if (at < 0) return null;
  const head = /^## \[([^\]]+)\](?:\s*[—–-]\s*(\d{4}-\d{2}-\d{2}))?/.exec(lines[at])!;
  const sectionEnd = lines.findIndex((l, i) => i > at && /^## /.test(l));
  const section = lines.slice(at + 1, sectionEnd < 0 ? lines.length : sectionEnd);
  const highlights: string[] = [];
  for (const line of section) {
    if (highlights.length >= 3) break;
    const b = /^- \*\*(.+?)\*\*/.exec(line);
    if (b) highlights.push(b[1].replace(/`/g, "").trim());
  }
  if (highlights.length === 0) {
    for (const line of section) {
      if (highlights.length >= 3) break;
      const b = /^- (.+)$/.exec(line);
      if (!b) continue;
      const raw = b[1].replace(/`/g, "").trim();
      const title = raw.split(/[：:]/, 1)[0].trim();
      if (title) highlights.push(title);
    }
  }
  return { version: head[1], date: head[2], highlights };
}

export function readRelease(path: string): Release | null {
  try { return latestRelease(readFileSync(path, "utf8")); } catch { return null; }
}
