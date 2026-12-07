/**
 * BX-S09 (iter-1203 server fixes): the engine's resident SessionLog table, bounded.
 *
 * A Map in least-recently-used order. Reading an entry marks it used; adding one evicts the least recently used IDLE
 * sessions once more than `maxIdle` idle ones are resident. A session is never evicted while it runs a turn, has a pending
 * approval (`busy` — supplied by the engine), has a live subscriber (an SSE stream, a room or channel bridge) or is
 * marked running on the log itself. An evicted session is simply re-read from disk the next time it is used.
 */
import type { SessionLog } from "./session.ts";

export class SessionCache extends Map<string, SessionLog> {
  private readonly busy: (key: string) => boolean;
  private readonly maxIdle: number;

  constructor(busy: (key: string) => boolean, maxIdle = 32) {
    super();
    this.busy = busy;
    this.maxIdle = maxIdle;
  }

  override get(key: string): SessionLog | undefined {
    const log = super.get(key);
    if (log) { super.delete(key); super.set(key, log); } // most recently used goes last
    return log;
  }

  override set(key: string, log: SessionLog): this {
    super.delete(key);
    super.set(key, log);
    this.evict(key);
    return this;
  }

  private idle(key: string, log: SessionLog) { return !log.running && log.subscriberCount === 0 && !this.busy(key); }

  private evict(keep: string) {
    const idle = [...this.entries()].filter(([key, log]) => key !== keep && this.idle(key, log)).map(([key]) => key);
    for (const key of idle.slice(0, Math.max(0, idle.length - this.maxIdle + 1))) super.delete(key);
  }
}
