import { describe, expect, it } from "vitest";
import { TurnPose, welcome } from "../avatar/turnPose.ts";
import { BotTurnSource } from "../modes/bot/bot-turn-source.ts";
import type { PendingApprovalItem } from "../store/app-store.ts";

describe("Bot turn identity", () => {
  it("checks the request, Bot, and child independently and binds a default only on matching accepted", () => {
    const main = new BotTurnSource("b", undefined, "r");
    const child = new BotTurnSource("b", "child", "r");
    expect(main.receive({ type: "accepted", sessionId: "x" })).toBe(false);
    expect(main.receive({ type: "accepted", sessionId: "x", requestId: "old" })).toBe(false);
    expect(main.receive({ type: "accepted", sessionId: "x", requestId: "r" })).toBe(true);
    expect(main.receive({ type: "delta", sessionId: "child" })).toBe(false);
    expect(main.receive({ type: "done", botId: "other" })).toBe(false);
    expect(child.receive({ type: "accepted", sessionId: "x", requestId: "r" })).toBe(false);
    expect(child.receive({ type: "delta", requestId: "other" })).toBe(false);
    expect(child.receive({ type: "done", sessionId: "child", requestId: "r" })).toBe(true);
    expect(child.receive({ type: "delta" })).toBe(false);
    expect(main.receive({ type: "delta" })).toBe(true);
  });

  it("cannot reopen an earlier POST when retry uses the same delivery id", () => {
    const original = new BotTurnSource("b", undefined, "r");
    const retry = new BotTurnSource("b", undefined, "r");
    expect(original.receive({ type: "error", requestId: "r" })).toBe(true);
    const accepted = { type: "accepted", requestId: "r" };
    expect(original.receive(accepted)).toBe(false);
    expect(retry.receive(accepted)).toBe(true);
  });

  it("ignores wrong runs, duplicate Hermes approvals, and stale native calls", () => {
    const source = new BotTurnSource("b", "child", "r");
    source.receive({ type: "accepted", requestId: "r" });
    source.receive({ type: "run_id", runId: "correct", requestId: "r" });
    expect(source.receive({ type: "run_id", runId: "wrong", requestId: "r" })).toBe(false);
    expect(source.receive({ type: "approval", approval: { id: "A", runId: "wrong" } })).toBe(false);
    const right = { type: "approval", approval: { id: "A", runId: "correct" } };
    expect(source.receive(right)).toBe(true);
    expect(source.receive(right)).toBe(false);
    source.receive({ type: "tool_call", call: { id: "C" } });
    const item: PendingApprovalItem = { requestId: "Q", botId: "b", roleId: "bot-b", sessionId: "child",
      call: { id: "C", name: "demo", args: {} }, risk: "read", reason: "test" };
    expect(source.ownsApproval({ ...item, sessionId: "bot-b" })).toBe(false);
    expect(source.ownsApproval({ ...item, botId: "other" })).toBe(false);
    expect(source.ownsApproval({ ...item, call: { ...item.call, id: "D" } })).toBe(false);
    expect(source.ownsApproval(item)).toBe(true);
    source.receive({ type: "tool_result", callId: "C" });
    expect(source.ownsApproval(item)).toBe(false);
  });
});

describe("Bot body language", () => {
  it("keeps stable identity across 1200 tokens, and uses a neutral return to rest only for a long confirmed reply", () => {
    expect(welcome(0).cue).toBe("none");
    expect(welcome(1).cue).toBe("attention");
    const t = new TurnPose();
    expect(t.view.phase).toBe("sending");
    t.accept();
    expect(t.view.cue).toBe("takeoff");
    t.body(100);
    const first = t.view;
    expect(first.cue).toBe("write");
    for (let i = 1; i <= 1200; i++) t.body(100 + 50 * i);
    expect(t.view).toBe(first);
    t.finish("done", true, 60200);
    expect(t.view).toMatchObject({ phase: "end", cue: "settle" });
    const final = t.view;
    t.body(60300);
    t.accept();
    expect(t.view).toBe(final);
  });

  it("holds for every pending approval, then waits without animating an approval acknowledgement", () => {
    const t = new TurnPose();
    t.accept();
    t.ask("A"); t.ask("B");
    const decision = t.view;
    expect(decision).toMatchObject({ phase: "decision", cue: "none" });
    t.resolve("wrong", true); t.resolve("A", true); t.ask("A"); t.body(200); t.tool(300);
    expect(t.view).toBe(decision);
    t.resolve("B", true);
    expect(t.view).toMatchObject({ phase: "resuming", cue: "none" });
    t.body(400);
    expect(t.view.cue).toBe("write");
    t.tool(450);
    expect(t.view).toMatchObject({ phase: "tool", cue: "none" });
    t.body(520);
    expect(t.view.cue).toBe("none");
    t.tool(1600);
    expect(t.view.cue).toBe("focus");
  });

  it.each(["denied", "stopping", "stopped", "limit", "unconfirmed", "failed", "uncertain", "replay",
    "parked", "quick", "pending", "toolFailure", "noBody", "unknown"])("never settles after %s", (kind) => {
    const t = new TurnPose();
    if (kind !== "replay") {
      t.accept();
      if (kind !== "noBody") t.body(100);
    }
    if (kind === "pending" || kind === "denied") t.ask("A");
    if (kind === "denied") t.resolve("A", false);
    if (kind === "parked") t.park();
    if (kind === "toolFailure") t.tool(900, true);
    if (kind === "stopping") t.stop();
    if (kind === "failed" || kind === "uncertain") t.fail(kind === "failed");
    if (["denied", "parked", "toolFailure", "pending", "stopping"].includes(kind)) t.body(1600);
    t.finish(kind === "stopped" ? "cancelled" : kind === "limit" ? "limit" : kind === "unknown" ? undefined : "done",
      kind !== "unconfirmed", kind === "quick" ? 619 : 3000);
    expect(t.view.cue).toBe("none");
    if (["denied", "stopped", "limit", "failed", "uncertain"].includes(kind)) expect(t.view.phase).toBe(kind);
  });
});
