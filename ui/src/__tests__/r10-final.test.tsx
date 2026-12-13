/**
 * R17.7 round 10 — final fixes: 算力舱 load states, account-bound network section, drawer focus return,
 * terminal cwd, sidebar room avatar separation, 添加 Bot layout. jsdom has no layout: the real-geometry
 * checks (添加 Bot without scrolling at 1280×800, drawer focus in a real browser) are browser probes.
 */
import React, { useRef, useState } from "react";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api.ts";
import { middleEllipsisPath } from "../lib/path-ellipsis.ts";
import { useSheet } from "../components/ui/Sheet.ts";
import { BotNetworkSection } from "../modes/bot/BotNetworkSection.tsx";
import { RoomAvatarCluster } from "../modes/bot/BotRosterSidebar.tsx";
import type { BotItem } from "../lib/types/bot.ts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const root = resolve(process.cwd(), "src");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("R17.7 round 10 · terminal status strip cwd", () => {
  it("keeps short paths whole and middle-ellipsizes long ones, keeping the root and the last segments", () => {
    expect(middleEllipsisPath("/repo")).toBe("/repo");
    const long = "/home/someone/projects/crane-material-redesign-with-a-really-long-project-name/src";
    const short = middleEllipsisPath(long);
    expect(short.length).toBeLessThanOrEqual(long.length);
    expect(short.startsWith("/…/")).toBe(true);
    expect(short.endsWith("/src")).toBe(true);
    const mid = middleEllipsisPath("/home/u/work/a/b/c/d/repo/src", 20);
    expect(mid).toBe("/…/a/b/c/d/repo/src");
    expect(mid.length).toBeLessThanOrEqual(20);
    expect(middleEllipsisPath("C:\\Users\\someone\\very\\deep\\folder\\tree\\repo", 22)).toBe("C:\\…\\folder\\tree\\repo");
  });
  it("the strip reads the terminal's own cwd (falls back to the worktree) with the full path as tooltip", () => {
    const src = read("modes/agent/AgentWorkbench.tsx");
    expect(src).toContain("termList.find((item) => item.id === termId)?.cwd || thread?.worktree?.worktreePath");
    expect(src).toMatch(/data-testid="terminal-strip-cwd" title=\{cwd\}>\{middleEllipsisPath\(cwd\)\}/);
  });
});

describe("R17.7 round 10 · Bot 算力舱 load states", async () => {
  const { BotPoolModal } = await import("../components/BotPoolModal.tsx");
  const { useAppStore } = await import("../store/app-store.ts");
  it("shows no invented counts while loading or after an error, and keeps the raw error in the card's details only", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/api/bot-accounts")) {
        await gate;
        return new Response(JSON.stringify({ error: "boom-raw-detail" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      return Response.json({ clis: [], instabox: {} });
    }));
    useAppStore.setState({ mode: "bot", botPoolOpen: true });
    render(<BotPoolModal />);
    expect(screen.getByRole("status", { name: "正在读取账号" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Bot 算力舱概况")).toBeNull();
    expect(screen.getByTestId("bot-pool")).not.toHaveTextContent("0账号");
    release();
    expect(await screen.findByText("账号列表没有读出来")).toBeInTheDocument();
    expect(screen.queryByLabelText("Bot 算力舱概况")).toBeNull();
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    // exactly one place carries the raw message: the expandable detail inside the error card
    const raw = screen.getAllByText(/boom-raw-detail/);
    expect(raw).toHaveLength(1);
    expect(raw[0].closest("details")).not.toBeNull();
    expect(screen.getByText("查看错误详情")).toBeInTheDocument();
    act(() => { useAppStore.setState({ botPoolOpen: false }); });
  });
});

describe("R17.7 round 10 · account-bound Bot network section", () => {
  const webBot: BotItem = { id: "web-a", kind: "platform", presetId: "dot", name: "GPT", transport: "webview", url: "https://chatgpt.com",
    partition: "persist:crane-bot-account-x", webNetworkMode: "system" };
  it("hides 「改为跟随默认设置」 and the global default for a Bot whose mode comes from its account, and links to 算力舱", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue({ network: { defaultMode: "system" } } as never);
    const { useAppStore } = await import("../store/app-store.ts");
    render(<BotNetworkSection bot={{ ...webBot, networkMode: "direct", webNetworkMode: "direct", webNetworkSource: "account", webNetworkAccountName: "共享号" }} onChanged={vi.fn()} />);
    await screen.findByTestId("bot-network-account-note");
    expect(screen.queryByRole("button", { name: "改为跟随默认设置" })).toBeNull();
    expect(screen.queryByText("未单独设置的 Bot")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "去算力舱修改" }));
    expect(useAppStore.getState().botPoolOpen).toBe(true);
    act(() => { useAppStore.setState({ botPoolOpen: false }); });
  });
  it("an unbound Bot keeps the reset button and the global default", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue({ network: { defaultMode: "system" } } as never);
    render(<BotNetworkSection bot={{ ...webBot, networkMode: "direct", webNetworkMode: "direct" }} onChanged={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "改为跟随默认设置" })).toBeInTheDocument();
    expect(screen.getByText("未单独设置的 Bot")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去算力舱修改" })).toBeNull();
  });
});

