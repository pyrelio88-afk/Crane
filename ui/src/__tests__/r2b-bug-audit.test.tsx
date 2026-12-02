// R2b-1：UI 审计（/workspace/crane/audit/ui/BUG-AUDIT-UI.md）落在浮层 / 菜单原语上的 bug 回归。
// BU-01 折叠槽位里的对话框不可见却整页 inert；BU-02 行菜单「重命名」输入框立即失焦被取消；
// BU-03 延后/归档视图宿主缺 crane-shell-slot；BU-04 设置菜单打开的弹窗 Esc 后焦点落 body；
// R2-03b 删除确认后焦点落 body；BU-05 含当前会话的项目强制展开时折叠仍写入。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { createPortal } from "react-dom";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "../components/ui/Dialog.tsx";
import { UnifiedShell } from "../components/UnifiedShell.tsx";
import type { CodeThreadInput } from "../features/sidebar/model.ts";
import { useSidebarSources, type SourceActions } from "../features/sidebar/sources.ts";
import { useSidebarFolding } from "../features/sidebar/ui-state.ts";
import { UnifiedSidebar } from "../features/sidebar/UnifiedSidebar.tsx";
import { useAppStore } from "../store/app-store.ts";

const NOW = Date.now();
const projects = [{ id: "p1", name: "网关" }];
const threads: CodeThreadInput[] = [
  { key: "coder/a", roleId: "coder", sessionId: "a", title: "修复登录页", updated: NOW - 60_000, running: false, projectId: "p1" },
  { key: "coder/b", roleId: "coder", sessionId: "b", title: "Fix flaky test", updated: NOW - 120_000, running: false },
  { key: "coder/d", roleId: "coder", sessionId: "d", title: "构建失败", updated: NOW - 300_000, running: false },
];
const roles = [{ id: "coder", runtime: { kind: "external", agent: "claude-code" } }];

const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))); });
const settle = async () => { await frame(); await frame(); await act(async () => { await Promise.resolve(); }); };
const PROJECTS_FOLDED_KEY = "crane_code_collapsed_projects";

function seed(actions: SourceActions, activeKey: string | null = null) {
  useAppStore.setState({ mode: "code", pendingDeletes: [] });
  useSidebarSources.setState({ code: { threads, projects, roles, activeKey, actions }, bot: null });
}

/** The sidebar with its library slot exposed, so a test can host a dialog there as BotRosterSidebar does. */
function SidebarHost({ libraryDialog = false }: { libraryDialog?: boolean }) {
  const folding = useSidebarFolding();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const noop = () => {};
  return <div>
    <button type="button" onClick={() => setOpen(true)}>新建群聊</button>
    <UnifiedSidebar search="" folding={folding} slots={{ code: noop, codeActions: noop, bot: setSlot, botActions: noop }} />
    {libraryDialog && slot && createPortal(<Dialog open={open} onClose={() => setOpen(false)} title="新建群聊" trackOverlay>
      <input aria-label="群聊名称" />
    </Dialog>, slot)}
  </div>;
}

beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); useAppStore.setState({ openOverlayCount: 0, settingsOpen: false, quotaOpen: false }); });
afterEach(() => { cleanup(); useSidebarSources.setState({ code: null, bot: null }); });

describe("BU-01 Dialog 不受宿主折叠影响（portal 到 body）", () => {
  it("a dialog hosted in the hidden Bot list host renders under <body>, outside every [hidden] ancestor, and is usable", async () => {
    seed({ rename: vi.fn() });
    render(<SidebarHost libraryDialog />);
    // Spec §4: the Bot list is no longer a section; it stays mounted in a host that is always hidden.
    const library = document.querySelector('[data-slot="bot-host"]') as HTMLElement;
    expect(library).toHaveAttribute("hidden");
    fireEvent.click(screen.getByRole("button", { name: "新建群聊" }));
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    expect(dialog).not.toBeNull();
    expect(dialog.closest("[hidden]")).toBeNull();
    expect(library.contains(dialog)).toBe(false);
    expect(dialog.parentElement).toBe(document.body);
    expect(within(dialog).getByLabelText("群聊名称")).toBeInTheDocument();
    // React events still bubble through the React tree (the host keeps owning it): closing works as before.
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭弹窗" }));
    await settle();
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("every Dialog is portalled: none is ever a DOM descendant of its React host", () => {
    render(<div data-testid="host" hidden><Dialog open onClose={() => {}} title="任意">内容</Dialog></div>);
    expect(screen.getByTestId("host").querySelector("dialog")).toBeNull();
    expect(document.body.querySelector(":scope > dialog")).not.toBeNull();
  });
});

describe("BU-02 行菜单「重命名」输入框获得并保持焦点", () => {
  it("after 重命名 (and the frames the menu uses to hand focus back) the rename field is still there and focused", async () => {
    const rename = vi.fn();
    seed({ rename, togglePin: vi.fn() });
    render(<SidebarHost />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    await settle();
    const field = screen.getByRole("textbox", { name: "对话名称" });
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: "稳定测试" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ key: "code:coder/b" }), "稳定测试");
  });
});

describe("BU-03 延后 / 归档视图宿主带 crane-shell-slot", () => {
  it("the code-extras host carries the slot class the 已归档 / 延后 lists are styled under", () => {
    seed({});
    render(<SidebarHost />);
    const extras = document.querySelector('[data-slot="code-extras"]') as HTMLElement;
    expect(extras).toHaveClass("crane-sb-code-extras");
    expect(extras).toHaveClass("crane-shell-slot");
  });
});

