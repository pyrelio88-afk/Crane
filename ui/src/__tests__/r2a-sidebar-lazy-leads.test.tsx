// R2a bundle budget: the sidebar's plush faces, brand icons and row menu load on demand. Own file so the lazy modules
// start unresolved here (vitest isolates files), which makes the placeholder observable.
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SidebarEntry } from "../features/sidebar/model.ts";
import { SidebarRow } from "../features/sidebar/SidebarRow.tsx";

const base = { updated: 0, pinned: false, attention: "idle" as const };
const botRow: SidebarEntry = { ...base, key: "bot:dot", kind: "bot", id: "dot", botId: "dot", title: "Synthetic Dot",
  lead: { type: "bot", face: { id: "dot", name: "Synthetic Dot", avatar: "botark:star:orange" }, presetId: "grok" } };
const codeRow: SidebarEntry = { ...base, key: "code:coder/a", kind: "code", id: "a", roleId: "coder", sessionId: "a", title: "修复登录页",
  lead: { type: "agent", brand: "claude" } };

afterEach(cleanup);

describe("sidebar leads load on demand", () => {
  it("holds the exact lead box first, then swaps in the plush face and the official icon", async () => {
    render(<div>
      <SidebarRow entry={botRow} active={false} projects={[]} actions={{}} now={0} onOpen={() => undefined} />
      <SidebarRow entry={codeRow} active={false} projects={[]} actions={{}} now={0} onOpen={() => undefined} />
    </div>);
    const holds = Array.from(document.querySelectorAll<HTMLElement>(".crane-sb-hold"));
    // Bot face 20px (round) + its 12px agent mark; Code row's 16px official icon.
    expect(holds.map((hold) => [hold.style.width, hold.style.height, hold.dataset.round ?? ""])).toEqual([
      ["20px", "20px", "true"], ["12px", "12px", ""], ["16px", "16px", ""],
    ]);
    // First import transforms the avatar engine under vitest, which can take a few seconds on a loaded runner.
    await waitFor(() => expect(document.querySelector(".crane-sb-hold")).toBeNull(), { timeout: 8000 });
    expect(document.querySelector('[data-lead="bot"]')?.firstElementChild).not.toBeNull();
    expect(document.querySelector('[data-lead="agent"]')?.firstElementChild).not.toBeNull();
  });

  it("the row menu appears on first open once its module arrives", async () => {
    render(<SidebarRow entry={codeRow} active={false} projects={[]} actions={{ rename: async () => undefined }} now={0} onOpen={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 修复登录页" }));
    expect(await screen.findByRole("menuitem", { name: "重命名" })).toBeInTheDocument();
  });
});
