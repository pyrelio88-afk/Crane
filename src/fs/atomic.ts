// 原子写文件（R8-06，D-27，ADR-0008）：L0 文件系统原语。
// 原先放在设备令牌模块 auth.ts 里，35 个文件为了它依赖 auth.ts；行为原样搬来（临时文件名、权限、末尾换行都不变）。
// 只依赖 node:*，不得 import src/ 下任何模块（.dependency-cruiser.cjs `l0-no-upward`）。
// RB3 / BC-17：写后 fsync；rename 遇 EPERM/EBUSY/EACCES（Windows 杀软、同步盘短暂占用）短退避重试；最终失败删掉临时文件再抛。
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** Rename errors that are usually a short-lived lock on Windows (antivirus, indexer, sync client). */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [10, 40, 120];

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** fsync a directory so the rename itself survives a power cut (POSIX); Windows cannot open a directory: skip. */
function syncDir(dir: string) {
  let fd: number | undefined;
  try { fd = openSync(dir, "r"); fsyncSync(fd); } catch { /* best effort */ } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

/**
 * 把 `data` 以两空格缩进 JSON + 换行写到 `path`：先写同目录临时文件 `<path>.<pid>.<随机>.tmp`（fsync），再 rename 覆盖。
 * 同一文件系统上 rename 是原子的，读者要么看到旧文件、要么看到完整的新文件；`mode` 默认 0o600（只有本人可读写）。
 * 失败时目标文件保持原样，临时文件被删除。
 */
export function writeJsonAtomic(path: string, data: unknown, mode = 0o600) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "w", mode);
    try {
      writeSync(fd, JSON.stringify(data, null, 2) + "\n");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    for (let attempt = 0; ; attempt++) {
      try { renameSync(tmp, path); break; }
      catch (e: any) {
        if (!TRANSIENT.has(e?.code) || attempt >= RETRY_DELAYS_MS.length) throw e;
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  syncDir(dirname(path));
}
