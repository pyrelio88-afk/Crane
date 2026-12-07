/**
 * BX-P08: group-chat transcripts kept in memory, bounded like the session table (session-cache.ts, BX-S09).
 *
 * A Map in least-recently-used order: `get` marks an entry used (`peek` does not), `set` evicts the least recently used
 * IDLE entries once more than `maxIdle` idle ones are resident. An entry the owner calls busy (a running round or
 * discussion, a live subscriber) is never evicted. `onEvict` lets the owner drop what it keeps beside the entry.
 */
export class IdleLru<V> extends Map<string, V> {
  private readonly busy: (key: string) => boolean;
  private readonly maxIdle: number;
  private readonly onEvict?: (key: string) => void;

  constructor(busy: (key: string) => boolean, maxIdle: number, onEvict?: (key: string) => void) {
    super();
    this.busy = busy;
    this.maxIdle = maxIdle;
    this.onEvict = onEvict;
  }

  override get(key: string): V | undefined {
    const v = super.get(key);
    if (v !== undefined) { super.delete(key); super.set(key, v); } // most recently used goes last
    return v;
  }

  /** Read without marking the entry used. */
  peek(key: string): V | undefined { return super.get(key); }

  override set(key: string, v: V): this {
    super.delete(key);
    super.set(key, v);
    const idle = [...this.keys()].filter((k) => k !== key && !this.busy(k));
    for (const k of idle.slice(0, Math.max(0, idle.length - this.maxIdle + 1))) { super.delete(k); this.onEvict?.(k); }
    return this;
  }
}
