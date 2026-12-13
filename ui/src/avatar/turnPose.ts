// Presentation only. No timers, store access, network or callbacks into delivery/approval logic.
export type Phase =
  | "idle" | "sending" | "waiting" | "replying" | "tool" | "decision" | "resuming"
  | "denied" | "stopping" | "stopped" | "limit" | "failed" | "uncertain" | "end";
export type Cue = "none" | "attention" | "takeoff" | "write" | "focus" | "settle";
export type Gesture = Readonly<{ phase: Phase; cue: Cue; rev: number }>;

export const labels: Record<Phase, string> = {
  idle: "待机", sending: "正在发送", waiting: "等待回复", replying: "正在回复", tool: "工具请求",
  decision: "待你确认", resuming: "已允许，等待下一步", denied: "已拒绝", stopping: "已请求停止",
  stopped: "本轮已停止", limit: "回复未写完", failed: "发送失败", uncertain: "送达状态待确认", end: "本条回复已结束",
};

export function welcome(poke: number): Gesture {
  return { phase: "idle", cue: poke ? "attention" : "none", rev: poke };
}

/** Allocate per POST, even when retry reuses a delivery id. Keep the same Gesture until a boundary. */
export class TurnPose {
  view: Gesture = { phase: "sending", cue: "none", rev: 0 };
  private pending = new Set<string>();
  private seen = new Set<string>();
  private accepted = false;
  private denied = false;
  private stopped = false;
  private lastWrite = -Infinity;
  private ended = false;
  private quiet = false;

  private change(phase: Phase, cue: Cue = "none") {
    if (this.ended || phase === this.view.phase) return;
    this.view = { phase, cue: this.quiet ? "none" : cue, rev: this.view.rev + 1 };
  }

  // Once the reader has left this turn, do not animate a backlog or a later finish.
  park() {
    this.quiet = true;
    if (this.view.cue !== "none") this.view = { ...this.view, cue: "none" };
  }

  accept() {
    this.accepted = true;
    if (this.view.phase === "sending") this.change("waiting", "takeoff");
  }

  get canWrite() {
    return !this.ended && !this.pending.size && !this.denied && !this.stopped && this.view.phase !== "replying";
  }

  /** Only after the stream store publishes a non-empty text segment. Thoughts are not body text. */
  body(now: number) {
    if (!this.canWrite) return;
    this.change("replying", this.accepted && now - this.lastWrite > 600 ? "write" : "none");
    this.lastWrite = now;
  }

  tool(now: number, failed = false) {
    if (failed) this.park();
    if (this.pending.size || this.denied || this.stopped) return;
    this.change("tool", this.accepted && now - this.lastWrite > 600 ? "focus" : "none");
  }

  ask(key: string) {
    if (this.ended || this.stopped || this.seen.has(key)) return;
    this.seen.add(key);
    this.pending.add(key);
    this.change("decision");
  }

  resolve(key: string, allow: boolean) {
    if (this.ended || !this.pending.delete(key)) return;
    if (!allow) this.denied = true;
    if (!this.pending.size && !this.stopped) this.change(this.denied ? "denied" : "resuming");
  }

  stop() {
    this.stopped = true;
    this.change("stopping");
  }

  fail(notAccepted: boolean) {
    this.change(notAccepted ? "failed" : "uncertain");
    this.ended = true;
  }

  finish(status: unknown, canonical: boolean, now: number) {
    // A receipt replay is a lone done. A permitted settle is a return to rest, not tool success.
    const settle = canonical && status === "done" && this.accepted && !this.pending.size &&
      !this.denied && !this.stopped && this.view.phase === "replying" && now - this.lastWrite >= 520;
    const phase = this.denied ? "denied" : status === "cancelled" ? "stopped" : status === "limit" ? "limit" : "end";
    this.change(phase, settle ? "settle" : "none");
    this.ended = true;
  }
}
