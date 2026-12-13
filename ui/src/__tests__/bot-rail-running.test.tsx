import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BotItem } from "../lib/types/bot.ts";
import { BotRosterRail } from "../modes/bot/BotRosterSidebar.tsx";

afterEach(cleanup);

it("the collapsed rail tracks each running Bot without moving focus, selection or the avatar", () => {
  const bots: BotItem[] = [
    { id: "b", name: "画稿", kind: "api", transport: "native", partition: "demo-b", pinned: true },
    { id: "b2", name: "审稿", kind: "api", transport: "native", partition: "demo-b2" },
  ];
  const onSelect = vi.fn();
  const rail = (runningBots: string[]) => <BotRosterRail bots={bots} rooms={[]} runningBots={runningBots}
    selection={{ kind: "bot", id: "b" }} onSelect={onSelect} />;
  const { rerender } = render(rail([]));
  const first = screen.getByRole("button", { name: "画稿" });
  const second = screen.getByRole("button", { name: "审稿" });
  second.focus();
  const check = (button: HTMLElement, name: string, running: boolean) => {
    const label = running ? name + " · 进行中" : name;
    expect(button).toHaveAccessibleName(label);
    expect(button).toHaveAttribute("title", label);
    const marks = button.querySelectorAll('[data-attention="running"]');
    expect(marks).toHaveLength(running ? 1 : 0);
    if (running) expect(marks[0]).toHaveAttribute("aria-hidden", "true");
    const face = button.querySelector(".crane-avatar");
    expect(face).toHaveAttribute("data-motion", "none");
    expect(face).not.toHaveAttribute("data-thinking", "true");
  };
  for (const ids of [["b2"], ["b", "b2"], ["b"], []]) {
    rerender(rail(ids));
    check(first, "画稿", ids.includes("b"));
    check(second, "审稿", ids.includes("b2"));
    expect(first).toHaveAttribute("aria-current", "page");
    expect(first.querySelector(".crane-bot-rail-pin")).not.toBeNull();
    expect(second).not.toHaveAttribute("aria-current");
    expect(second).toHaveFocus();
  }
  expect(onSelect).not.toHaveBeenCalled();
  rerender(rail(["b2"]));
  fireEvent.click(second);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith({ kind: "bot", id: "b2" });
});
