import { splitMarkdownBlocks, type MarkdownBlockNode } from "./markdown-blocks.ts";

export interface StreamTurnState {
  turnId: string;
  text: string;
  reasoning: string;
  reasoningMs: number;
  reasoningStartedAt?: number;
  isComplete: boolean;
  blocks: MarkdownBlockNode[];
  tailSpanWindow: string[];
  revision: number;
}

type Listener = () => void;

const MAX_TAIL_SPANS = 24;
/** UX batch 1: idle turns (nobody subscribed, nothing pending, not streaming) kept at most; the oldest go first. */
export const MAX_RETAINED_TURNS = 300;

/**
 * FlowDown-inspired external mutable StreamStore with single-rAF batching.
 * Streaming tokens NEVER enter top-level React state; components subscribe via useSyncExternalStore.
 */
export class StreamStore {
  private turns = new Map<string, StreamTurnState>();
  private listeners = new Map<string, Set<Listener>>();
  private pendingDeltas = new Map<string, { text: string; reasoning: string; complete?: boolean }>();
  private rafHandle: number | null = null;
  private flushCallbacks = new Set<() => void>();

  getSnapshot(turnId: string): StreamTurnState {
    let st = this.turns.get(turnId);
    if (!st) {
      st = {
        turnId,
        text: "",
        reasoning: "",
        reasoningMs: 0,
        isComplete: false,
        blocks: [],
        tailSpanWindow: [],
        revision: 0,
      };
      this.turns.set(turnId, st);
      this.prune(turnId);
    }
    return st;
  }

  get retainedTurns(): number {
    return this.turns.size;
  }

  /** A dropped turn reads back as an empty placeholder, so the message falls back to its own static text. */
  private prune(keep?: string) {
    if (this.turns.size <= MAX_RETAINED_TURNS) return;
    for (const [id, st] of this.turns) {
      if (this.turns.size <= MAX_RETAINED_TURNS) break;
      if (id === keep || this.listeners.has(id) || this.pendingDeltas.has(id) || (st.revision > 0 && !st.isComplete)) continue;
      this.turns.delete(id);
    }
  }

  subscribe(turnId: string, fn: Listener): () => void {
    let set = this.listeners.get(turnId);
    if (!set) this.listeners.set(turnId, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (!set!.size) { this.listeners.delete(turnId); this.prune(); }
    };
  }

  onAfterFlush(fn: () => void): () => void {
    this.flushCallbacks.add(fn);
    return () => this.flushCallbacks.delete(fn);
  }

  seed(turnId: string, text: string, reasoning = "", isComplete = true) {
    const blocks = splitMarkdownBlocks(turnId, text, isComplete);
    this.turns.set(turnId, {
      turnId,
      text,
      reasoning,
      reasoningMs: 0,
      isComplete,
      blocks,
      tailSpanWindow: [],
      revision: (this.turns.get(turnId)?.revision ?? 0) + 1,
    });
    this.notify(turnId);
  }

  pushDelta(turnId: string, kind: "text" | "reasoning", delta: string) {
    if (!delta) return;
    const entry = this.pendingDeltas.get(turnId) ?? { text: "", reasoning: "" };
    if (kind === "text") entry.text += delta;
    else entry.reasoning += delta;
    this.pendingDeltas.set(turnId, entry);
    this.scheduleFlush();
  }

  finishTurn(turnId: string, finalText?: string, finalReasoning?: string) {
    const entry = this.pendingDeltas.get(turnId) ?? { text: "", reasoning: "" };
    entry.complete = true;
    this.pendingDeltas.set(turnId, entry);
    this.flushNow();
    if (finalText !== undefined || finalReasoning !== undefined) {
      const cur = this.getSnapshot(turnId);
      const nextText = finalText ?? cur.text;
      const nextReasoning = finalReasoning ?? cur.reasoning;
      this.turns.set(turnId, {
        ...cur,
        text: nextText,
        reasoning: nextReasoning,
        isComplete: true,
        blocks: splitMarkdownBlocks(turnId, nextText, true),
        tailSpanWindow: [],
        revision: cur.revision + 1,
      });
      this.notify(turnId);
    }
  }

  clear(turnId?: string) {
    if (turnId) {
      this.turns.delete(turnId);
      this.pendingDeltas.delete(turnId);
      this.notify(turnId);
    } else {
      this.turns.clear();
      this.pendingDeltas.clear();
    }
  }

  private scheduleFlush() {
    if (this.rafHandle !== null) return;
    if (typeof requestAnimationFrame === "function") {
      this.rafHandle = requestAnimationFrame(() => this.flushNow());
    } else {
      this.rafHandle = setTimeout(() => this.flushNow(), 16) as unknown as number;
    }
  }

  flushNow() {
    this.rafHandle = null;
    if (!this.pendingDeltas.size) return;
    const entries = [...this.pendingDeltas.entries()];
    this.pendingDeltas.clear();
    const now = Date.now();

    for (const [turnId, patch] of entries) {
      const cur = this.getSnapshot(turnId);
      const nextText = cur.text + patch.text;
      const nextReasoning = cur.reasoning + patch.reasoning;
      const isComplete = patch.complete ? true : cur.isComplete;
      const blocks = splitMarkdownBlocks(turnId, nextText, isComplete);

      let reasoningStartedAt = cur.reasoningStartedAt;
      let reasoningMs = cur.reasoningMs;
      if (patch.reasoning && !reasoningStartedAt) reasoningStartedAt = now;
      if (reasoningStartedAt && (patch.text || isComplete)) {
        reasoningMs = Math.max(reasoningMs, now - reasoningStartedAt);
      }

      // Sliding GPU fade-in token window on the active tail block; coalesce older spans into plain text
      const lastBlock = blocks[blocks.length - 1];
      let nextWindow = isComplete || !patch.text || !lastBlock || lastBlock.frozen ? [] : [...cur.tailSpanWindow, patch.text];
      if (nextWindow.length > MAX_TAIL_SPANS) {
        nextWindow = nextWindow.slice(nextWindow.length - MAX_TAIL_SPANS);
      }

      this.turns.set(turnId, {
        turnId,
        text: nextText,
        reasoning: nextReasoning,
        reasoningStartedAt,
        reasoningMs,
        isComplete,
        blocks,
        tailSpanWindow: nextWindow,
        revision: cur.revision + 1,
      });
      this.notify(turnId);
    }

    for (const cb of this.flushCallbacks) {
      try { cb(); } catch {}
    }
  }

  private notify(turnId: string) {
    const set = this.listeners.get(turnId);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(); } catch {}
    }
  }
}

export const streamStore = new StreamStore();
