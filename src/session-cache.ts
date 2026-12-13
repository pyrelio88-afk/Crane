/**
 * BX-S09 (iter-1203 server fixes): the engine's resident SessionLog table, bounded.
 *
 * A Map in least-recently-used order. Reading an entry marks it used; adding one evicts the least recently used IDLE
 * sessions once more than `maxIdle` idle ones are resident. A session is never evicted while it runs a turn, has a pending
 * approval (`busy` — supplied by the engine), has a live subscriber (an SSE stream, a room or channel bridge) or is
 * marked running on the log itself. An evicted session is simply re-read from disk the next time it is used.
 */
import { existsSync } from "node:fs";
import type { Memory } from "./memory.ts";
import type { ProjectStore } from "./projects.ts";
import { filedProjectId, type WorktreeManager } from "./worktrees.ts";
import { SessionLog, SessionCorruptError } from "./session.ts";

type Owner = {
  agent(roleId: string): { memory: Memory };
  projects: ProjectStore;
  worktrees: WorktreeManager;
};

const stale = () => Object.assign(new Error("会话记录已更改，请刷新后重试。"), { status: 409 });

class DeletedSession extends Error {
  readonly status = 410;
  constructor() { super("会话已删除"); }
}

/** Only the current handle for this owner's role/id can publish. Deletion drops the handle;
 * restoring the exact same bytes later never revalidates a suspended writer. */
class LiveLog extends SessionLog {
  protected override readonly checkOwner: () => void;

  constructor(path: string, roleId: string, indexSettled: boolean, validate: () => void) {
    super(path, roleId, indexSettled);
    this.checkOwner = validate;
  }
}

export class SessionCache extends Map<string, LiveLog> {
  private readonly busy: (key: string) => boolean;
  private readonly maxIdle: number;

  private readonly owner: Owner;
  private closed = false;
  private readonly decoding = new Map<string, { readers: number }>();
  private readonly pins = new Map<SessionLog, number>();
  private readonly rewinds = new Set<SessionLog>();

  constructor(owner: Owner, busy: (key: string) => boolean, maxIdle = 32) {
    super();
    this.owner = owner;
    this.busy = busy;
    this.maxIdle = maxIdle;
  }

  override get(key: string): LiveLog | undefined {
    const log = super.get(key);
    if (log) { super.delete(key); super.set(key, log); } // most recently used goes last
    return log;
  }

  /** Admit live sessions and genuine first use (including subscribe-before-send). A retained
   * project worktree can have no transcript yet; a repo-only binding is never a project. */
  assertLive(roleId: string, id: string) {
    if (this.closed) throw stale();
    const memory = this.owner.agent(roleId).memory;
    if (memory.wasTrashed(id)) throw new DeletedSession();
    const project = filedProjectId(this.owner.worktrees.getBinding(`${roleId}/${id}`));
    if (project && existsSync(this.owner.projects.trashPath(project))) {
      if (!this.owner.projects.get(project)) throw new DeletedSession();
      // A recreated project sharing a deleted id is not an Undo. An empty retained
      // binding cannot prove that its first event belongs to the new project.
      if (!existsSync(memory.sessionPath(id))) throw stale();
    }
    return memory;
  }

  open(roleId: string, id: string, indexSettled = false): LiveLog {
    const key = `${roleId}/${id}`;
    const memory = this.assertLive(roleId, id);
    const resident = this.get(key);
    if (resident) return resident;
    const log = new LiveLog(memory.sessionPath(id), roleId, indexSettled, () => {
      if (super.get(key) !== log) {
        this.assertLive(roleId, id);
        throw stale();
      }
      // A pre-subscribed, still empty binding need not have appeared in the deletion list.
      if (!log.lastId) this.assertLive(roleId, id);
    });
    this.set(key, log);
    return log;
  }