/** UnifiedShell plus the settings dialog App renders from store.settingsOpen. */
function ShellWithSettings() {
  const open = useAppStore((s) => s.settingsOpen);
  return <UnifiedShell>
    <main>主区</main>
    <Dialog open={open} onClose={() => useAppStore.getState().setModal("settingsOpen", false)} title="设置">
      {/* showModal() moves focus into the dialog (first control); data-autofocus does the same where it is missing. */}
      <button type="button" data-autofocus>外观</button>
    </Dialog>
  </UnifiedShell>;
}

describe("BU-04 / R2-03b 弹窗关闭后的焦点回退", () => {
  it("BU-04: a dialog opened from the settings menu hands focus back to the menu's trigger on Esc, never <body>", async () => {
    useAppStore.setState({ sideOpen: true, navigationOpen: false });
    seed({});
    render(<ShellWithSettings />);
    const trigger = screen.getByRole("button", { name: /设置与算力舱/ });
    fireEvent.click(trigger);
    const item = await screen.findByRole("menuitem", { name: /^设置/ });
    item.focus();
    fireEvent.click(item);
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    expect(dialog).not.toBeNull();
    await settle(); // the frames after the click pass with focus inside the dialog (as in a browser, long before Esc)
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent(dialog, new Event("cancel", { cancelable: true })); // the native Esc
    await settle();
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("R2-03b: confirming 删除… removes the row; focus lands on the neighbouring row, never <body>", async () => {
    function DeleteHost() {
      const [deleting, setDeleting] = useState<string | null>(null);
      const actions: SourceActions = { rename: vi.fn(), remove: (entry) => setDeleting(entry.id) };
      if (!useSidebarSources.getState().code) seed(actions);
      return <>
        <SidebarHost />
        <Dialog open={Boolean(deleting)} onClose={() => setDeleting(null)} title="删除会话">
          <button type="button" onClick={() => {
            const code = useSidebarSources.getState().code!;
            useSidebarSources.setState({ code: { ...code, threads: code.threads.filter((thread) => thread.key !== deleting) } });
            setDeleting(null);
          }}>删除</button>
        </Dialog>
      </>;
    }
    useAppStore.setState({ mode: "code", pendingDeletes: [] });
    render(<DeleteHost />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Fix flaky test" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除…" }));
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await settle();
    expect(screen.queryByRole("button", { name: /^Fix flaky test/ })).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^构建失败/ }));
  });
});

describe("BU-05 含当前会话的项目强制展开", () => {
  it("its fold toggle is marked unavailable, explains why, and a press writes nothing to the saved fold state", () => {
    seed({}, "coder/a");
    render(<SidebarHost />);
    const head = screen.getByRole("button", { name: /^网关/ });
    expect(head).toHaveAttribute("aria-expanded", "true");
    expect(head).toHaveAttribute("aria-disabled", "true");
    expect(head.getAttribute("title")).toMatch(/当前对话/);
    fireEvent.click(head);
    expect(head).toHaveAttribute("aria-expanded", "true");
    expect(localStorage.getItem(PROJECTS_FOLDED_KEY) ?? "[]").not.toContain("p1");
  });

  it("a project without the open conversation still folds and saves it", () => {
    seed({}, "coder/b");
    render(<SidebarHost />);
    const head = screen.getByRole("button", { name: /^网关/ });
    expect(head).not.toHaveAttribute("aria-disabled");
    fireEvent.click(head);
    expect(head).toHaveAttribute("aria-expanded", "false");
  });

  it("the fold key in this test is the one ui-state.ts saves under", () => {
    const source = readFileSync(join(process.cwd(), "src", "features", "sidebar", "ui-state.ts"), "utf8");
    expect(source).toContain(`"${PROJECTS_FOLDED_KEY}"`);
  });
});

describe("R2b-1 视觉回归：Bot 菜单左缘（placePopover alignOffset）", () => {
  it("start + alignOffset puts the menu's left edge `offset` px right of the anchor's left (Bot menu: trigger.right − 24)", async () => {
    const { placePopover } = await import("../components/ui/place.ts");
    const trigger = { left: 200, right: 228, top: 100, bottom: 128 }; // a 28px 「…」 button
    const viewport = { width: 1440, height: 900 };
    const menu = { width: 224, height: 190 };
    expect(placePopover(trigger, menu, viewport, { align: "start", alignOffset: 28 - 24 }).left).toBe(trigger.right - 24);
    expect(placePopover(trigger, menu, viewport, { align: "start" }).left).toBe(trigger.left);
    const rowEnd = { left: 600, right: 628, top: 100, bottom: 128 };
    expect(placePopover(rowEnd, menu, viewport, { align: "end", alignOffset: 6 }).left).toBe(rowEnd.right - menu.width - 6);
    // No room on the preferred side: it flips to the plain other side (right edges aligned), as the old Bot menu did.
    const nearEdge = { left: 1300, right: 1328, top: 100, bottom: 128 };
    const flipped = placePopover(nearEdge, menu, viewport, { align: "start", alignOffset: 4 });
    expect(flipped.flippedX).toBe(true);
    expect(flipped.left).toBe(nearEdge.right - menu.width);
  });

  it("the Bot 库 menu passes that offset from its trigger's rendered width", () => {
    const source = readFileSync(join(process.cwd(), "src", "modes", "bot", "BotRosterSidebar.tsx"), "utf8");
    expect(source).toMatch(/placement=\{\{ align: "start", alignOffset: menuState\.triggerEl\.offsetWidth - 24 \}\}/);
  });
});
