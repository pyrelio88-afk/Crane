// NT-perf：只追加 JSONL 的「撕裂尾行」修复（L0，只依赖 node:*）。
// 断电 / 磁盘满 / 崩溃可能让文件最后一行只写了一半且没有换行；直接 append 会把下一条记录接在半行后面，
// 两条一起变成无法解析的一行被读取方跳过（用量账本少记一次调用、投递记录丢一条状态），而且没有任何提示。
// 追加前看一眼最后一个字节：不是换行就先补一个换行，半行留给读取方按坏行跳过，新记录完整独立成行。
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";

/** 文件存在、非空且最后一个字节不是 "\n" 时返回 true。 */
export function endsWithoutNewline(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 10;
  } catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

/** 追加 `text`（应以 "\n" 结尾）；若现有文件尾行被撕裂（无换行），先补换行，保证新记录独立成行。 */
export function appendJsonlText(path: string, text: string, options?: Parameters<typeof appendFileSync>[2]) {
  appendFileSync(path, endsWithoutNewline(path) ? `\n${text}` : text, options);
}
