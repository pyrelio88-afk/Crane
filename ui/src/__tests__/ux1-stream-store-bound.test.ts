import { describe, expect, it } from "vitest";
import { MAX_RETAINED_TURNS, StreamStore } from "../stream/stream-store.ts";

// UX batch 1 · 长会话内存有上限：StreamStore 不再为看过的每一条消息永久保留一份状态。
describe("StreamStore keeps a bounded number of idle turns", () => {
  it("drops the oldest idle placeholders once past the cap", () => {
    const store = new StreamStore();
    for (let i = 0; i < MAX_RETAINED_TURNS * 3; i++) store.getSnapshot(`history-${i}`);
    expect(store.retainedTurns).toBeLessThanOrEqual(MAX_RETAINED_TURNS);
    // The newest one is still there and stable between reads.
    const last = `history-${MAX_RETAINED_TURNS * 3 - 1}`;
    expect(store.getSnapshot(last)).toBe(store.getSnapshot(last));
  });

  it("never drops a turn someone is subscribed to, or one still streaming", () => {
    const store = new StreamStore();
    store.seed("watched", "已完成的回复", "", true);
    const unsubscribe = store.subscribe("watched", () => {});
    const watched = store.getSnapshot("watched");
    store.seed("live", "正在输出", "", false);
    for (let i = 0; i < MAX_RETAINED_TURNS * 3; i++) store.getSnapshot(`history-${i}`);
    expect(store.getSnapshot("watched")).toBe(watched);
    expect(store.getSnapshot("live").text).toBe("正在输出");
    expect(store.getSnapshot("live").isComplete).toBe(false);
    unsubscribe();
  });

  it("drops an idle finished turn only after its last subscriber left", () => {
    const store = new StreamStore();
    store.seed("done", "回复", "", true);
    const unsubscribe = store.subscribe("done", () => {});
    for (let i = 0; i < MAX_RETAINED_TURNS * 2; i++) store.getSnapshot(`history-${i}`);
    expect(store.getSnapshot("done").revision).toBeGreaterThan(0);
    unsubscribe();
    for (let i = 0; i < MAX_RETAINED_TURNS * 2; i++) store.getSnapshot(`more-${i}`);
    expect(store.retainedTurns).toBeLessThanOrEqual(MAX_RETAINED_TURNS);
    expect(store.getSnapshot("done").revision).toBe(0);
  });
});
