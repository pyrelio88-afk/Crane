import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  AVATAR_GEOMETRY, CraneAvatarStack, CraneBotAvatar, avatarPointerSubscribers, eyeColorFor, gazeToward, roundedPolygon,
} from "../components/CraneBotAvatar.tsx";
import { AVATAR_SHAPES } from "../lib/bot-appearance.ts";
import { demoInspector, platformInspector, resetDemoEnvironmentCache, resolvePlatformTab } from "../modes/bot/inspector-model.ts";
import { InspectorSection, QuotaBar } from "../modes/bot/InspectorSection.tsx";
import { BotWorkbench } from "../modes/bot/BotWorkbench.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { ProjectSidebar } from "../modes/agent/ProjectSidebar.tsx";
import { BranchToolbar, CodeSidePanel, GitActionsControl, changeTotals, reorderCards, tabOps, type TabState } from "../modes/agent/CodeChrome.tsx";
import { useAppStore } from "../store/app-store.ts";

const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

beforeEach(() => {
  localStorage.clear();
  resetDemoEnvironmentCache(null);
  useAppStore.setState({ mode: "bot", workbenchOpen: true, approvals: [] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).matchMedia;
});

/* ------------------------------------------------------------------ avatar */

describe("R17.6 CraneBotAvatar (own SVG + CSS/rAF)", () => {
  it("has its own geometry for every shape id the user can pick, as closed paths", () => {
    for (const id of AVATAR_SHAPES) expect(AVATAR_GEOMETRY[id], id).toBeTruthy();
    const d = roundedPolygon([[0, 0], [100, 0], [100, 100], [0, 100]], 10);
    expect(d.startsWith("M")).toBe(true);
    expect(d.endsWith("Z")).toBe(true);
    expect(d.match(/Q/g)).toHaveLength(4);
  });

  it("gives different bots different shapes and colours, with dark eyes on bright bodies", () => {
    const { container } = render(<>
      <CraneBotAvatar seed="a" shape="blob" color="green" />
      <CraneBotAvatar seed="b" shape="pebble" color="orange" />
      <CraneBotAvatar seed="c" shape="star" color="magenta" />
    </>);
    const faces = [...container.querySelectorAll(".crane-avatar")];
    expect(faces.map((f) => f.getAttribute("data-shape"))).toEqual(["blob", "pebble", "star"]);
    expect(new Set(faces.map((f) => f.getAttribute("data-color"))).size).toBe(3);
    // av4: each avatar is layered (body svg + unfiltered rig svgs); one body svg per avatar.
    expect(container.querySelectorAll("svg.crane-avatar-svg")).toHaveLength(3);
    expect(eyeColorFor("#00c871")).toBe("#121212");
    expect(eyeColorFor("#000000")).toBe("#ffffff");
  });

  it("shows a status dot and uses the Bot's face as the thinking indicator", () => {
    const { container } = render(<CraneBotAvatar seed="x" avatar="crane:hexagon:cyan" status="busy" thinking size={40} label="测试 Bot 的形象" />);
    const face = container.querySelector(".crane-avatar")!;
    expect(face.getAttribute("data-shape")).toBe("hexagon");
    expect(face.getAttribute("data-color")).toBe("cyan");
    expect(face.getAttribute("data-thinking")).toBe("true");
    expect(container.querySelector('.crane-avatar-status[data-state="busy"]')).not.toBeNull();
    expect(face.querySelectorAll(".crane-avatar-eyes [data-avatar-eye]")).toHaveLength(2);
    expect(container.querySelector(".crane-avatar-think")).toBeNull();
    expect(screen.getByRole("img", { name: "测试 Bot 的形象" })).toBe(face);
  });

  it("blinks on its own every few seconds", () => {
    // av4: blinks come from the shared rAF engine with a per-bot seeded interval, so we watch for one.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "Date", "performance"] });
    const { container } = render(<CraneBotAvatar seed="blink" follow={false} />);
    const face = container.querySelector(".crane-avatar")!;
    expect(face.hasAttribute("data-blink")).toBe(false);
    let seen = 0;
    for (let k = 0; k < 12_000 / 16; k++) { act(() => { vi.advanceTimersByTime(16); }); if (face.getAttribute("data-blink") === "true") seen++; }
    expect(seen).toBeGreaterThan(0);
    expect(seen).toBeLessThan(40);
    act(() => { vi.advanceTimersByTime(300); });
    expect(face.hasAttribute("data-blink")).toBe(false); // the eyes reopen
  });

  it("returns the rig to its rest pose when it goes still mid-blink", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "Date", "performance"] });
    const { container, rerender } = render(<CraneBotAvatar seed="blink" follow={false} />);
    const face = container.querySelector(".crane-avatar")!;
    for (let k = 0; k < 12_000 / 16 && face.getAttribute("data-blink") !== "true"; k++) act(() => { vi.advanceTimersByTime(16); });
    expect(face.getAttribute("data-blink")).toBe("true");
    expect(face.querySelector(".crane-avatar-lid")!.hasAttribute("transform")).toBe(true);
    rerender(<CraneBotAvatar seed="blink" follow={false} still />);
    expect(face.hasAttribute("data-blink")).toBe(false);
    expect(face.querySelectorAll(".crane-avatar-lid[transform], .crane-avatar-pupil[transform]")).toHaveLength(0);
    expect((face.querySelector(".crane-avatar-wrap") as HTMLElement).style.transform).toBe("");
  });

  // 动画迭代 (iter-1203, user spec): reduced motion is a fully still frame now — no blink either (was: blinks kept).
  it("under prefers-reduced-motion it never blinks, moves the body, plays an idle action, follows the pointer or pokes", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "Date", "performance"] });
    (window as any).matchMedia = (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener: () => {}, removeEventListener: () => {} });
    const before = avatarPointerSubscribers();
    const { container } = render(<CraneBotAvatar seed="still" follow="global" poke={1} />);
    const face = container.querySelector(".crane-avatar")!;
    const wrap = face.querySelector(".crane-avatar-wrap") as HTMLElement;
    expect(face.getAttribute("data-static")).toBe("true");
    expect(face.getAttribute("data-motion")).toBe("none");
    let blinks = 0, was = false;
    for (let k = 0; k < 20_000 / 16; k++) {
      act(() => { vi.advanceTimersByTime(16); });
      const on = face.getAttribute("data-blink") === "true";
      if (on && !was) blinks++;
      was = on;
      expect(wrap.style.transform).toBe("");
      expect(face.hasAttribute("data-idle-act")).toBe(false);
    }
    expect(blinks).toBe(0);
    for (const lid of face.querySelectorAll(".crane-avatar-lid")) expect(lid.getAttribute("transform")).toBeNull();
    expect(face.querySelectorAll(".crane-avatar-wing-flap[transform], .crane-avatar-idle-trim[transform]")).toHaveLength(0);
    expect(face.hasAttribute("data-poke")).toBe(false);
    expect(avatarPointerSubscribers()).toBe(before);
  });

  it("follows the pointer through one shared listener that is released on unmount", () => {
    const before = avatarPointerSubscribers();
    const { unmount } = render(<><CraneBotAvatar seed="p1" follow="global" /><CraneBotAvatar seed="p2" follow="near" /></>);
    expect(avatarPointerSubscribers()).toBe(before + 2);
    unmount();
    expect(avatarPointerSubscribers()).toBe(before);
    expect(gazeToward({ left: 0, top: 0, width: 40, height: 40 }, 1000, -1000)).toEqual([1, -1]);
    expect(gazeToward({ left: 0, top: 0, width: 40, height: 40 }, 20, 20)).toEqual([0, 0]);
  });

  it("stacks room members and counts the rest", () => {
    const { container } = render(<CraneAvatarStack members={["a", "b", "c", "d"]} resolve={() => undefined} max={3} />);
    expect(container.querySelectorAll(".crane-avatar-stack-face")).toHaveLength(3);
    expect(container.querySelector(".crane-avatar-stack-more")?.textContent).toBe("+1");
  });
});

