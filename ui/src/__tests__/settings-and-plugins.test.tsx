import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelExchangeModal, SettingsModal } from "../components/FlowDownKit.tsx";
import { PluginStoreModal } from "../components/PluginStoreModal.tsx";
import { useAppStore } from "../store/app-store.ts";

beforeEach(() => {
  useAppStore.setState({ settingsEntry: "appearance", settingsOpen: true, pluginsOpen: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAppStore.setState({ settingsOpen: false, pluginsOpen: false });
});

const button = (name: string) => screen.getByRole("button", { name });
const tab = (name: string) => screen.getByRole("tab", { name });
const json = (body: unknown, status = 200) => Response.json(body, { status });

describe("Settings and model exchange", () => {
  it("keeps one tab stop, supports arrow wrap and Home/End, and never claims unsupported permission checks passed", async () => {
    const requests = vi.fn(async (path: string) => path === "/api/security"
      ? json({ supported: false, ok: true, files: [] })
      : json({ values: { fontSize: 14 } }));
    vi.stubGlobal("fetch", requests);
    render(<SettingsModal />);
    await waitFor(() => expect(button("14px 标准")).toHaveAttribute("aria-pressed", "true"));
    expect(requests.mock.calls.map(([path]) => path)).toEqual(["/api/settings"]);
    expect(screen.getAllByRole("tab").filter((el) => el.tabIndex === 0)).toEqual([tab("外观与交互")]);
    fireEvent.keyDown(tab("外观与交互"), { key: "ArrowLeft" });
    expect(tab("快捷键")).toHaveFocus();
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName("快捷键");
    fireEvent.keyDown(tab("快捷键"), { key: "Home" });
    expect(tab("外观与交互")).toHaveFocus();
    fireEvent.keyDown(tab("外观与交互"), { key: "End" });
    expect(tab("快捷键")).toHaveFocus();
    fireEvent.click(tab("安全审计"));
    expect(await screen.findByText("当前平台不支持凭据权限检查")).toBeVisible();
    expect(screen.queryByRole("button", { name: "收紧权限" })).toBeNull();
    expect(screen.queryByText(/检查通过|仅本人可读写/)).toBeNull();
  });

  it.each([false, true])("retains Retry on failure and respects local edits during recovery (moved: %s)", async (moved) => {
    let finish!: (response: Response) => void;
    const reads = vi.fn().mockResolvedValueOnce(json({ error: "服务未就绪" }, 503))
      .mockResolvedValueOnce(json({ error: "仍未就绪" }, 503))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", reads);
    render(<SettingsModal />);
    const retry = await screen.findByRole("button", { name: "重试" });
    retry.focus();
    fireEvent.click(retry);
    await screen.findByText(/仍未就绪/);
    expect(retry).toHaveFocus();
    fireEvent.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-busy", "true");
    fireEvent.click(retry);
    const sound = screen.getByRole("checkbox", { name: "操作音效" });
    const remote = [screen.getByLabelText("服务器展示名"), screen.getByLabelText("界面语言"),
      screen.getByLabelText("字体家族"), screen.getByRole("radio", { name: "深色" }), button("14px 标准")];
    for (const control of remote) expect(control).toBeDisabled();
    expect(sound).toBeEnabled();
    const initial = useAppStore.getState().soundEnabled;
    if (moved) { sound.focus(); fireEvent.click(sound); }
    await act(async () => finish(json({ revision: 3, values: { serverName: "合成设置" } })));
    expect(await screen.findByDisplayValue("合成设置")).toBeEnabled();
    expect(moved ? sound : tab("外观与交互")).toHaveFocus();
    expect(useAppStore.getState().soundEnabled).toBe(moved ? !initial : initial);
    expect(retry).not.toBeInTheDocument();
    expect(screen.queryByText("设置已保存")).toBeNull();
    expect(reads.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET", "GET"]);
    if (moved) fireEvent.click(sound);
  });

  it("keeps an empty retry response in the unavailable state", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ error: "服务未就绪" }, 503))
      .mockResolvedValueOnce(new Response(null, { status: 204 })));
    render(<SettingsModal />);
    const retry = await screen.findByRole("button", { name: "重试" });
    retry.focus();
    fireEvent.click(retry);
    await screen.findByText(/服务器设置无效/);
    expect(retry).toHaveFocus();
    expect(screen.getByLabelText("服务器展示名")).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "操作音效" })).toBeEnabled();
  });

  it("keeps the server failure actionable alongside a local theme error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({})));
    const { baseElement } = render(<SettingsModal />);
    expect(await screen.findByRole("alert")).toHaveTextContent("服务器设置无效");
    const bad = new File(["{"], "invalid.json");
    Object.defineProperty(bad, "text", { value: async () => "{" });
    fireEvent.change(baseElement.querySelector('dialog input[type="file"]')!, { target: { files: [bad] } });
    await screen.findByText(/主题 JSON 解析失败/);
    expect(screen.getByRole("alert")).toHaveTextContent("主题 JSON 解析失败");
    expect(screen.getByRole("status")).toHaveTextContent("服务器设置无效");
    expect(button("重试")).toBeEnabled();
    expect(screen.getByLabelText("服务器展示名")).toBeDisabled();
    fireEvent.click(button("关闭提示"));
    expect(screen.getByRole("alert")).toHaveTextContent("服务器设置无效");
  });

  it("distinguishes a failed connection check from local-only operation and retries in place", async () => {
    useAppStore.setState({ settingsEntry: "devices" });
    let attempt = 0;
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/devices") return json([]);
      return ++attempt === 1 ? json({ error: "无法连接" }, 503) : json({ addresses: ["example.invalid"], lan: true });
    });
    render(<SettingsModal />);
    expect(await screen.findByRole("alert")).toHaveTextContent("无法连接");
    expect(screen.queryByText(/仅本机环回/)).toBeNull();
    expect(screen.queryByRole("button", { name: "生成新设备配对码" })).toBeNull();
    button("重试").focus();
    fireEvent.click(button("重试"));
    expect(await screen.findByText(/局域网可访问/)).toBeVisible();
    expect(tab("设备与局域网接入")).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Escape on the nested preset editor keeps settings open", async () => {
    vi.stubGlobal("fetch", async () => json({ values: {} }));
    render(<SettingsModal />);
    await waitFor(() => expect(button("导入 / 导出模型预设")).toBeEnabled());
    fireEvent.click(button("导入 / 导出模型预设"));
    const editor = screen.getByRole("dialog", { name: "模型预设" });
    fireEvent(editor, new Event("cancel", { cancelable: true, bubbles: true }));
    expect(useAppStore.getState().settingsOpen).toBe(true);
    await waitFor(() => expect(editor).not.toBeInTheDocument());
  });

  it("rejects whole batches with non-exchangeable addresses and never prints the rejected address", async () => {
    const clean = { baseUrl: "https://example.invalid/v1", purpose: "code" };
    const blocked = [
      "https://example.invalid/v1?demo=synthetic",
      "https://example.invalid/v1#synthetic",
      "https://synthetic@example.invalid/v1",
      "https://example:synthetic@example.invalid/v1",
      "https://example.invalid/v1?",
      "https://example.invalid/v1#",
    ];
    let baseUrl = "";
    const requests = vi.fn(async (_path: string, _init?: RequestInit) => json({ providers: [clean, { baseUrl }] }));
    vi.stubGlobal("fetch", requests);
    render(<ModelExchangeModal open onClose={() => {}} />);
    const input = screen.getByRole("textbox", { name: ".fdmodel / JSON" });
    expect(input).toHaveAccessibleDescription(/分享前请检查自定义地址/);
    for (baseUrl of blocked) {
      fireEvent.click(button("导出当前渠道"));
      expect(await screen.findByRole("alert")).toHaveTextContent(/第 2 项需要/);
      expect(input).toHaveValue("");
      expect(document.body.textContent).not.toContain(baseUrl);
      fireEvent.change(input, { target: { value: JSON.stringify([clean, { baseUrl }]) } });
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("alert")).not.toHaveTextContent(baseUrl);
      expect(button("导入到 API 渠道")).toBeDisabled();
      fireEvent.click(button("导入到 API 渠道"));
      fireEvent.change(input, { target: { value: "" } });
    }
    expect(requests.mock.calls).toHaveLength(blocked.length);
    expect(requests.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("keeps clean addresses byte-for-byte and accepts a preset without a custom address", async () => {
    const providers = [
      { preset: "demo", purpose: "code" },
      { preset: "demo", baseUrl: "", purpose: "bot" },
      { baseUrl: "http://localhost:7310/Custom%20Path/v1/", purpose: "code" },
    ];
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_path: string, init?: RequestInit) => {
      if (init?.method !== "POST") return json({ providers });
      sent.push(JSON.parse(String(init.body)));
      return json({});
    });
    render(<ModelExchangeModal open onClose={() => {}} />);
    fireEvent.click(button("导出当前渠道"));
    expect(await screen.findByText("已导出 3 个预设")).toBeVisible();
    fireEvent.click(button("导入到 API 渠道"));
    expect(await screen.findByText("已导入 3 个预设")).toBeVisible();
    expect(sent).toEqual(providers);
  });

  it("does not display server-supplied address details when reading or importing fails", async () => {
    vi.stubGlobal("fetch", async () => json({ error: "https://example.invalid/path/synthetic" }, 400));
    render(<ModelExchangeModal open onClose={() => {}} />);
    fireEvent.click(button("导出当前渠道"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/无法读取渠道/);
    expect(document.body.textContent).not.toContain("synthetic");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: '{"preset":"demo"}' } });
    fireEvent.click(button("导入到 API 渠道"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/无法创建渠道/);
    expect(document.body.textContent).not.toContain("synthetic");
  });

  it("previews purpose, omits credentials on export, and retries only the unacknowledged suffix", async () => {
    const first = { name: "甲", baseUrl: "https://example.invalid", purpose: "bot" };
    const second = { name: "乙", baseUrl: "https://example.invalid", purpose: "code" };
    const sent: unknown[] = [];
    const onImported = vi.fn();
    vi.stubGlobal("fetch", async (_path: string, init?: RequestInit) => {
      if (init?.method !== "POST") return json({ providers: [{ ...first, headers: { demo: "omit" }, keys: ["omit"] }, second] });
      sent.push(JSON.parse(String(init.body)));
      return sent.length === 2 ? json({ error: "无法创建" }, 400) : json({});
    });
    render(<ModelExchangeModal open onClose={() => {}} onImported={onImported} />);
    const input = screen.getByRole("textbox", { name: ".fdmodel / JSON" }) as HTMLTextAreaElement;
    const submit = button("导入到 API 渠道");
    for (const text of ["{", "[]", "[null]", '{"preset":"demo","purpose":"unknown"}']) {
      fireEvent.change(input, { target: { value: text } });
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveAccessibleDescription(screen.getByRole("alert").textContent!);
      expect(submit).toBeDisabled();
    }
    expect(sent).toEqual([]);
    fireEvent.click(button("导出当前渠道"));
    expect(await screen.findByText("Code 1 项 · Bot 1 项")).toBeVisible();
    expect(JSON.parse(input.value).providers).toEqual([first, second]);
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent(/已导入 1\/2.*无法创建/);
    expect(JSON.parse(input.value).providers).toEqual([second]);
    fireEvent.click(submit);
    expect(await screen.findByText("已导入 1 个预设")).toBeVisible();
    expect(sent).toEqual([first, second, second]);
    expect(onImported).toHaveBeenCalledTimes(2);
    expect(submit).toBeDisabled();
  });
});

