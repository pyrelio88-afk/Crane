import { useLayoutEffect, useRef, useState } from "react";
import { TurnPose, type Gesture } from "../../avatar/turnPose.ts";
import { useAppStore } from "../../store/app-store.ts";
import { streamStore } from "../../stream/stream-store.ts";
import type { BotTurnSource, TurnFrame } from "./bot-turn-source.ts";

export type Visual = { turn: LiveGesture; view: Gesture; still: boolean };

/** An observer of one POST, not a controller of the request or its approval buttons. */
class LiveGesture {
  readonly source: BotTurnSource;
  readonly streamId: string;
  private pose = new TurnPose();
  private publish: (visual: Visual) => void;
  private last?: Gesture;
  private off?: () => void;
  private closed = false;
  private quiet = false;
  private previousApprovals: Set<string>;

  constructor(source: BotTurnSource, streamId: string, publish: (visual: Visual) => void) {
    this.source = source;
    this.streamId = streamId;
    this.publish = publish;
    this.previousApprovals = new Set(useAppStore.getState().approvals
      .filter((a) => a.botId === source.botId).map((a) => a.requestId));
  }

  show() {
    if (document.hidden || useAppStore.getState().openOverlayCount > 0) this.leave();
    const view = this.pose.view;
    if (view === this.last) return;
    this.last = view;
    this.publish({ turn: this, view, still: this.quiet });
  }

  private cancelSegment() {
    this.off?.();
    this.off = undefined;
  }

  private leave() {
    if (this.quiet) return;
    this.last = undefined;
    this.quiet = true;
    this.pose.park();
  }

  retire() {
    this.cancelSegment();
    this.closed = true;
  }

  syncApprovals() {
    if (this.closed) return;
    for (const item of useAppStore.getState().approvals) {
      if (!this.previousApprovals.has(item.requestId) && this.source.ownsApproval(item)) {
        this.pose.ask("native:" + item.requestId);
      }
    }
    if (!this.pose.canWrite) this.cancelSegment();
    this.show();
  }

  resolve(kind: "native" | "hermes", id: string, allow: boolean) {
    if (this.closed) return;
    this.pose.resolve(kind + ":" + id, allow);
    this.show();
  }

  stop() {
    if (this.closed) return;
    this.cancelSegment();
    this.pose.stop();
    this.show();
  }

  fail(notAccepted: boolean) {
    if (this.closed) return;
    this.retire();
    this.pose.fail(notAccepted);
    this.show();
  }

  read(event: TurnFrame) {
    if (this.closed) return;
    if (document.hidden) this.leave();
    switch (event.type) {
      case "accepted":
        if (event.requestId === this.source.requestId) this.pose.accept();
        break;
      case "delta":
        if (this.off || !this.pose.canWrite || typeof event.text !== "string" || !event.text.trim()) return;
        // streamStore batches on rAF. Subscribe once at a segment boundary, not per token.
        // StreamingMessage reads this same committed snapshot synchronously. An intervening
        // tool, decision, terminal frame or unmount revokes the pending reaction.
        this.off = streamStore.subscribe(this.streamId, () => {
          this.cancelSegment();
          const live = streamStore.getSnapshot(this.streamId);
          if (this.closed || live.isComplete || !live.text.trim() || !live.blocks.length) return;
          this.pose.body(performance.now());
          this.show();
        });
        return;
      case "tool":
      case "tool_call":
      case "tool_result":
        this.cancelSegment();
        this.pose.tool(performance.now(), event.ok === false || event.status === "failed" || event.status === "error");
        this.syncApprovals();
        return;
      case "approval":
        if (!event.approval?.id) return;
        this.cancelSegment();
        this.pose.ask("hermes:" + event.approval.id);
        break;
      case "done":
        this.retire();
        this.pose.finish(event.status, event.requestId === this.source.requestId &&
          typeof event.text === "string" && Boolean(event.text.trim()), performance.now());
        break;
      case "error":
        this.fail(event.deliveryStatus === "failed_not_accepted");
        return;
      default: return;
    }
    this.show();
  }
}

export function useBotGesture() {
  const active = useRef<LiveGesture | null>(null);
  const [visual, setVisual] = useState<Visual | null>(null);
  useLayoutEffect(() => {
    const hide = () => {
      if (document.hidden) active.current?.show();
    };
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.openOverlayCount > previous.openOverlayCount) active.current?.show();
      if (state.approvals !== previous.approvals) active.current?.syncApprovals();
    });
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      unsubscribe();
      active.current?.retire();
      active.current = null;
    };
  }, []);

  function begin(source: BotTurnSource, streamId: string) {
    active.current?.retire();
    const turn = new LiveGesture(source, streamId, (next) => {
      if (active.current === next.turn) setVisual(next);
    });
    active.current = turn;
    turn.show();
    return turn;
  }
  return { begin, visual };
}