/* ------------------------------------------------------------------ bot right pane */

describe("R17.6 Bot inspector model", () => {
  it("tabs depend on the platform and only map to real Crane content", () => {
    expect(platformInspector("hark").tabs.map((t) => t.label)).toEqual(["概览", "网页", "资料库", "设备"]);
    expect(platformInspector("grok").tabs.map((t) => t.label)).toEqual(["概览", "网页", "资料库", "协作"]);
    expect(platformInspector("dot").tabs.map((t) => t.label)).toEqual(["概览", "网页", "资料库"]);
    expect(platformInspector("hermes").tabs.map((t) => t.id)).toEqual(["overview", "computer", "library"]);
    expect(platformInspector("hermes", { hermesSessions: true }).tabs.map((t) => t.id)).toEqual(["overview", "sessions", "computer", "library"]);
    expect(platformInspector(undefined).tabs.map((t) => t.label)).toEqual(["概览", "资料库", "智能体"]);
    expect(resolvePlatformTab(platformInspector("dot"), "devices")).toBe("overview");
    const demo = demoInspector("Grok");
    expect(demo.plan.bars).toHaveLength(2);
    expect(demo.suggestions.length).toBeGreaterThan(0);
  });

  it("Section collapses, remembers its state and marks demo content", () => {
    const { unmount } = render(<InspectorSection id="t" title="审批" count={2} demo><p>内容</p></InspectorSection>);
    expect(screen.getByText("演示数据")).toBeInTheDocument();
    expect(screen.getByText("内容")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /审批/ }));
    expect(screen.queryByText("内容")).toBeNull();
    unmount();
    render(<InspectorSection id="t" title="审批"><p>内容</p></InspectorSection>);
    expect(screen.queryByText("内容")).toBeNull();
    render(<QuotaBar label="今日额度" used={2} limit={8} unit="M" />);
    expect(screen.getByRole("progressbar", { name: "今日额度" })).toHaveAttribute("aria-valuenow", "2");
  });

  it("overview stacks the BotArk sections; plan & suggestions appear only with the demo environment and are tagged", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("demo-environment") ? ok({ demo: true }) : url.includes("bot-accounts") ? ok({ accounts: [], platforms: [], summary: {} }) : ok({})));
    render(<BotWorkbench activeBot={{ id: "g", name: "Grok", kind: "platform", presetId: "grok", transport: "webview", url: "https://grok.com", partition: "p" } as any}
      activeRoom={null} mounts={[]} onMountsChanged={() => {}} onBotsChanged={() => {}} onQuoteToChat={() => {}} />);
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["概览", "网页", "资料库", "协作"]);
    for (const title of ["账号", "审批", "会话与控制"]) expect(screen.getByRole("region", { name: title })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "群聊" })).not.toBeInTheDocument();
    expect(screen.getByText("没有待处理的审批")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("region", { name: "套餐与额度" })).toBeInTheDocument());
    expect(within(screen.getByRole("region", { name: "套餐与额度" })).getByText("演示数据")).toBeInTheDocument();
    expect(screen.getAllByRole("progressbar").length).toBeGreaterThanOrEqual(2);
    const suggestions = screen.getByRole("region", { name: "智能建议" });
    fireEvent.click(within(suggestions).getAllByRole("button", { name: "忽略" })[0]);
    expect(within(suggestions).getAllByRole("button", { name: "忽略" })).toHaveLength(1);
  });

  it("without the demo environment there is no invented plan, task or suggestion content", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("demo-environment") ? ok({ demo: false }) : url.includes("bot-accounts") ? ok({ accounts: [], platforms: [], summary: {} }) : ok({})));
    render(<BotWorkbench activeBot={{ id: "g", name: "Grok", kind: "platform", presetId: "grok", transport: "webview", url: "https://grok.com", partition: "p" } as any}
      activeRoom={null} mounts={[]} onMountsChanged={() => {}} onBotsChanged={() => {}} onQuoteToChat={() => {}} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("region", { name: "套餐与额度" })).toBeNull();
    expect(screen.queryByRole("region", { name: "智能建议" })).toBeNull();
    expect(screen.queryByText("演示数据")).toBeNull();
  });

  it("room inspector lists members and switches scheduling mode through the rooms API", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, init }); return url.endsWith("/api/roles") ? ok([{ id: "coder", name: "码匠" }, { id: "writer", name: "笔者" }, { id: "scholar", name: "学者" }]) : ok({}); }));
    const onChanged = vi.fn();
    render(<BotWorkbench activeBot={null} activeRoom={{ id: "r1", title: "发布会", members: ["coder", "writer"], created: 1, mode: "manual" }}
      mounts={[]} onMountsChanged={() => {}} onBotsChanged={onChanged} onQuoteToChat={() => {}} />);
    const members = screen.getByRole("region", { name: "成员" });
    await waitFor(() => expect(within(members).getByText("码匠")).toBeInTheDocument());
    const modes = screen.getByRole("radiogroup", { name: "房间接力方式" });
    expect(within(modes).getByRole("radio", { name: "手动 @" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(modes).getByRole("radio", { name: "自动接力" }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/rooms/r1") && c.init?.method === "PATCH" && String(c.init.body).includes('"auto"'))).toBe(true));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
});

/* ------------------------------------------------------------------ bot centre */

describe("R17.6 Bot centre: native view ⇄ conversation view", () => {
  const bot = { id: "hark-x", kind: "platform", presetId: "hark", name: "Hark · 研究", url: "https://app.hark.com", transport: "webview", partition: "persist:hark-x" } as any;

  it("keeps the bot identity and actions in one row; the switch remembers the view per bot", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ messages: [], models: [] })));
    const { unmount } = render(<BotStage bot={bot} pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} />);
    const top = screen.getByRole("toolbar", { name: "Bot 顶栏" });
    expect(within(top).queryByRole("button", { name: /主会话/ })).toBeNull();
    expect(within(top).getByRole("heading", { name: "Hark · 研究" })).toBeInTheDocument();
    expect(within(top).getByRole("button", { name: "更多 Bot 操作" })).toBeInTheDocument();
    expect(within(top).queryByRole("button", { name: "Bot 详情" })).toBeNull();
    const views = screen.getByRole("radiogroup", { name: "原生视图与对话视图" });
    expect(within(views).getByRole("radio", { name: /对话视图/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(views).getByRole("radio", { name: /原生页面/ }));
    expect(screen.getByTestId("native-view-placeholder")).toHaveTextContent("原生网页需在桌面版打开");
    expect(screen.getByRole("link", { name: "在系统浏览器打开 Hark · 研究" })).toHaveAttribute("href", "https://app.hark.com/");
    unmount();
    render(<BotStage bot={bot} pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} />);
    expect(screen.getByTestId("native-view-placeholder")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "对话视图" }));
    expect(screen.queryByTestId("native-view-placeholder")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Bot 消息" })).toBeInTheDocument();
  });

  it("a bot without a platform page only offers the conversation view", () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ messages: [], models: [] })));
    render(<BotStage bot={{ id: "n", kind: "platform", name: "本机", transport: "native", partition: "p" } as any} pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} />);
    expect(screen.queryByRole("radiogroup", { name: "原生视图与对话视图" })).toBeNull();
    expect(screen.queryByRole("group", { name: "视图" })).toBeNull();
  });
});

