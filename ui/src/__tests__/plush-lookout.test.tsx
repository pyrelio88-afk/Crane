import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setAppReduceMotion } from "../avatar/motionPrefs.ts";
import { BotAppearanceModal } from "../features/bot-appearance/BotAppearanceModal.tsx";
import { AVATAR_SHAPES } from "../lib/bot-appearance.ts";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { BotStage, announceBotRunning } from "../modes/bot/BotStage.tsx";
import { BotWelcome } from "../modes/bot/BotChatPresentation.tsx";

const calls: { node: Element; keys: Keyframe[]; cancel: ReturnType<typeof vi.fn> }[] = [];
const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
const active = () => calls.filter(call => !call.cancel.mock.calls.length);
const flush = async () => { await act(async () => { await Promise.resolve(); }); };
beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 112, 112));
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value(this: Element, keys: Keyframe[]) {
    const call = { node: this, keys, cancel: vi.fn() };
    calls.push(call);
    return call;
  } });
});
afterEach(() => {
  cleanup();
  setAppReduceMotion(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (original) Object.defineProperty(Element.prototype, "animate", original);
  else Reflect.deleteProperty(Element.prototype, "animate");
  calls.length = 0;
});

it("all original shapes look both ways, then pivot once without triggering a starter", async () => {
  const onStart = vi.fn();
  expect(AVATAR_SHAPES).toHaveLength(19);
  for (const shape of AVATAR_SHAPES) {
    const bot = { id: "plush", kind: "api", partition: "test", transport: "native", name: "小鹤",
      avatarShape: shape } as const;
    const view = (paused: boolean) => <BotWelcome bot={{ ...bot, avatarAccessories: ["glasses"] }}
      running={false} paused={paused} onStart={onStart} />;
    const { unmount, rerender } = render(view(false));
    const button = screen.getByRole("button", { name: "与 小鹤 形象互动" });
    fireEvent.click(button);
    await flush();
    const gaze = active().filter(({ node }) => !node.matches(".crane-avatar-act"));
    expect(gaze).toHaveLength(2); // profile + lid, or both eyes together + glasses
    expect(gaze[0].keys).toEqual(gaze[1].keys);
    expect(gaze[0].keys[1].transform).toMatch(/\(-/);
    expect(gaze[0].keys[3].transform).toMatch(/\(\d/);
    fireEvent.click(button);
    await flush();
    expect(gaze.every(item => item.cancel.mock.calls.length)).toBe(true);
    const body = active().find(({ node }) => node.matches(".crane-avatar-act"))!;
    expect(body.keys[2].transform).toContain("scale(.91,1.015)");
    expect(active().every(item => item.keys.at(-1)?.transform === "none")).toBe(true);
    rerender(view(true));
    expect(active()).toHaveLength(0);
    rerender(view(false));
    await flush();
    expect(active()).toHaveLength(0);
    unmount();
  }
  expect(onStart).not.toHaveBeenCalled();
});

it("preview play, switching shapes and motion preferences never replay old requests or save on a poke", async () => {
  const onSave = vi.fn();
  render(<BotAppearanceModal open onClose={vi.fn()} seed="test" botName="小鹤" currentShape="crane" onSave={onSave} />);
  const button = screen.getByRole("button", { name: "预览并互动戳一戳 Bot 造型" });
  fireEvent.click(button);
  await flush();
  expect(active().filter(t => t.node.matches(".crane-layer-head"))).toHaveLength(2);
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(document.querySelector('[data-shape-choice="heart"]')!);
  await flush();
  expect(onSave).toHaveBeenCalledOnce();
  expect(active().length).toBeGreaterThan(0);
  expect(active().every(t => t.node.closest('.crane-avatar-preview [data-shape="heart"]'))).toBe(true);
  act(() => setAppReduceMotion(true));
  expect(active()).toHaveLength(0);
  fireEvent.click(button);
  act(() => setAppReduceMotion(false));
  await flush();
  expect(active()).toHaveLength(0);
  fireEvent.click(button);
  await flush();
  expect(active().length).toBeGreaterThan(0);
  fireEvent.error(button.querySelector("image[data-avatar-bitmap]")!);
  expect(active()).toHaveLength(0);
  expect(button.querySelector('[data-avatar-material="vector"]')).not.toBeNull();
  expect(onSave).toHaveBeenCalledOnce();
});

it("the small identity avatars park while the turn owns motion, with no greeting on release", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ messages: [], models: [] }))));
  const bot = { id: "plush-test", name: "小鹤", avatarShape: "star", kind: "api", partition: "demo", transport: "native" } as const;
  const view = (running: boolean) => <>
    <BotStage bot={bot} pendingQuotes={[]} onRemoveQuote={vi.fn()} onClearQuotes={vi.fn()} />
    <BotRosterSidebar bots={[bot]} rooms={[]} presets={[]} selection={null} onSelect={vi.fn()} onRefresh={vi.fn()}
      runningBots={running ? [bot.id] : []} />
  </>;
  const { container, rerender } = render(view(false));
  await screen.findByRole("button", { name: "与 小鹤 形象互动" });
  const identities = container.querySelectorAll(".crane-bc-top .crane-avatar, .crane-bl-row-main .crane-avatar");
  expect(identities).toHaveLength(2);
  act(() => announceBotRunning(bot.id, true));
  rerender(view(true));
  for (const face of identities) {
    expect(face).toHaveAttribute("data-motion", "none");
    expect(face).not.toHaveAttribute("data-thinking", "true");
  }
  act(() => announceBotRunning(bot.id, false));
  rerender(view(false));
  await flush();
  for (const face of identities) expect(face).not.toHaveAttribute("data-poke");
});
