/**
 * RB1 / BC-10：存储文件坏了不能被当成空表再覆盖掉。
 * `bots.json`、`projects.json`、`threads.json`、`marks.json` 读出来不是合法 JSON（写到一半断电、云盘同步冲突、
 * 手工编辑、整份 `.crane` 拷贝时被截断）时：
 * - 把原文件改名备份成 `<name>.corrupt-<UTC 时间戳>`（同目录），并 console.error 一行；
 * - 本进程里这个 store 拒绝覆盖写：保存时抛 503 `store_corrupt`，直到重启（重启时原文件已不在，store 从空表开始，备份留在原处）。
 * 文件存在但读不出来（EPERM/EBUSY/EACCES/EISDIR，杀毒或云盘同步锁、权限）同样拒绝覆盖写，但不改名（RB1 S-3）；只有 ENOENT 才算不存在。
 * 文件不存在不算坏。数据格式不变；统一原子写不在这里（R8-06）。对照：vault.ts 的 read() 遇到坏文件同样拒绝覆盖。
 * 运行状态文件（state/bash-jobs.json、state/scheduler.json）用 `loadStateFile`：同样备份成 `.corrupt-<时间>`，
 * 但随后从空状态重建、照常保存（原文件已在备份里）；只有改名失败或读不出来时才只在内存里运行、不写盘。
 */
import { existsSync, readFileSync, renameSync } from "node:fs";
import { basename } from "node:path";
import { isPlainObject } from "./http-status.ts";

const STORE_CORRUPT = "store_corrupt";

export interface CorruptStore {
  file: string;
  /** Where the unreadable original was moved, or undefined if the rename itself failed (the original then stays put). */
  backup?: string;
}

type StoreLoad =
  | { state: "missing" }
  | { state: "ok"; value: unknown }
  | { state: "corrupt"; corrupt: CorruptStore };

/** bots.json / projects.json are `{version, …: [...]}` (or an old bare array); threads.json / marks.json pass `isPlainObject`. */
function isPlainObjectOrArray(value: unknown): boolean {
  return isPlainObject(value) || Array.isArray(value);
}

/** `20261201T004500123Z`: sortable, no characters Windows refuses in a file name. */
function utcStamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(".", "");
}

/**
 * Read a JSON store file. A parse failure (or a value `accept` refuses) backs the file up and reports it corrupt;
 * the caller keeps the result and refuses to save over it with `assertStoreWritable`.
 */
export function loadJsonStore(file: string, accept: (value: unknown) => boolean = isPlainObjectOrArray, now = new Date(), kind: "store" | "state" = "store"): StoreLoad {
  const refused = kind === "store" ? "Saving to it is refused until Crane restarts so the original is not overwritten." : "";
  if (!existsSync(file)) return { state: "missing" };
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (e: any) {
    if (e?.code === "ENOENT") return { state: "missing" }; // deleted between the check and the read: nothing to protect
    // EPERM / EBUSY / EACCES / EISDIR …: the file is there but unreadable right now (an antivirus or sync lock, a permission).
    // Not empty: refuse saves so the next save does not write an empty table over it; leave it in place (RB1 S-3, BC-17).
    console.error(`[crane] ${basename(file)} exists but could not be read (${String(e?.code ?? e)}); left in place. `
      + (refused || "Running from memory without writing over it."));
    return { state: "corrupt", corrupt: { file } };
  }
  try {
    const value: unknown = JSON.parse(text);
    if (accept(value)) return { state: "ok", value };
  } catch { /* fall through: corrupt */ }
  const target = `${file}.corrupt-${utcStamp(now)}`;
  let backup: string | undefined;
  try { renameSync(file, target); backup = target; } catch { backup = undefined; }
  console.error(`[crane] ${basename(file)} could not be read as JSON; ${backup ? `moved to ${basename(backup)}` : "left in place"}. `
    + (refused || (backup ? "Starting over with an empty state." : "Running from memory without writing over it.")));
  return { state: "corrupt", corrupt: { file, backup } };
}

/** The 503 every save of a corrupt store answers with, instead of overwriting the file. */
export function assertStoreWritable(corrupt: CorruptStore | undefined): void {
  if (!corrupt) return;
  const where = corrupt.backup ? ` (the unreadable file was kept as ${basename(corrupt.backup)})` : "";
  throw Object.assign(new Error(`${basename(corrupt.file)} could not be read, so it is not saved over${where}. Restart Crane after restoring it.`), {
    status: 503,
    code: STORE_CORRUPT,
  });
}

/**
 * Runtime state (bash job registry, scheduler): a corrupt file is backed up like a store (`<name>.corrupt-<time>`) and the
 * state starts over empty. `persist` is false only when the original could not be moved aside (or not read): the caller
 * then keeps running in memory and never writes over it.
 */
export function loadStateFile(file: string, accept: (value: unknown) => boolean, now = new Date()): { value?: unknown; persist: boolean } {
  const loaded = loadJsonStore(file, accept, now, "state");
  if (loaded.state === "ok") return { value: loaded.value, persist: true };
  if (loaded.state === "missing") return { persist: true };
  return { persist: Boolean(loaded.corrupt.backup) };
}