/* ------------------------------------------------------------------ bot left */

describe("R17.6 Bot left pane", () => {
  // iter-1203 群聊并入项目: the standalone list no longer carries a 群聊 list (nor 新建房间); rooms are project sessions.
  it("BotArk structure: round header buttons, pinned rows first, group rows with previews, group bar, no 群聊 list, footer", () => {
    render(<BotRosterSidebar
      bots={[
        { id: "a", kind: "platform", name: "Grok", transport: "native", partition: "p", pinned: true },
        { id: "b", kind: "platform", name: "Muse", transport: "native", partition: "p", group: "工程", lastActivity: "设计稿已更新", lastActivityAt: Date.now() - 60_000 },
      ] as any}
      presets={[]} rooms={[{ id: "r", title: "发布会", members: ["a", "b"], created: 1, last: { id: 1, text: "首屏方案定了", from: "b", ts: Date.now() - 120_000 } }]}
      runningBots={["b"]}
      selection={{ kind: "bot", id: "a" }} onSelect={() => {}} onRefresh={() => {}} />);
    expect(screen.queryByRole("button", { name: "收起 Bot 列表" })).toBeNull();
    for (const name of ["搜索", "添加 Bot", "新建分组", "配置分组", "手机同步"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建房间" })).toBeNull();
    // RB2b U2: no pinned tiles; the pinned Bot is a compact row sorted first with a tiny pin mark.
    expect(document.querySelector(".crane-bot-tile")).toBeNull();
    expect(document.querySelector('.crane-bl-roster-row[data-pinned="true"] [aria-label="已置顶"]')).not.toBeNull();
    const group = screen.getByRole("region", { name: "工程" });
    // running shows a small dot, not a status subtitle; the last line stays.
    expect(within(group).queryByText("正在回复…")).toBeNull();
    expect(within(group).getByText("设计稿已更新")).toBeInTheDocument();
    expect(group.querySelector('.crane-bl-dot[data-attention="running"]')).not.toBeNull();
    // The turn owns the animation. The roster names the busy Bot and keeps its small avatar still.
    const busy = within(group).getByRole("button", { name: /Muse.*进行中/ });
    expect(within(busy).getByRole("img", { name: "进行中" })).toHaveAttribute("data-attention", "running");
    const face = busy.querySelector(".crane-avatar");
    expect(face).toHaveAttribute("data-motion", "none");
    expect(face).toHaveAttribute("data-thinking", "false");
    expect(screen.queryByRole("region", { name: "群聊" })).toBeNull();
    expect(screen.queryByText(/首屏方案定了/)).toBeNull();
    expect(screen.queryByRole("searchbox", { name: "搜索 Bot" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    expect(screen.getByRole("searchbox", { name: "搜索 Bot" })).toBeInTheDocument();
    expect(document.querySelector(".crane-nav-foot")).toHaveTextContent("设置与账号");
  });
});

/* ------------------------------------------------------------------ code left */

describe("R17.6 Code session sidebar", () => {
  const base = {
    projects: [{ id: "p1", name: "网关", color: "#2563eb", monogram: "网", primaryRepo: "/r", repos: ["/r"], scripts: [] }],
    roles: [{ id: "c", name: "码匠" }], activeThreadKey: null, hasClosedThreads: false,
    onSelectThread: () => {}, onCloseThread: () => {}, onRestoreClosedThread: () => {}, onTogglePin: () => {}, onSnoozeThread: () => {},
    onCreateThread: async () => {}, onProjectCreated: () => {}, onRunScript: () => {},
  };
  const threads = [
    { key: "c/a", roleId: "c", sessionId: "a", title: "部署", updated: Date.now(), running: true, projectId: "p1",
      worktree: { threadKey: "c/a", projectId: "p1", repoPath: "/r", worktreePath: "/w", branch: "feat/retry", baseBranch: "main", mode: "worktree", createdAt: 1 } },
    { key: "c/b", roleId: "c", sessionId: "b", title: "失败的构建", updated: Date.now() - 1000, running: false, failed: true, projectId: "p1" },
    { key: "c/c", roleId: "c", sessionId: "c", title: "写文档", updated: Date.now() - 2000, running: false, projectId: "p1" },
  ] as any;

  beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => ok({ prs: [] }))));

  it("rows carry status, worktree branch chips and unsent-draft markers; archive replaces close", () => {
    localStorage.setItem("crane_code_draft:c/c", JSON.stringify("还没发出去的话"));
    const onClose = vi.fn();
    render(<ProjectSidebar {...base} threads={threads} onCloseThread={onClose} />);
    const deploy = document.querySelector('[data-thread-key="c/a"]')!;
    expect(deploy.querySelector('.crane-sr-chip[data-kind="branch"]')?.textContent).toContain("feat/retry");
    expect(document.querySelector('[data-thread-key="c/b"] .crane-sr-status[data-attention="error"]')).not.toBeNull();
    expect(document.querySelector('[data-thread-key="c/c"] .crane-sr-draft')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "归档 写文档" }));
    expect(onClose).toHaveBeenCalledWith("c/c");
  });

  it("filters by status and environment, and the filter persists", () => {
    const { unmount } = render(<ProjectSidebar {...base} threads={threads} />);
    fireEvent.click(screen.getByRole("button", { name: "筛选与分组" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "环境" })).getByRole("radio", { name: "Worktree" }));
    expect(screen.getByText("部署")).toBeInTheDocument();
    expect(screen.queryByText("写文档")).toBeNull();
    expect(within(screen.getByRole("radiogroup", { name: "环境" })).getByRole("radio", { name: "云端" })).toBeDisabled();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "环境" })).getByRole("radio", { name: "全部" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "状态" })).getByRole("radio", { name: "失败" }));
    expect(screen.getByText("失败的构建")).toBeInTheDocument();
    expect(screen.queryByText("部署")).toBeNull();
    unmount();
    render(<ProjectSidebar {...base} threads={threads} />);
    expect(screen.queryByText("部署")).toBeNull();
    expect(screen.getByRole("button", { name: "清除状态筛选：失败" })).toBeInTheDocument();
  });

  it("「已归档」 lists archived sessions and can bring one back", () => {
    const onUnarchive = vi.fn();
    render(<ProjectSidebar {...base} threads={threads} archivedThreads={[{ key: "c/z", roleId: "c", sessionId: "z", title: "旧会话", updated: 1, running: false }] as any}
      onUnarchiveThread={onUnarchive} />);
    expect(screen.queryByText("旧会话")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /已归档/ }));
    expect(screen.getByText("旧会话")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消归档 旧会话" }));
    expect(onUnarchive).toHaveBeenCalledWith("c/z");
  });
});