describe("R17.7 round 10 · modal drawer focus", () => {
  function Harness() {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLElement>(null);
    // R2b-1: the modal-drawer focus handling lives in the Sheet primitive (useSheet replaces useModalLayerGuard).
    const { sheetProps } = useSheet({ open, modalWhen: "(max-width: 760px)", panelRef: ref, triggerId: "toolbar-trigger", onClose: () => setOpen(false) });
    return <div>
      <button id="toolbar-trigger" type="button">切换右侧工作台抽屉</button>
      <button type="button" onClick={() => setOpen(true)}>Bot 详情</button>
      {open && <aside ref={ref} aria-label="详情" {...sheetProps}>
        <button type="button">刷新详情</button>
        <button type="button" onClick={() => setOpen(false)}>关闭详情</button>
      </aside>}
    </div>;
  }
  const narrow = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 760px)", media: query, addEventListener() {}, removeEventListener() {} }));
  it("moves focus into the drawer on open and returns it to the control that opened it, not the toolbar trigger", async () => {
    narrow();
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Bot 详情" });
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "刷新详情" })));
    expect(screen.getByRole("dialog", { name: "详情" })).toHaveAttribute("aria-modal", "true");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
  it("falls back to the toolbar trigger when nothing focusable opened it", async () => {
    narrow();
    render(<Harness />);
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(screen.getByRole("button", { name: "Bot 详情" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "刷新详情" })));
    fireEvent.click(screen.getByRole("button", { name: "关闭详情" }));
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("toolbar-trigger")));
  });
});

describe("R17.7 round 10 · sidebar room avatar pair", () => {
  it("marks a face that shares its neighbour's colour so CSS can separate it", () => {
    const bots = [
      { id: "a", kind: "platform", name: "A", avatarColor: "red" },
      { id: "b", kind: "platform", name: "B", avatarColor: "red" },
      { id: "c", kind: "platform", name: "C", avatarColor: "blue" },
    ] as BotItem[];
    const { container } = render(<RoomAvatarCluster members={["a", "b", "c"]} bots={bots} size={22} max={3} />);
    const faces = container.querySelectorAll(".crane-room-cluster-face");
    expect(faces[0].getAttribute("data-same-hue")).toBeNull();
    expect(faces[1].getAttribute("data-same-hue")).toBe("true");
    expect(faces[2].getAttribute("data-same-hue")).toBeNull();
    expect(read("styles/r179.css")).toMatch(/\.crane-room-cluster-face\[data-same-hue="true"\] \{ margin-left: calc\(var\(--cluster-size\) \* -0\.12\)/);
  });
  it("compares the colour each face actually paints, so members without a Bot record (seed colours) are caught too", async () => {
    const { sameAvatarHue } = await import("../lib/avatar-hue.ts");
    expect(sameAvatarHue({ seed: "x", color: "#ef4444" }, { seed: "y", color: "#e11d48" })).toBe(true);
    expect(sameAvatarHue({ seed: "x", color: "#ef4444" }, { seed: "y", color: "#2563eb" })).toBe(false);
    expect(sameAvatarHue({ seed: "x", avatar: "data:image/png;base64,AA" }, { seed: "y", color: "#ef4444" })).toBe(false);
  });
});

describe("R17.7 round 10 · 添加 Bot layout", () => {
  const roster = read("modes/bot/BotRosterSidebar.tsx");
  it("形象 comes before the Crane-role config, so a long config never pushes it behind the footer", () => {
    // R1-10: the old `crane-form-label` div no longer exists (indexOf -1 made this pass vacuously); check the real 形象 entry.
    const avatarEntry = roster.indexOf("<span>Bot 形象</span>");
    expect(avatarEntry).toBeGreaterThanOrEqual(0);
    expect(avatarEntry).toBeLessThan(roster.indexOf('data-testid="crane-role-compute-config"'));
  });
  it("Crane-role config is two columns at dialog width, host details span both, VPS fields share one row", () => {
    const css = read("styles/r179.css");
    expect(css).toMatch(/\.crane-role-config \{ grid-template-columns: minmax\(0, 1\.5fr\) minmax\(0, 1fr\)/);
    expect(css).toMatch(/\.crane-role-config-wide \{ grid-column: 1 \/ -1; \}/);
    expect(css).toMatch(/\.crane-vps-grid \{ grid-template-columns: minmax\(0, 1\.5fr\) 64px/);
    expect(roster).toContain('className="crane-host-cmd"');
  });
});
