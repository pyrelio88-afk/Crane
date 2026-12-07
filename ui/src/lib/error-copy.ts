/**
 * Turn known engine errors into plain words with the one thing the user can do next.
 * Unknown messages pass through unchanged (never hide the original detail).
 */
export interface ErrorCopy {
  title: string;
  detail?: string;
}

const RULES: Array<{ test: RegExp; copy: ErrorCopy }> = [
  {
    // R2 three-state delivery: 2xx received, reply lost or corrupt → outcome unknown, never auto re-sent.
    test: /accepted the request but the reply was lost or corrupt|no double delivery/i,
    copy: {
      title: "结果未知：对方已经收到请求，但回复丢失或损坏。",
      detail: "为避免重复执行，Crane 没有自动重发。请先在对方那里核对是否已经完成，再决定要不要重试。",
    },
  },
  {
    test: /Session log is corrupt; refusing to load/i,
    copy: { title: "这个线程的记录文件已损坏，无法打开。", detail: "原文件已原样保留，其他线程不受影响。" },
  },
];

export function describeError(message: string): ErrorCopy | null {
  for (const rule of RULES) if (rule.test.test(message)) return rule.copy;
  return null;
}
