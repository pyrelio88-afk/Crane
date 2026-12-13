import { botApprovalSessionId } from "../../lib/bot-approval.ts";
import type { PendingApprovalItem } from "../../store/app-store.ts";

export type TurnFrame = {
  type: string; requestId?: string; sessionId?: string; botId?: string; runId?: string;
  call?: { id?: string }; callId?: string; approval?: { id?: string; runId?: string };
  text?: unknown; status?: string; deliveryStatus?: string; ok?: boolean;
};

/**
 * The /chat POST owns its untagged deltas. An explicit conflicting identifier never belongs
 * to it. Receipt replay has only a done; a Hermes default session can first bind at accepted.
 * This check is independent of animation state and presentation preferences.
 */
export class BotTurnSource {
  readonly botId: string;
  readonly requestId: string;
  private sessionId?: string;
  private runId?: string;
  private accepted = false;
  private closed = false;
  private calls = new Set<string>();
  private approvals = new Set<string>();

  constructor(botId: string, sessionId: string | undefined, requestId: string) {
    this.botId = botId;
    this.sessionId = sessionId;
    this.requestId = requestId;
  }

  receive(event: TurnFrame) {
    if (this.closed || !event || typeof event.type !== "string") return false;
    if (event.botId != null && event.botId !== this.botId) return false;
    if (event.requestId != null && event.requestId !== this.requestId) return false;
    const binding = event.type === "accepted" && !this.accepted && event.requestId === this.requestId;
    if (event.sessionId != null && event.sessionId !== this.sessionId && !(binding && !this.sessionId)) return false;
    if (event.type === "run_id") {
      if (!this.accepted || event.requestId !== this.requestId || !event.runId) return false;
      this.runId ??= event.runId;
    }
    if (event.runId != null && event.runId !== this.runId) return false;
    if (binding) {
      this.accepted = true;
      this.sessionId ??= event.sessionId;
    }
    if (event.type === "approval" && event.approval?.id) {
      const { id, runId } = event.approval;
      if ((runId != null && runId !== this.runId) || this.approvals.has(id)) return false;
      this.approvals.add(id);
    }
    if (event.type === "tool_call" && event.call?.id) this.calls.add(event.call.id);
    if (event.type === "tool_result" && event.callId && !this.calls.delete(event.callId)) return false;
    if (event.type === "done" || event.type === "error") this.closed = true;
    return true;
  }

  // Native Bot approval IDs are *not* delivery IDs. Bind through the actual streamed call,
  // Bot and normalized session-log key (src/bot-turn.ts), never just the global queue length.
  ownsApproval(item: PendingApprovalItem) {
    const sid = botApprovalSessionId(this.botId, this.sessionId);
    return !this.closed && item.botId === this.botId && item.sessionId === sid && this.calls.has(item.call?.id);
  }
}