  /** Decode under a revocable lease, not a transcript. Even a cold first-use request
   * can straddle deletion and Undo. Never claim an id or open a file to parse input. */
  async input<T>(roleId: string, id: string, read: () => Promise<T>) {
    this.assertLive(roleId, id);
    const key = `${roleId}/${id}`;
    const lease = this.decoding.get(key) ?? { readers: 0 };
    this.decoding.set(key, lease);
    lease.readers++;
    try {
      const data = await read();
      this.assertLive(roleId, id);
      if (this.decoding.get(key) !== lease) throw stale();
      return data;
    } finally {
      lease.readers--;
      if (!lease.readers && this.decoding.get(key) === lease) this.decoding.delete(key);
    }
  }

  /** Logical deletion revokes both input leases and log handles. Internal LRU movement
   * uses super.delete: memory pressure must not cancel unrelated pending requests. */
  override delete(key: string) {
    this.decoding.delete(key);
    return super.delete(key);
  }

  close() {
    this.closed = true;
    this.decoding.clear();
    super.clear();
  }

  /** Only sessions with files are moved by the cascade. Also retire subscriptions and
   * first writes on dormant project bindings, without touching repo-only labels. */
  retireDormant(projectId: string) {
    for (const { threadKey } of this.owner.worktrees.listBindings(projectId)) {
      if (!super.get(threadKey)?.lastId) this.delete(threadKey);
    }
  }

  present(roleId: string, id: string) {
    return this.has(`${roleId}/${id}`) || existsSync(this.owner.agent(roleId).memory.sessionPath(id));
  }

  /** Listing, checkpoint inspection and intent recovery must never occupy an absent id. */
  inspect(roleId: string, id: string, indexSettled: boolean) {
    if (!this.present(roleId, id)) return;
    try { return this.open(roleId, id, indexSettled); }
    catch (e) { if (e instanceof SessionCorruptError || e instanceof DeletedSession) return; throw e; }
  }

  panel(roleId: string, id: string) {
    return this.present(roleId, id) ? this.open(roleId, id) : new SessionLog(this.owner.agent(roleId).memory.sessionPath(id), roleId);
  }

  /** A slow read (diff or summary) pins against idle eviction only. It does not block
   * deletion. A rewind already changing files must finish before deletion can proceed. */
  async pin<T>(log: SessionLog | undefined, work: () => Promise<T>, action: "read" | "rewind" = "read") {
    if (!log) return work();
    const rewind = action === "rewind";
    if (rewind && this.rewinds.has(log)) throw Object.assign(new Error("工作区正在恢复"), { status: 409 });
    if (rewind) this.rewinds.add(log);
    this.pins.set(log, (this.pins.get(log) ?? 0) + 1);
    try { return await work(); }
    finally {
      if (rewind) this.rewinds.delete(log);
      const left = this.pins.get(log)! - 1;
      if (left) this.pins.set(log, left); else this.pins.delete(log);
    }
  }

  rewinding(key: string) {
    const log = super.get(key);
    return !!log && this.rewinds.has(log);
  }

  // Never create a log, repair a cold file or change the LRU during review.
  removalCursor(key: string, pending: boolean) {
    const log = super.get(key);
    if (this.closed || pending || this.decoding.has(key) || this.busy(key) || log?.running || this.rewinding(key)) {
      throw Object.assign(new Error("会话正在使用或有待处理的操作，请处理后再删除。"), { status: 409 });
    }
    return log?.lastId;
  }

  override set(key: string, log: LiveLog): this {
    super.delete(key);
    super.set(key, log);
    this.evict(key);
    return this;
  }

  private idle(key: string, log: SessionLog) { return !this.pins.has(log) && !log.running && log.subscriberCount === 0 && !this.busy(key); }

  private evict(keep: string) {
    const idle = [...this.entries()].filter(([key, log]) => key !== keep && this.idle(key, log)).map(([key]) => key);
    for (const key of idle.slice(0, Math.max(0, idle.length - this.maxIdle + 1))) super.delete(key);
  }
}
