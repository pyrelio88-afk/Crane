// R2b-1 追加：UI 审计第二部分（/workspace/crane/audit/ui/BUG-AUDIT-UI.md「第二部分」）。
// BU-01 补充：Bot 库折叠时，区头「新建分组」「导入 BotArk」打开的对话框也必须 portal 到 body（不在 [hidden] 槽位里）。
// BU-08：错误横幅 children 为 false / 空时必须回落到错误文案（否则上游 500 / 连接拒绝时横幅只有图标）。
// BU-15：「界面语言 → English」未接任何文案表，本轮禁用并标「即将支持」。
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineBanner } from "../components/InlineFeedback.tsx";
import { SettingsModal } from "../components/FlowDownKit.tsx";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { useAppStore } from "../store/app-store.ts";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ openOverlayCount: 0, occlusionSnapshot: null, pendingDeletes: [], settingsOpen: false });
  vi.stubGlobal("fetch", vi.fn(async () => jsonRes({})));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.querySelectorAll("[data-testid=bot-actions-slot]").forEach((el) => el.remove()); });

/** As in the unified shell: the Bot 库 body sits in a folded ([hidden]) slot, its header actions in the visible section header. */
function renderFoldedLibrary() {
  const actionsSlot = document.createElement("div");
  actionsSlot.dataset.testid = "bot-actions-slot";
  document.body.appendChild(actionsSlot);
  const view = render(<div data-testid="library-slot" hidden>
    <BotRosterSidebar embedded actionsSlot={actionsSlot} bots={[]} presets={[]} rooms={[]} selection={null} onSelect={() => {}} onRefresh={() => {}} />
  </div>);
  return { library: screen.getByTestId("library-slot"), actions: within(actionsSlot), view };
}

function expectVisibleDialog(library: HTMLElement, title: string) {
  const dialog = document.querySelector("dialog") as HTMLDialogElement;
  expect(dialog).not.toBeNull();
  expect(dialog.parentElement).toBe(document.body);
  expect(dialog.closest("[hidden]")).toBeNull();
  expect(library.contains(dialog)).toBe(false);
  expect(within(dialog).getByText(title)).toBeInTheDocument();
  return dialog;
}

describe("BU-01 补充：折叠 Bot 库区头按钮打开的对话框可见", () => {
  it("「新建分组」opens its dialog under <body>, outside the folded library slot, with the name field usable", () => {
    const { library, actions } = renderFoldedLibrary();
    fireEvent.click(actions.getByRole("button", { name: "新建分组" }));
    const dialog = expectVisibleDialog(library, "新建分组");
    expect(within(dialog).getByLabelText("新建分组名称")).toBeInTheDocument();
  });

  it("「导入 BotArk」opens its dialog under <body>, outside the folded library slot", () => {
    const { library, actions } = renderFoldedLibrary();
    fireEvent.click(actions.getByRole("button", { name: "导入 BotArk" }));
    expectVisibleDialog(library, "导入 BotArk");
  });
});

describe("BU-08 错误横幅不再空白", () => {
  it("children === false (the BotStage shape when the error is not a 去配置 error) falls back to the message", () => {
    const requiresConfiguration = false;
    render(<InlineBanner tone="error" message="upstream returned 500">
      {requiresConfiguration && <div>去配置</div>}
    </InlineBanner>);
    expect(screen.getByRole("alert")).toHaveTextContent("upstream returned 500");
  });

  it("empty-string / null children fall back too; real children still win", () => {
    const { rerender } = render(<InlineBanner tone="error" message="连接被拒绝">{""}</InlineBanner>);
    expect(screen.getByRole("alert")).toHaveTextContent("连接被拒绝");
    rerender(<InlineBanner tone="error" message="连接被拒绝">{null}</InlineBanner>);
    expect(screen.getByRole("alert")).toHaveTextContent("连接被拒绝");
    rerender(<InlineBanner tone="error" message="连接被拒绝"><span>自定义内容</span></InlineBanner>);
    expect(screen.getByRole("alert")).toHaveTextContent("自定义内容");
    rerender(<InlineBanner tone="error" message="">{false}</InlineBanner>);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("BotStage: a send that fails with a plain upstream error shows that error's text in the banner, not an empty alert", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && /\/chat|\/messages|\/send/.test(url)) return jsonRes({ error: "upstream returned 500 Internal Server Error" }, 500);
      if (url.includes("/messages")) return jsonRes({ messages: [], running: false });
      if (url.includes("/models")) return jsonRes({ models: [] });
      return jsonRes({});
    }));
    render(<BotStage bot={{ id: "b1", kind: "api", name: "OpenBot", transport: "native", partition: "persist:crane-bot-b1" }}
      pendingQuotes={[]} onRemoveQuote={() => {}} onClearQuotes={() => {}} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Bot 消息" }), { target: { value: "你好" } });
    fireEvent.click(screen.getByRole("button", { name: "发送 Bot 消息" }));
    await waitFor(() => {
      const banners = screen.getAllByRole("alert").filter((el) => el.classList.contains("crane-banner"));
      expect(banners.length).toBeGreaterThan(0);
      for (const banner of banners) expect(banner.textContent?.trim()).not.toBe("");
    });
  });
});

describe("BU-15 界面语言 English 未接文案表：禁用并标「即将支持」", () => {
  it("the English option is disabled and labelled 即将支持; 简体中文 stays selectable", async () => {
    useAppStore.setState({ settingsOpen: true });
    render(<SettingsModal />);
    const select = await screen.findByRole("combobox", { name: "界面语言" });
    const english = within(select).getByRole("option", { name: /English/ }) as HTMLOptionElement;
    expect(english.disabled).toBe(true);
    expect(english.textContent).toMatch(/即将支持/);
    const chinese = within(select).getByRole("option", { name: "简体中文" }) as HTMLOptionElement;
    expect(chinese.disabled).toBe(false);
  });
});