/* ------------------------------------------------------------------ code right + top bar */

describe("R17.6 Code right pane and top bar", () => {
  it("tab operations behave like browser tabs", () => {
    let n = 0;
    const id = () => `n${++n}`;
    let s: TabState = { tabs: [{ id: "d", kind: "diff" }], active: "details" };
    s = tabOps.open(s, "terminal", id);
    expect(s.active).toBe("n1");
    s = tabOps.open(s, "diff", id);
    expect(s.active).toBe("d");
    s = tabOps.duplicate(s, "d", id);
    expect(s.tabs.map((t) => t.id)).toEqual(["d", "n2", "n1"]);
    expect(s.tabs[1].label).toBe("Diff 副本");
    expect(tabOps.closeRight(s, "d").tabs.map((t) => t.id)).toEqual(["d"]);
    expect(tabOps.closeOthers(s, "n1").tabs.map((t) => t.id)).toEqual(["n1"]);
    const closed = tabOps.close({ ...s, active: "n2" }, "n2");
    expect(closed.active).toBe("n1");
    expect(tabOps.close({ tabs: [{ id: "x", kind: "plan" }], active: "x" }, "x").active).toBe("details");
    expect(tabOps.rename(s, "d", "审阅").tabs[0].label).toBe("审阅");
    expect(reorderCards(["environment", "context", "changes"] as any, "changes" as any, "environment" as any)).toEqual(["changes", "environment", "context"]);
    expect(changeTotals([{ added: 3, removed: 1 }, { added: 2, removed: 0 }])).toEqual({ added: 5, removed: 1 });
  });

  it("the 会话 tab shows detail cards from real session state; + opens tools and the context menu closes others", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/state")) return ok({ mode: "act", todo: [{ id: "1", text: "写测试", status: "in_progress" }], plan: { plan: "1. 改代码" }, context: { used: 4000, window: 32000, share: 0.125, system: 100, tools: 900, messages: 3000 } });
      if (url.includes("/diff")) return ok({ rawDiff: "", files: [{ path: "src/a.ts", added: 12, removed: 1, status: "M" }] });
      if (url.includes("/status")) return ok({ git: true, branch: "main", ahead: 0, behind: 0, clean: false, entries: [] });
      if (url.includes("/mcp")) return ok([{ name: "github", state: "ready", tools: ["a", "b"] }, { name: "fs", state: "starting" }]);
      return ok({});
    }));
    const thread = { key: "c/s", roleId: "c", sessionId: "s", title: "T", updated: 1, running: false } as any;
    render(<CodeSidePanel thread={thread} events={[{ id: 1, type: "tool_call", call: { id: "k", name: "task", args: { role: "scholar", prompt: "核对" } } }] as any}
      running={false} onAddReviewComment={() => {}} onClose={() => {}} />);
    const details = screen.getByTestId("session-details");
    for (const title of ["环境", "上下文", "改动", "计划", "任务", "子代理", "连接器"]) expect(await within(details).findByRole("region", { name: title })).toBeInTheDocument();
    expect(within(details).getByText("写测试")).toBeInTheDocument();
    await waitFor(() => expect(within(screen.getByRole("region", { name: "改动" })).getAllByText("+12").length).toBeGreaterThan(0));
    expect(within(screen.getByRole("region", { name: "子代理" })).getByText("scholar")).toBeInTheDocument();
    await waitFor(() => expect(within(screen.getByRole("region", { name: "连接器" })).getByText("github")).toBeInTheDocument());
    // R1i N-1: a connector neither ready nor failed is named 未就绪 plus the state shown as text, never 空闲.
    const connectors = within(screen.getByRole("region", { name: "连接器" }));
    expect(connectors.getByRole("img", { name: "就绪" })).toBeInTheDocument();
    expect(connectors.getByRole("img", { name: "未就绪（starting）" })).toBeInTheDocument();
    expect(connectors.getByText("starting")).toBeInTheDocument();
    expect(connectors.queryByRole("img", { name: "空闲" })).toBeNull();
    expect(screen.getByRole("progressbar", { name: "上下文用量" })).toHaveAttribute("aria-valuenow", "4000");

    fireEvent.click(screen.getByRole("button", { name: "打开工具" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "打开工具" })).getByRole("menuitem", { name: /计划/ }));
    expect(screen.getByRole("tab", { name: /计划/, selected: true })).toBeInTheDocument();
    const tabs = screen.getByRole("tablist", { name: "会话工具" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent?.trim())).toEqual(["会话", "Diff", "终端", "计划"]);
    fireEvent.contextMenu(document.querySelector('[data-tooltab="plan"]')!);
    fireEvent.click(within(screen.getByRole("menu", { name: "计划 标签菜单" })).getByRole("menuitem", { name: "关闭其他" }));
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent?.trim())).toEqual(["会话", "计划"]);
    fireEvent.click(screen.getByRole("button", { name: "关闭 计划" }));
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent?.trim())).toEqual(["会话"]);

    const add = screen.getByRole("button", { name: "打开工具" });
    fireEvent.click(add);
    const menu = screen.getByRole("menu", { name: "打开工具" });
    expect(tabs).not.toContainElement(menu);
    expect(add).toHaveAttribute("aria-controls", menu.id);
    const diff = within(menu).getByRole("menuitem", { name: "Diff" });
    const terminal = within(menu).getByRole("menuitem", { name: "终端" });
    expect(diff).toHaveFocus();
    fireEvent.keyDown(diff, { key: "ArrowDown" });
    expect(terminal).toHaveFocus();
    fireEvent.keyDown(terminal, { key: "Escape" });
    expect(add).toHaveFocus();
    expect(screen.queryByRole("menu", { name: "打开工具" })).toBeNull();

    fireEvent.click(add);
    fireEvent.click(within(screen.getByRole("menu", { name: "打开工具" })).getByRole("menuitem", { name: "终端" }));
    expect(within(tabs).getByRole("tab", { name: "终端", selected: true })).toBeInTheDocument();
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent?.trim())).toEqual(["会话", "终端"]);
  });

  it("BranchToolbar shows branch and environment; Git actions only appear in a Git repo", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/status") ? ok({ git: true, branch: "feat/x", ahead: 2, behind: 0, clean: false, entries: [{ path: "a", x: ".", y: "M", untracked: false }] })
      : url.includes("/diff") ? ok({ files: [{ path: "a", added: 4, removed: 2, status: "M" }] }) : ok({})));
    const thread = { key: "c/s", roleId: "c", sessionId: "s", title: "T", updated: 1, running: false,
      worktree: { threadKey: "c/s", projectId: "p", repoPath: "/r", worktreePath: "/w", branch: "feat/x", baseBranch: "main", mode: "worktree", createdAt: 1 } } as any;
    render(<><BranchToolbar thread={thread} /><GitActionsControl thread={thread} onOpenTool={() => {}} /></>);
    await waitFor(() => expect(screen.getByRole("button", { name: /feat\/x/ })).toHaveTextContent("↑2"));
    expect(screen.getByText("Worktree")).toBeInTheDocument();
    const main = await screen.findByRole("button", { name: /^提交\s*\+/ });
    expect(main).toHaveTextContent("+4−2");
    expect(main).toBeEnabled();
    const more = screen.getByRole("button", { name: "提交与更多 Git 操作" });
    expect(more).toBeEnabled();
    expect(more).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(more);
    expect(screen.getByRole("dialog", { name: "提交与推送" })).toHaveTextContent("1 个文件 · +4−2");
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async () => ok({ git: false, branch: "", entries: [] })));
    const { container } = render(<GitActionsControl thread={thread} onOpenTool={() => {}} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector(".crane-gitactions")).toBeNull();
  });

  it.each([
    { label: "clean", entries: [], count: "0 个文件" },
    { label: "untracked", entries: [{ path: "new", x: "?", untracked: true }], count: "1 个文件 · 未跟踪 1" },
    { label: "collapsed folder", entries: [{ path: "dir/", x: "?", untracked: true }], count: "1 项改动 · 未跟踪 1" },
    { label: "mixed", entries: [
      { path: "edited", x: "M", y: "M" }, { path: "moved", origPath: "old", x: "R" },
      { path: "recreated", x: "D" }, { path: "recreated", x: "?", untracked: true },
    ], count: "3 个文件 · 未跟踪 1" },
  ])("Git stage-all summary counts each path once without partial line totals: $label", async ({ entries, count, label }) => {
    const clean = entries.length === 0;
    const files = label === "mixed" ? [{ path: "edited", added: 1, removed: 2, status: "M" }] : [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/status") ? ok({ git: true, clean, entries }) : ok({ files })));
    const thread = { key: "c/s", roleId: "c", sessionId: "s", title: "T", updated: 1, running: false };
    render(<GitActionsControl thread={thread} onOpenTool={() => {}} />);
    const more = await screen.findByRole("button", { name: "提交与更多 Git 操作" });
    expect(more).toBeEnabled();
    expect(screen.getByRole("button", { name: "提交" })).toHaveProperty("disabled", clean);
    fireEvent.click(more);
    const dialog = screen.getByRole("dialog", { name: "提交与推送" });
    expect(dialog).toHaveTextContent(count);
    expect(dialog).not.toHaveTextContent(/[+−]\d/);
    expect(within(dialog).getByRole("button", { name: "全部暂存并提交" })).toHaveProperty("disabled", clean);
  });
});
