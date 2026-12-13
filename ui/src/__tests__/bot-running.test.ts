import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_RUNNING_EVENT, type BotRunningDetail } from "../lib/nav-slots.ts";
import { activeLocalRequest, beginBotRun, captureBotRun, receiveBotRun, resetBotRuns } from "../modes/bot/bot-running.ts";

const seen: BotRunningDetail[] = [];
const capture = (ev: Event) => seen.push((ev as CustomEvent<BotRunningDetail>).detail);
beforeEach(() => {
  window.addEventListener(BOT_RUNNING_EVENT, capture);
});
afterEach(() => {
  window.removeEventListener(BOT_RUNNING_EVENT, capture);
  resetBotRuns();
  vi.unstubAllGlobals();
  seen.length = 0;
});

it("does not let a stale read, late completion or sibling stop retire the current POST", () => {
  const oldRead = captureBotRun("east");
  const old = beginBotRun("east", "R");
  const finish = beginBotRun("east", "R");
  oldRead(false);
  old(true);
  receiveBotRun({ type: "bots_updated", botId: "east", sessionId: 3, running: false });
  expect(seen.map(f => f.running)).toEqual([true, true]);
  receiveBotRun({ type: "bots_updated", botId: "east", sessionId: "child", running: true });
  receiveBotRun({ type: "bots_updated", botId: "east", sessionId: "child", running: false });
  expect(seen.slice(-2).map(f => [f.sessionId, f.running])).toEqual([["child", true], ["child", false]]);
  expect(activeLocalRequest("east")).toBe("R");
  expect(activeLocalRequest("east", "child")).toBeUndefined();
  finish(true);
  expect(seen.at(-1)).toEqual({ botId: "east", running: false });
});

it("does not invent a completion at EOF and rechecks the disconnected derived scope on reconnect", async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response('{"running":false}'));
  vi.stubGlobal("fetch", fetch);
  beginBotRun("east", "R", "one two")(false);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(fetch.mock.calls[0][0]).toBe("/api/bots/east/deliveries?sessionId=one%20two");
  expect(seen.map(f => f.running)).toEqual([true]);
  receiveBotRun({ type: "ready" });
  await vi.waitFor(() => expect(seen.map(f => f.running)).toEqual([true, false]));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);
});

it("ignores an old reconciliation after another POST begins and forgets in-flight work on teardown", async () => {
  let reply!: (result: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { reply = resolve; })));
  beginBotRun("east", "R")(false);
  const next = beginBotRun("east", "N");
  reply(new Response('{"running":false}'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(activeLocalRequest("east")).toBe("N");
  resetBotRuns();
  next(true);
  expect(seen.map(f => f.running)).toEqual([true, true]);
  expect(activeLocalRequest("east")).toBeUndefined();
});

it("lets a ready read supersede a delayed EOF read without trusting the old result", async () => {
  const replies: ((result: Response) => void)[] = [];
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(resolve => replies.push(resolve)));
  vi.stubGlobal("fetch", fetch);
  beginBotRun("north", "first")(false);
  receiveBotRun({ type: "ready" });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
  replies[1](new Response('{"running":true}'));
  replies[0](new Response('{"running":false}'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(seen.map(f => f.running)).toEqual([true]);
  receiveBotRun({ type: "bots_updated", botId: "north", running: false });
  expect(seen.map(f => f.running)).toEqual([true, false]);
});
