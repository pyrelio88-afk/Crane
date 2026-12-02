// 一个聊天的有序发件队列（待办第 2 项：讨论和频道里的审批消息有时乱序）。
// 之前审批按钮、审批结果、群组里的系统行都是各自 fire-and-forget 发出去的，平台收到的先后取决于各次请求的耗时：
// 审批按钮会抢在它前面那段文字之前，两条审批也会互相超车。这里把这些单条消息排成一队，逐条发出。

/** 队里的一项：来自哪条事件流（stream）、在该流里的序号（seq）、事件时间（ts）、入队先后（n）。 */
export type OutgoingKey = { stream?: string; seq?: number; ts: number; n: number };

/** 排序：同一事件流且都有序号时按序号；否则按时间戳；时间戳相同按入队先后（稳定）。 */
export function outgoingOrder(a: OutgoingKey, b: OutgoingKey): number {
  if (a.stream !== undefined && a.stream === b.stream && Number.isFinite(a.seq) && Number.isFinite(b.seq) && a.seq !== b.seq) return a.seq! - b.seq!;
  if (a.ts !== b.ts) return a.ts - b.ts;
  return a.n - b.n;
}

type Item = OutgoingKey & { run: () => Promise<unknown>; done: Promise<void>; finish: () => void };

export class ChatOutbox {
  private queue: Item[] = [];
  private current: Item | null = null;
  private n = 0;
  private draining = false;

  /** 排入一条消息；返回它发出后的结果（失败时 reject，不会卡住后面的消息）。 */
  push<T>(key: { stream?: string; seq?: number; ts?: number }, run: () => Promise<T>): Promise<T> {
    let finish!: () => void;
    const done = new Promise<void>((r) => { finish = r; });
    const result = new Promise<T>((resolve, reject) => {
      const item: Item = {
        stream: key.stream, seq: typeof key.seq === "number" ? key.seq : undefined, ts: Number.isFinite(key.ts) ? key.ts! : Date.now(), n: this.n++,
        run: () => run().then(resolve, reject), done, finish,
      };
      this.queue.push(item);
    });
    void this.drain();
    return result;
  }

  /** 现在已在队里（含正在发的）的消息全部发完时 resolve；之后入队的不算，所以在队里的消息里等它也不会互相等死。 */
  barrier(): Promise<void> {
    const waits = [...this.queue, ...(this.current ? [this.current] : [])].map((i) => i.done);
    return Promise.all(waits).then(() => {});
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        this.queue.sort(outgoingOrder);
        const item = this.queue.shift()!;
        this.current = item;
        try { await item.run(); } catch { /* 结果已交给调用方 */ }
        this.current = null;
        item.finish();
      }
    } finally { this.draining = false; }
  }
}
