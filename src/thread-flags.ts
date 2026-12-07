/**
 * Per-thread sidebar stores (moved out of rooms.ts in the 云栖台 iteration, 2026-12-03, unchanged):
 * ThreadFlags (threads.json: pinned / settled / section) and ThreadMarks (marks.json: one seal per message).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { assertStoreWritable, loadJsonStore, type CorruptStore } from "./store-guard.ts";
import { isPlainObject } from "./http-status.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";

/** Per-thread flags the sidebar needs: pinned to the top, settled (栖) out of the way. */
export class ThreadFlags {
  private path: string;
  private data: Record<string, { pinned?: boolean; settled?: boolean; section?: string }>;
  private corrupt?: CorruptStore;
  constructor(home: string) {
    this.path = join(home, "threads.json");
    // BC-10: an unreadable file is backed up and never saved over in this process (missing → empty, as before).
    const loaded = loadJsonStore(this.path, isPlainObject);
    if (loaded.state === "corrupt") this.corrupt = loaded.corrupt;
    this.data = loaded.state === "ok" ? loaded.value as Record<string, { pinned?: boolean; settled?: boolean; section?: string }> : {};
  }
  get(key: string) { return this.data[key] ?? {}; }
  set(key: string, patch: { pinned?: boolean; settled?: boolean; section?: unknown }) {
    const cur = { ...this.get(key) };
    if (typeof patch.pinned === "boolean") cur.pinned = patch.pinned;
    if (typeof patch.settled === "boolean") cur.settled = patch.settled;
    // a sidebar section (分组) of the user's own naming; "" takes the thread out
    if (typeof patch.section === "string") { const s = patch.section.replace(/\s+/g, " ").trim().slice(0, 24); if (s) cur.section = s; else delete cur.section; }
    assertStoreWritable(this.corrupt);
    this.data[key] = cur;
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeJsonAtomic(this.path, this.data); // temp + rename: a reader in another process never sees half a file (RB1 S-2)
    return cur;
  }
}

/** Marks (盖章): one small monochrome seal per message, chosen from a fixed set. Stored per thread in marks.json.
 *  A message is named by its position among the thread's messages plus a short hash of its words, so a mark never
 *  lands on a different message after the thread changes. */
const MARKS = ["阅", "好", "存", "疑"] as const;
export class ThreadMarks {
  private path: string;
  private data: Record<string, Record<string, string>>;
  private corrupt?: CorruptStore;
  constructor(home: string) {
    this.path = join(home, "marks.json");
    // BC-10: an unreadable file is backed up and never saved over in this process (missing → empty, as before).
    const loaded = loadJsonStore(this.path, isPlainObject);
    if (loaded.state === "corrupt") this.corrupt = loaded.corrupt;
    this.data = loaded.state === "ok" ? loaded.value as Record<string, Record<string, string>> : {};
  }
  get(key: string): Record<string, string> { return { ...(this.data[key] ?? {}) }; }
  /** Set or clear (mark null) one message's seal. Returns the thread's marks, or null for a bad id / mark. */
  set(key: string, id: string, mark: string | null): Record<string, string> | null {
    if (typeof id !== "string" || !/^\d{1,5}:[0-9a-z]{1,10}$/.test(id)) return null;
    if (mark !== null && !(MARKS as readonly string[]).includes(mark)) return null;
    assertStoreWritable(this.corrupt);
    const cur = { ...(this.data[key] ?? {}) };
    if (mark === null) delete cur[id]; else cur[id] = mark;
    const ids = Object.keys(cur);
    if (ids.length > 500) for (const x of ids.slice(0, ids.length - 500)) delete cur[x];
    if (ids.length) this.data[key] = cur; else delete this.data[key];
    if (!Object.keys(cur).length) delete this.data[key];
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeJsonAtomic(this.path, this.data); // temp + rename: a reader in another process never sees half a file (RB1 S-2)
    return cur;
  }
}