const sample = { id: "demo", name: "合成插件", kind: "mcp-server", version: "1.0", riskStatus: "active" };

describe("Plugin store", () => {
  it("keeps loading, empty, failure and partial results distinct; does not re-read accounts while filtering", async () => {
    let reads = 0;
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    const requests = vi.fn(async (path: string) => {
      if (path === "/api/roles") return json([]);
      if (path === "/api/plugins/installed") return json({ plugins: [{ ...sample, kind: "provider-auth" }] });
      if (path.endsWith("/accounts")) return json({ accounts: [] });
      if (++reads === 1) return pending;
      if (path.includes("kind=") || path.includes("q=")) return json({ items: [] });
      return json({ items: [{ ...sample, id: "next", riskStatus: "deprecated", source: { type: "npm", packageName: "example" },
        permissions: { egressAllow: ["example.invalid"], envVars: ["DEMO"] } }], acpRegistryError: "同步中断" });
    });
    vi.stubGlobal("fetch", requests);
    render(<PluginStoreModal />);
    expect(screen.getByText("正在加载插件目录…")).toBeVisible();
    expect(screen.queryByText("暂无可用插件")).toBeNull();
    await act(async () => resolve(json({ error: "网络不可用" }, 503)));
    expect(await screen.findByRole("alert")).toHaveTextContent("网络不可用");
    fireEvent.click(button("重试同步"));
    expect(await screen.findByText(/目录可能不完整/)).toBeVisible();
    expect(screen.getByText(/npm: example/)).toBeVisible();
    expect(screen.getByText("已弃用")).toBeVisible();
    expect(screen.getByText("允许访问：example.invalid")).toBeVisible();
    expect(screen.getByText("环境变量：DEMO")).toBeVisible();
    await screen.findByText("未绑定账号");
    const before = requests.mock.calls.filter(([path]) => path.endsWith("/accounts")).length;
    fireEvent.keyDown(tab("全部"), { key: "ArrowRight" });
    expect(tab("账号插件")).toHaveFocus();
    expect(await screen.findByText("没有匹配的插件")).toBeVisible();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "test" } });
    fireEvent.click(await screen.findByRole("button", { name: "清除筛选" }));
    expect(screen.getByRole("searchbox")).toHaveFocus();
    expect(tab("全部")).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("已弃用")).toBeVisible();
    expect(requests.mock.calls.filter(([path]) => path.endsWith("/accounts"))).toHaveLength(before);
  });

  it("does not post an installation to look up a withdrawn plugin's replacement", async () => {
    const requests = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === "/api/roles") return json([]);
      if (path === "/api/plugins/installed") return json({ plugins: [] });
      return json({ items: [{ ...sample, riskStatus: "withdrawn", replacementNativeAgent: "demo", riskNotice: "已停止维护" }] });
    });
    vi.stubGlobal("fetch", requests);
    render(<PluginStoreModal />);
    await waitFor(() => expect(button("查看替代")).toBeEnabled());
    fireEvent.click(button("查看替代"));
    expect(screen.getByRole("alert")).toHaveTextContent("已停止维护");
    expect(button("改用原生合规 CLI (demo)")).toBeVisible();
    expect(requests.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("keeps scope read-only after a failed role list, with a working retry and no automatic grant", async () => {
    let fail = true;
    const requests = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === "/api/roles") return fail ? json({ error: "稍后重试" }, 503) : json([{ id: "editor", name: "编辑" }]);
      if (path === "/api/plugins/installed") return json({ plugins: [{ ...sample, agents: ["editor"] }] });
      return json({ items: [] });
    });
    vi.stubGlobal("fetch", requests);
    render(<PluginStoreModal />);
    fireEvent.click(await screen.findByRole("button", { name: "作用域" }));
    const all = screen.getByRole("checkbox", { name: "全部 Agent / Bot" });
    expect(all).toBeDisabled();
    fireEvent.click(all);
    const retry = button("角色读取失败，重试");
    expect(retry).toBeEnabled();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByRole("checkbox", { name: /编辑/ })).toBeChecked();
    expect(all).toBeEnabled();
    expect(all).not.toBeChecked();
    expect(requests.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("unchecking the final role never selects every role; clearing all does not grant the first role", async () => {
    const posted: string[][] = [];
    let agents = ["editor"];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path === "/api/roles") return json([{ id: "editor", name: "编辑" }]);
      if (path === "/api/plugins/installed") return json({ plugins: [{ ...sample, agents }] });
      if (path.endsWith("/scope")) {
        agents = JSON.parse(String(init?.body)).agents;
        posted.push(agents);
        return json({});
      }
      return json({ items: [] });
    });
    render(<PluginStoreModal />);
    fireEvent.click(await screen.findByRole("button", { name: "作用域" }));
    const all = screen.getByRole("checkbox", { name: "全部 Agent / Bot" });
    const editor = screen.getByRole("checkbox", { name: /编辑/ });
    expect(editor).toBeChecked();
    fireEvent.click(editor);
    expect(await screen.findByText("未分配作用域")).toBeVisible();
    expect(all).not.toBeChecked();
    fireEvent.click(all);
    await waitFor(() => expect(all).toBeChecked());
    fireEvent.click(all);
    await screen.findByText("未分配作用域");
    expect(posted).toEqual([[], ["*"], []]);
  });

  it("never transfers a masked draft from one plugin to another", async () => {
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/roles") return json([]);
      if (path === "/api/plugins/installed") return json({ plugins: ["one", "two"].map((id) => ({ ...sample, id, kind: "provider-auth" })) });
      if (path.endsWith("/accounts")) return json({ accounts: [] });
      return json({ items: [] });
    });
    render(<PluginStoreModal />);
    const [first, second] = await screen.findAllByRole("button", { name: "录入凭据" });
    fireEvent.click(first);
    fireEvent.change(screen.getByLabelText("插件账号凭据"), { target: { value: "synthetic" } });
    fireEvent.click(second);
    expect(screen.getByLabelText("插件账号凭据")).toHaveValue("");
    expect(second).toHaveAttribute("aria-expanded", "true");
  });
});
