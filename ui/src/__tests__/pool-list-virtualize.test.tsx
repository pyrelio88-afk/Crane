// 深测（性能）：300 渠道时算力舱把每张渠道卡片都挂进 DOM，打开 API 渠道页约 2 s、页面约 2.6 万个元素。
// 现在长列表只渲染滚动窗口附近的卡片，上下占位块撑出总高度；条数不多时照常全部渲染。合成数据。
// jsdom 没有布局：滚动容器的可见高度和列表相对容器的位置在这里按滚动量模拟（每张卡片按估计高度）。
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { VirtualList } from "../components/compute/VirtualList.tsx";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";
import { useAppStore } from "../store/app-store.ts";

const VIEW = 600;
let scrollTop = 0;
function fakeLayout() {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-dialog-body") ? VIEW : 0; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this.hasAttribute("data-virtual-list") ? 200 - scrollTop : 0; // the list starts 200px into the scroll body
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON() {} } as DOMRect;
  });
}
const items = Array.from({ length: 300 }, (_, i) => ({ id: `ch${i}`, name: `渠道 ${i}` }));
const renderRows = (list: typeof items, threshold?: number) => render(
  <div data-dialog-body="">
    <VirtualList items={list} itemKey={(x) => x.id} renderItem={(x) => <div key={x.id} data-testid="row">{x.name}</div>} estimate={88} gap={12} overscan={4} threshold={threshold} label="API 渠道" />
  </div>,
);

describe("算力舱长列表虚拟化", () => {
  beforeEach(() => { scrollTop = 0; fakeLayout(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("300 cards: only the window near the viewport is in the DOM, the spacers keep the full height, and scrolling moves the window", async () => {
    const { container } = renderRows(items);
    const rows = () => screen.getAllByTestId("row").map((r) => r.textContent);
    const n = rows().length;
    expect(n).toBeGreaterThan(3);
    expect(n).toBeLessThan(20); // 600px of 100px cards + overscan, not 300
    expect(rows()[0]).toBe("渠道 0");
    const list = screen.getByRole("list", { name: "API 渠道" });
    const [top, bottom] = [list.firstElementChild as HTMLElement, list.lastElementChild as HTMLElement];
    const rendered = list.querySelectorAll("[role='listitem']").length;
    expect(parseFloat(top.style.height) + parseFloat(bottom.style.height) + 88 * rendered + 12 * (rendered - 1)).toBe(88 * 300 + 12 * 299);
    expect(list.querySelector("[role='listitem']")).toHaveAttribute("aria-setsize", "300");

    scrollTop = 200 + 100 * 150; // scroll to card 150
    await act(async () => { fireEvent.scroll(container.querySelector("[data-dialog-body]")!); });
    await waitFor(() => expect(rows()).toContain("渠道 150"));
    expect(rows()).not.toContain("渠道 0");
    expect(screen.getAllByTestId("row").length).toBeLessThan(20);
  });

  it("a short list renders every card exactly as before (no windowing, no spacers)", () => {
    renderRows(items.slice(0, 40));
    expect(screen.getAllByTestId("row")).toHaveLength(40);
    expect(screen.queryByRole("list", { name: "API 渠道" })).toBeNull();
  });

  it("the 算力舱 API 渠道 tab with 300 channels mounts a window of cards, not 300", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const body = url === "/api/pool"
        ? { presets: [{ id: "openai", name: "OpenAI" }], providers: items.map((x, i) => ({ ...x, protocol: "openai", mode: "rotate", keys: [], purpose: i % 3 ? "code" : "bot" })) }
        : url === "/api/provider-instances" ? { instances: [] }
        : url === "/api/quotas/unified" ? { at: Date.now(), summary: { totalAccounts: 0, healthyAccounts: 0, activeLeases: 0 }, bars: [] } : {};
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body } as Response;
    }));
    useAppStore.setState({ openOverlayCount: 0, pendingDeletes: [], mode: "code", quotaOpen: true });
    try {
      render(<QuotaConsoleModal />);
      fireEvent.click(screen.getByRole("tab", { name: /API 渠道/ }));
      const list = await screen.findByRole("list", { name: "API 渠道" });
      await waitFor(() => expect(list.querySelectorAll("[role='listitem']").length).toBeGreaterThan(0));
      expect(list).toHaveAttribute("data-virtual-list", "300");
      expect(list.querySelectorAll("[role='listitem']").length).toBeLessThan(20);
      expect(screen.getByText("渠道 0")).toBeInTheDocument();
      expect(screen.queryByText("渠道 299")).toBeNull();
    } finally { useAppStore.setState({ quotaOpen: false }); }
  });
});
