import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useAppStore } from "../store/app-store.ts";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { BotModeWorkspace } from "../modes/bot/BotModeWorkspace.tsx";
import { RoomStage } from "../modes/bot/RoomStage.tsx";
import { BotWorkbench } from "../modes/bot/BotWorkbench.tsx";
import { BotAppearanceModal } from "../features/bot-appearance/BotAppearanceModal.tsx";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { avatarInstancesIn, reducedMotionMatchMedia, stepAvatars } from "./avatar-svg-geometry.ts";
import { AVATAR_SHAPES, AVATAR_SHAPE_LABELS } from "../lib/bot-appearance.ts";
import { RoleCardPicker } from "../components/RoleCardPicker.tsx";
import { PairingGate } from "../components/PairingGate.tsx";
import { SettingsModal } from "../components/FlowDownKit.tsx";
import { QuotaConsoleModal } from "../components/QuotaConsoleModal.tsx";

describe("Bot workbench", () => {
  beforeEach(() => {
    useAppStore.setState({ openOverlayCount: 0, occlusionSnapshot: null });
  });

  it("archives a selected Bot out of the roster and restores it through the separate archive list", async () => {
    let archivedAt: number | undefined;
    const requests: string[] = [];
    const bot = { id: "archive-fixture", kind: "api", name: "可恢复 Bot", transport: "native", partition: "fixture" } as const;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/bots/archive-fixture" && init?.method === "PATCH") {
        archivedAt = JSON.parse(String(init.body)).archived ? 1 : undefined;
        return Response.json({ ...bot, archivedAt });
      }
      if (path === "/api/bots") return Response.json({ bots: [{ ...bot, archivedAt }], presets: [] });
      if (path === "/api/rooms") return Response.json([]);
      if (path.includes("/messages")) return Response.json({ messages: [] });
      return Response.json({});
    }));

    render(<BotModeWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: "可恢复 Bot 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档 Bot" }));
    const showArchive = await screen.findByRole("button", { name: "已归档 Bot" });
    expect(screen.queryByRole("button", { name: "可恢复 Bot 的操作" })).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Bot 顶栏" })).toBeNull();

    fireEvent.click(showArchive);
    const list = screen.getByRole("list", { name: "已归档 Bot 列表" });
    fireEvent.click(within(list).getByRole("button", { name: "恢复 可恢复 Bot" }));
    await screen.findByText("没有已归档的 Bot");
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    expect(await screen.findByRole("button", { name: "可恢复 Bot 的操作" })).toBeInTheDocument();
    expect(requests.filter((request) => request === "PATCH /api/bots/archive-fixture")).toHaveLength(2);
    expect(requests.some((request) => request.startsWith("DELETE"))).toBe(false);
  });

  afterEach(() => {
    cleanup();
    delete (window as any).CraneDesktop;
    vi.restoreAllMocks();
  });

  it("renders pinned Bots, platform groups and rooms without adding role cards to the roster", () => {
    render(
      <BotRosterSidebar
        bots={[
          { id: "hark-1", kind: "platform", presetId: "hark", name: "Hark", transport: "webview", partition: "persist:crane-bot-hark-1", pinned: true },
          { id: "hermes-1", kind: "platform", presetId: "hermes", name: "Hermes", transport: "native", partition: "persist:crane-bot-hermes-1", hermesDetected: { configDir: "/h/.hermes" } },
          { id: "coder", kind: "persona", name: "码匠", roleId: "coder", transport: "native", partition: "persist:crane-bot-coder" },
        ]}
        presets={[
          { presetId: "hark", name: "Hark", url: "https://app.hark.com", transport: "webview", description: "", accentColor: "#2563eb" },
          { presetId: "muse", name: "Meta Muse", url: "https://muse.ai", transport: "webview", description: "", accentColor: "#7c3aed" },
          { presetId: "dot", name: "ChatGPT Dot", url: "https://chatgpt.com", transport: "webview", description: "", accentColor: "#10a37f" },
          { presetId: "grok", name: "Grok Bot", url: "https://grok.com", transport: "webview", description: "", accentColor: "#111827" },
          { presetId: "antigravity-web", name: "Antigravity", url: "https://antigravity.google.com", transport: "webview", description: "", accentColor: "#d9381e" },
          { presetId: "hermes", name: "Hermes", url: "http://127.0.0.1:8642", transport: "native", description: "", accentColor: "#d97706" },
          { presetId: "cue", name: "Cue", url: "https://cue.im", transport: "webview", description: "", accentColor: "#0d9488" },
        ]}
        rooms={[{ id: "r1", title: "攻关室", members: ["coder"], created: 1 }]}
        selection={null}
        onSelect={() => {}}
        onRefresh={() => {}}
      />,
    );

    // RB2b U2: pinned Bots are compact rows with a tiny pin mark (no tiles); no 「本地 Hermes」-style status subtitle.
    expect(screen.getAllByLabelText("已置顶").length).toBeGreaterThan(0);
    expect(screen.queryByText("攻关室")).toBeNull(); // iter-1203 群聊并入项目: rooms are project sessions, not listed in the Bot list
    expect(screen.queryByText("本地 Hermes")).toBeNull();
    expect(screen.queryByRole("button", { name: /码匠/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "添加 Bot" }));
    expect(screen.getByRole("radiogroup", { name: "Bot 平台" }).querySelectorAll('[role="radio"]')).toHaveLength(8);
  });

  it("mounts Electron WebContentsView and shows capturePage occlusion snapshot when modal overlay is open", async () => {
    const mountSpy = vi.fn().mockResolvedValue({ ok: true });
    (window as any).CraneDesktop = {
      isDesktopApp: true,
      botView: { mount: mountSpy, setBounds: vi.fn(), hide: vi.fn(), reload: vi.fn(), hibernate: vi.fn() },
    };

    useAppStore.setState({
      openOverlayCount: 1,
      occlusionSnapshot: { botId: "muse-1", url: "data:image/png;base64,iVBORw0KGgo=" },
    });

    render(
      <BotStage
        bot={{ id: "muse-1", kind: "platform", name: "Meta Muse", url: "https://muse.ai", transport: "webview", partition: "persist:crane-bot-muse-1", hasProxy: true }}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    await waitFor(() => expect(mountSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("webview-occlusion-guard")).toBeInTheDocument();
    expect(screen.getByTestId("webview-occlusion-snapshot")).toHaveAttribute("src", "data:image/png;base64,iVBORw0KGgo=");
    expect(screen.getByTestId("webview-occlusion-snapshot")).toHaveAttribute("alt", "");
    act(() => useAppStore.setState({ occlusionSnapshot: { botId: "other-bot", url: "data:image/png;base64,old-account" } }));
    expect(screen.queryByTestId("webview-occlusion-snapshot")).toBeNull();
  });

  it("shows the room's finalized content and export actions alongside mention completion", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = url.includes("/events")
          ? { running: false, entries: [{ id: 1, ts: 1, from: "coder", text: "@学者 请复核 [FINAL] 共识", to: ["scholar"] }] }
          : {
              id: "r1",
              title: "架构室",
              members: ["coder", "scholar"],
              running: false,
              seal: { id: "seal-1", from: "scholar", title: "双活共识定稿", content: "通过评审", sealedAt: 2, entryId: 1 },
            };
        return { ok: true, text: async () => JSON.stringify(body) };
      }),
    );

    render(
      <RoomStage
        room={{ id: "r1", title: "架构室", members: ["coder", "scholar"], created: 1 }}
        bots={[
          { id: "coder", roleId: "coder", kind: "persona", name: "码匠", transport: "native", partition: "persist:crane-bot-coder" },
          { id: "scholar", roleId: "scholar", kind: "persona", name: "学者", transport: "native", partition: "persist:crane-bot-scholar" },
        ]}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
        onRefreshRoom={() => {}}
      />,
    );

    const seal = await screen.findByRole("region", { name: "双活共识定稿" });
    expect(seal).toHaveTextContent("通过评审");
    expect(within(seal).getByRole("button", { name: "复制" })).toBeEnabled();
    expect(within(seal).getByRole("button", { name: "Markdown" })).toBeEnabled();

    const textarea = screen.getByRole("textbox", { name: "群聊消息" });
    fireEvent.change(textarea, { target: { value: "@" } });
    expect(screen.getByRole("button", { name: "@所有人" })).toBeInTheDocument();
  });

  it("quotes an actual authorized document without rendering the old Canvas", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const content = url.includes("/files") ? { entries: [{ name: "spec.md", rel: "spec.md", kind: "file" }] }
        : { rel: "spec.md", mime: "text/markdown", text: "# 规范\nThis is an authorized document" };
      return { ok: true, text: async () => JSON.stringify(content) };
    }));
    const onQuoteToChat = vi.fn();
    render(
      <BotWorkbench
        activeBot={null}
        activeRoom={{ id: "room", title: "规划", members: ["a", "b"], created: 1, vaultMountIds: ["m"] }}
        mounts={[{ id: "m", label: "资料", rootPath: "/tmp/docs", addedAt: 1 }]}
        onMountsChanged={() => {}}
        onBotsChanged={() => {}}
        onQuoteToChat={onQuoteToChat}
      />,
    );

    expect(screen.queryByText(/示例画布文档/)).not.toBeInTheDocument();
    // R7: documents live in the capability-driven "资料" tab of the inspector.
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["概览", "工具", "资料"]);
    fireEvent.click(screen.getByRole("tab", { name: "资料" }));
    fireEvent.click(screen.getAllByText("资料").find((el) => el.getAttribute("role") !== "tab")!);
    fireEvent.click(await screen.findByRole("button", { name: "spec.md" }));
    fireEvent.click(await screen.findByRole("button", { name: "引用到对话" }));
    expect(onQuoteToChat).toHaveBeenCalledWith(expect.objectContaining({ sourceLabel: "spec.md", text: expect.stringContaining("authorized document") }));
  });

  it("offers every legacy and new shape, 11 color swatches, and a photo upload tab", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <BotAppearanceModal
        open={true}
        onClose={() => {}}
        seed="grok-1"
        botName="Grok Bot"
        currentShape="blob"
        currentColor="orange"
        onSave={onSave}
      />,
    );

    expect(screen.getByRole("heading", { name: "Bot 形象" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "内置形象" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "上传图片" })).toBeInTheDocument();

    const shapeGrid = screen.getByLabelText("Bot 形状");
    expect(shapeGrid.querySelectorAll("button")).toHaveLength(AVATAR_SHAPES.length);
    for (const shape of AVATAR_SHAPES) {
      const option = screen.getByRole("button", { name: `选择造型 ${AVATAR_SHAPE_LABELS[shape]}` });
      expect(shapeGrid).toContainElement(option);
      expect(option.querySelector(`.crane-avatar[data-shape="${shape}"]`)).not.toBeNull();
    }

    const palette = screen.getByLabelText("Bot 配色方案");
    const colorRows = palette.querySelectorAll(":scope > [data-color-row]");
    expect(colorRows).toHaveLength(2);
    expect(colorRows[0].getAttribute("data-color-row")).toBe("1");
    expect(colorRows[1].getAttribute("data-color-row")).toBe("2");
    expect(colorRows[0].querySelectorAll("button")).toHaveLength(6);
    expect(colorRows[1].querySelectorAll("button")).toHaveLength(6); // 云栖台 12-03: 12 colours = 6 + 6
    expect(palette.querySelectorAll("button")).toHaveLength(12);
    expect([...palette.children].every((el) => el.tagName === "DIV")).toBe(true);

    fireEvent.click(screen.getByLabelText("选择造型 心形"));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ avatarShape: "heart", avatar: "crane:heart:orange" }),
    ));
    // R17.7 r8: a shape-only change never sends a colour.
    expect(onSave.mock.calls[0][0]).not.toHaveProperty("avatarColor");
  });

  it("offers role cards in the Crane chat for a platform Bot", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/api/role-cards")) {
          return { ok: true, text: async () => JSON.stringify({ cards: [{ id: "guard", name: "守卫", prompt: "复核", tools: [] }] }) };
        }
        if (url.includes("/api/pool")) {
          return { ok: true, text: async () => JSON.stringify({ providers: [] }) };
        }
        return { ok: true, text: async () => JSON.stringify({ events: [], running: false }) };
      }),
    );

    render(
      <BotStage
        bot={{
          id: "grok-1",
          kind: "platform",
          presetId: "grok",
          name: "Grok Bot",
          url: "https://grok.com",
          transport: "webview",
          partition: "persist:crane-bot-grok-1",
        }}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
    fireEvent.click(screen.getByRole("button", { name: "角色卡" }));
    fireEvent.click(await screen.findByRole("button", { name: "守卫" }));
    expect(await screen.findByText(/角色卡：守卫/)).toBeInTheDocument();
  });

  it("triggers click burst motion when selecting a Bot row and preserves uploaded avatar in BotAppearanceModal", async () => {
    const onSelect = vi.fn();
    const { container } = render(
      <BotRosterSidebar
        bots={[
          { id: "grok-1", kind: "platform", presetId: "grok", name: "Grok Bot", transport: "native", partition: "persist:crane-bot-grok-1" },
        ]}
        presets={[]}
        rooms={[]}
        selection={null}
        onSelect={onSelect}
        onRefresh={() => {}}
      />,
    );

    // R17.6: roster rows use Crane's own SVG avatar (CraneBotAvatar); a click plays its poke reaction.
    expect(container.querySelector(".crane-avatar[data-poke]")).toBeNull();
    fireEvent.click(screen.getByTitle("Grok Bot"));
    expect(onSelect).toHaveBeenCalledWith({ kind: "bot", id: "grok-1" });
    expect(container.querySelector(".crane-avatar[data-poke]")).not.toBeNull();

    cleanup();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ messages: [], models: [] }) })),
    );

    render(
      <BotStage
        bot={{
          id: "grok-img",
          kind: "platform",
          presetId: "grok",
          name: "Photo Bot",
          avatar: "data:image/png;base64,iVBORw0KGgo=",
          transport: "native",
          partition: "persist:crane-bot-grok-img",
        }}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "编辑 Bot 头像" }));
    expect(await screen.findByRole("tab", { name: "上传图片" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "恢复使用 Bot 造型" })).toBeInTheDocument();
  });

  it("shares one face across the roster, header and hero while preserving greeting and poke", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ messages: [], models: [] }) })),
    );

    const bot = {
      id: "grok-greet", kind: "platform", presetId: "grok", name: "Grok Greet", transport: "native",
      partition: "persist:crane-bot-grok-greet", avatarShape: "hexagon", avatarColor: "cyan",
      avatarExpression: "curious", avatarAccessory: "glasses",
    } as const;
    const { container } = render(<>
      <BotRosterSidebar bots={[bot]} presets={[]} rooms={[]} selection={null} onSelect={() => {}} onRefresh={() => {}} />
      <BotStage bot={bot}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />
    </>);

    const heroBtn = await screen.findByRole("button", { name: "与 Grok Greet 形象互动" });
    const avatarSurfaces = [container.querySelector(".crane-bl-row-main"), screen.getByRole("button", { name: "编辑 Bot 头像" }), heroBtn];
    const avatars = avatarSurfaces.map((element) => element?.querySelector('.crane-avatar[data-shape="hexagon"][data-color="cyan"][data-expression="curious"][data-accessory="glasses"]'));
    const shape = avatars.map((face) => face?.querySelector('[data-avatar-silhouette]')?.innerHTML);
    expect(shape.every(Boolean)).toBe(true);
    expect(new Set(shape).size).toBe(1);
    expect(avatars.every((face) => Boolean(face?.querySelector('[data-avatar-accessory]')))).toBe(true);
    await waitFor(() => {
      expect(avatars[1]).toHaveAttribute("data-poke", "0");
      expect(avatars[2]).toHaveAttribute("data-poke", "0");
    });
    fireEvent.pointerDown(heroBtn);
    fireEvent.pointerUp(heroBtn);
    fireEvent.click(heroBtn);
    expect(avatars[2]).toHaveAttribute("data-poke", "1");
  });

  it("uses custom inline validation on Add Bot form without ugly browser popups and persists chosen shape/color", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      text: async () => JSON.stringify({ id: "bot-new", name: "研究助手", kind: "api", transport: "native", partition: "p", ...JSON.parse(String(init?.body || "{}")) }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const onSelect = vi.fn();

    render(
      <BotRosterSidebar
        bots={[]}
        presets={[{ presetId: "grok", name: "Grok Bot", url: "https://grok.com", transport: "webview", description: "", accentColor: "#111" }]}
        rooms={[]}
        selection={null}
        onSelect={onSelect}
        onRefresh={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加 Bot" }));
    const nameInput = screen.getByLabelText("Bot 名称");
    expect(nameInput.closest("form")).toHaveAttribute("novalidate");

    fireEvent.click(screen.getByRole("button", { name: "创建 Bot" }));
    const createRequests = () => fetchMock.mock.calls.filter(([url, init]) => url === "/api/bots" && init?.method === "POST");
    expect(createRequests()).toHaveLength(0);
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/请输入 Bot 名称/)).toBeInTheDocument();

    fireEvent.change(nameInput, { target: { value: "研究助手" } });
    expect(nameInput).toHaveAttribute("aria-invalid", "false");

    // Pick custom shape & color right during Bot creation
    fireEvent.click(screen.getByRole("button", { name: "Bot 形象" }));
    fireEvent.click(screen.getByLabelText("选择造型 星星"));
    fireEvent.click(screen.getByLabelText("选择颜色 蓝"));
    fireEvent.click(screen.getByRole("button", { name: "好奇" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "眼镜" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "眼镜" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "右单翼" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "右单翼" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "双翼" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "双翼" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "右单翼" })).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByRole("button", { name: "双翼" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "眼镜" })).toHaveAttribute("aria-pressed", "true");
    });
    const previewWings = Array.from(document.querySelectorAll(".crane-avatar-preview [data-avatar-wing]"));
    expect(previewWings.map((wing) => wing.getAttribute("data-avatar-wing"))).toEqual(["left", "right"]);
    // Appearance modal sits on top of the Add Bot dialog (R12: "+" opens a dialog); close the topmost one.
    fireEvent.click(screen.getAllByRole("button", { name: "关闭弹窗" }).at(-1)!);

    fireEvent.click(screen.getByRole("button", { name: "创建 Bot" }));
    await waitFor(() => expect(createRequests()).toHaveLength(1));
    const body = JSON.parse(String(createRequests()[0][1]?.body || "{}"));
    expect(body.avatarShape).toBe("star");
    expect(body.avatarColor).toBe("blue");
    expect(body.avatar).toBe("crane:star:blue");
    expect(body.avatarExpression).toBe("curious");
    expect(body.avatarAccessories).toEqual(["glasses", "crane-wings"]);
    expect(onSelect).toHaveBeenCalledWith({ kind: "bot", id: "bot-new" });
  });

  it("opens BotArk-style floating menu for pin, rename, appearance, group move, custom group, and delete", async () => {
    localStorage.clear();
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          method: init?.method || "GET",
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return { ok: true, text: async () => JSON.stringify({ ok: true }) };
      }),
    );
    const onSelect = vi.fn();
    const onRefresh = vi.fn();

    render(
      <BotRosterSidebar
        bots={[
          { id: "grok-1", kind: "platform", presetId: "grok", name: "Grok Bot", transport: "native", partition: "p1", group: "日常助理" },
        ]}
        presets={[]}
        rooms={[]}
        selection={{ kind: "bot", id: "grok-1" }}
        onSelect={onSelect}
        onRefresh={onRefresh}
      />,
    );

    // Create a custom group first (matching Image 2 bottom `新建分组`)
    fireEvent.click(screen.getByRole("button", { name: "新建分组" }));
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    expect(screen.getByText("请输入分组名称")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("新建分组名称"), { target: { value: "科研助手" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    expect(screen.getByText("科研助手")).toBeInTheDocument();

    // Open floating `...` menu
    fireEvent.click(screen.getByRole("button", { name: "Grok Bot 的操作" }));
    expect(screen.getByRole("menu", { name: "Grok Bot 快捷菜单" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "置顶" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "重命名" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Bot 形象" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "删除 Bot" })).toBeInTheDocument();

    // Move to newly created group
    fireEvent.click(screen.getByRole("menuitem", { name: "移动到分组" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "科研助手" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/bots/grok-1" && c.method === "PATCH" && c.body?.group === "科研助手")).toBe(true));

    // Open Bot 形象 from floating menu
    fireEvent.click(screen.getByRole("button", { name: "Grok Bot 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Bot 形象" }));
    fireEvent.click(screen.getByLabelText("选择造型 房子"));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/bots/grok-1" && c.method === "PATCH" && c.body?.avatarShape === "house")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));

    // Rename inline with validation
    fireEvent.click(screen.getByRole("button", { name: "Grok Bot 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const renameInput = screen.getByLabelText("重命名 Grok Bot");
    fireEvent.change(renameInput, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "保存新名称" }));
    expect(screen.getByText("请输入新的 Bot 名称")).toBeInTheDocument();
    fireEvent.change(renameInput, { target: { value: "Grok Pro" } });
    fireEvent.click(screen.getByRole("button", { name: "保存新名称" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/bots/grok-1" && c.method === "PATCH" && c.body?.name === "Grok Pro")).toBe(true));

    // R7: delete is undoable — the row hides at once, DELETE is sent only after the undo window.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole("button", { name: "Grok Bot 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除 Bot" }));
    expect(onSelect).toHaveBeenCalledWith(null);
    expect(useAppStore.getState().pendingDeletes).toContain("grok-1");
    expect(useAppStore.getState().toasts.some((t) => t.actionLabel === "撤销")).toBe(true);
    expect(calls.some((c) => c.url === "/api/bots/grok-1" && c.method === "DELETE")).toBe(false);
    await vi.advanceTimersByTimeAsync(8100);
    await waitFor(() => expect(calls.some((c) => c.url === "/api/bots/grok-1" && c.method === "DELETE")).toBe(true));
    vi.useRealTimers();
    useAppStore.setState({ pendingDeletes: [], toasts: [] });
  });

  // R1-13: the Canvas BotMotionAvatar is gone; the same contract is asserted on the SVG CraneBotAvatar, whose motion
  // comes from the shared idle engine (avatar/idleEngine.ts). `still` replaces isPaused; reduced motion keeps blinks only.
  it("animates an untouched CraneBotAvatar on idle frames and respects still & prefers-reduced-motion", () => {
    const { container, rerender } = render(<CraneBotAvatar seed="alive-bot" size={30} />);
    const host = container.querySelector(".crane-avatar") as HTMLElement;
    const wrap = host.querySelector(".crane-avatar-wrap") as HTMLElement;
    expect(host.dataset.motion).toBe("full");
    expect(host.dataset.static).toBe("false");
    expect(avatarInstancesIn(container)).toHaveLength(1);

    stepAvatars(container, 0.25);
    const breath1 = wrap.style.transform;
    expect(breath1).toMatch(/scale\(/);
    stepAvatars(container, 0.75);
    expect(wrap.style.transform).toMatch(/scale\(/);
    expect(wrap.style.transform).not.toBe(breath1);
    expect(host.getAttribute("data-poke")).toBeNull();

    rerender(<CraneBotAvatar seed="alive-bot" size={30} still />);
    expect(host.dataset.motion).toBe("none");
    expect(host.dataset.static).toBe("true");
    expect(avatarInstancesIn(container)).toHaveLength(0);
    expect(wrap.style.transform).toBe("");
    const lids = () => [...host.querySelectorAll(".crane-avatar-lid, .crane-avatar-pupil")].map((el) => el.getAttribute("transform"));
    expect(lids().every((t) => t === null)).toBe(true);

    cleanup();
    const followRender = render(<CraneBotAvatar seed="follow-idle" size={72} follow="global" />);
    const followWrap = followRender.container.querySelector(".crane-avatar-wrap") as HTMLElement;
    stepAvatars(followRender.container, 1);
    const b1 = followWrap.style.transform;
    stepAvatars(followRender.container, 3.2);
    expect(followWrap.style.transform).not.toBe(b1);

    vi.stubGlobal("matchMedia", vi.fn(reducedMotionMatchMedia(true)));
    cleanup();
    const reduced = render(<CraneBotAvatar seed="reduced-bot" size={30} />);
    const reducedHost = reduced.container.querySelector(".crane-avatar") as HTMLElement;
    // 动画迭代 (iter-1203, user spec): reduced motion = a still frame, the lids included (was: blinks kept)
    expect(reducedHost.dataset.motion).toBe("none");
    expect(reducedHost.dataset.static).toBe("true");
    expect(avatarInstancesIn(reduced.container)).toHaveLength(0);
    stepAvatars(reduced.container, 12);
    expect((reducedHost.querySelector(".crane-avatar-wrap") as HTMLElement).style.transform).toBe("");
    expect(reducedHost.querySelector(".crane-avatar-lid")?.getAttribute("transform")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("rolls back optimistic BotAppearanceModal changes on save failure and supports keyboard menu navigation", async () => {
    localStorage.clear();
    const failingSave = vi.fn().mockRejectedValue(new Error("网络保存失败"));
    render(
      <BotAppearanceModal
        open={true}
        onClose={() => {}}
        seed="rollback-bot"
        botName="Rollback Bot"
        currentShape="blob"
        currentColor="orange"
        onSave={failingSave}
      />,
    );

    const starBtn = screen.getByLabelText("选择造型 星星");
    const blobBtn = screen.getByLabelText("选择造型 圆形");
    expect(blobBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(starBtn);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("网络保存失败"));
    expect(blobBtn).toHaveAttribute("aria-pressed", "true");
    expect(starBtn).toHaveAttribute("aria-pressed", "false");

    cleanup();

    render(
      <BotRosterSidebar
        bots={[
          { id: "grok-1", kind: "platform", presetId: "grok", name: "Grok Bot", transport: "native", partition: "p1" },
        ]}
        presets={[]}
        rooms={[]}
        selection={null}
        onSelect={() => {}}
        onRefresh={() => {}}
      />,
    );

    // Reserved group name "Bot" is rejected cleanly
    fireEvent.click(screen.getByRole("button", { name: "新建分组" }));
    fireEvent.change(screen.getByLabelText("新建分组名称"), { target: { value: "Bot" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    expect(screen.getByText(/系统保留分组/)).toBeInTheDocument();
    // R12: the group form is a dialog now; it stays open on error and counts as an overlay until closed.
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "取消新建分组" }));
    expect(useAppStore.getState().openOverlayCount).toBe(0);

    // Floating menu keyboard navigation (ArrowUp from menu hits last item `删除 Bot`, Escape closes & decrements overlay count).
    // R2b-1: the Menu primitive focuses the first item on open and roves from the focused item (keys go to the focused
    // element, as in a browser), instead of a document-wide listener; the wrap-around order is unchanged.
    fireEvent.click(screen.getByRole("button", { name: "Grok Bot 的操作" }));
    expect(useAppStore.getState().openOverlayCount).toBe(1);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "置顶" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "删除 Bot" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "置顶" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(useAppStore.getState().openOverlayCount).toBe(0);
  });

  it("validates RoomStage debate turns, BotWorkbench forms, RoleCardPicker, PairingGate, QuotaConsole, and SettingsModal without native tooltips", async () => {
    // 1. RoomStage debate turns typing ("12") & invalid turn count + empty seal feedback
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ running: false, entries: [] }) })),
    );
    render(
      <RoomStage
        room={{ id: "r2", title: "设计室", members: ["a", "b"], created: 1 }}
        bots={[]}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
        onRefreshRoom={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: /定稿交付/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "结构化辩论" }));
    const turnsInput = screen.getByLabelText("预算轮次");
    fireEvent.change(turnsInput, { target: { value: "1" } });
    expect(turnsInput).toHaveValue("1");
    fireEvent.change(turnsInput, { target: { value: "12" } });
    expect(turnsInput).toHaveValue("12");
    fireEvent.change(turnsInput, { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("辩论议题"), { target: { value: "讨论架构" } });
    fireEvent.click(screen.getByRole("button", { name: "开始交接辩论" }));
    expect(screen.getByText(/预算轮次需为 2–40 的整数/)).toBeInTheDocument();

    cleanup();

    // 2. BotWorkbench Hermes URL + DS Bot port/token + Slack Socket Mode inline validation
    render(
      <BotWorkbench
        activeBot={{ id: "h1", kind: "platform", presetId: "hermes", name: "Hermes", transport: "native", partition: "p" }}
        activeRoom={null}
        mounts={[]}
        onMountsChanged={() => {}}
        onBotsChanged={() => {}}
        onQuoteToChat={() => {}}
      />,
    );
    const hermesUrl = screen.getByLabelText("API 地址");
    fireEvent.change(hermesUrl, { target: { value: "not-a-url" } });
    fireEvent.click(screen.getByRole("button", { name: "测试并连接" }));
    expect(hermesUrl).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/请输入有效的 HTTP\/HTTPS 地址/)).toBeInTheDocument();

    cleanup();

    // 3. RoleCardPicker inline validation
    render(<RoleCardPicker value={null} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "角色卡" }));
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    fireEvent.click(screen.getByRole("button", { name: "保存并使用" }));
    expect(screen.getByText("请输入角色卡名称")).toBeInTheDocument();
    expect(screen.getByText("请输入角色卡提示词")).toBeInTheDocument();

    cleanup();

    // 4. PairingGate inline validation
    render(<PairingGate onPaired={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "验证并进入工作台" }));
    expect(screen.getByText(/请输入一次性配对码/)).toBeInTheDocument();

    cleanup();

    // 5. QuotaConsoleModal failed provider test renders error banner (NOT success banner) + invalid URL FieldError
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/api/pool/p1/test")) return { ok: true, text: async () => JSON.stringify({ ok: false, error: "Invalid API key" }) };
        if (url.includes("/api/pool")) {
          return {
            ok: true,
            text: async () => JSON.stringify({
              presets: [{ id: "openai", name: "OpenAI" }],
              providers: [{ id: "p1", name: "OpenAI", protocol: "openai", mode: "rotate", keys: ["k"] }],
            }),
          };
        }
        return { ok: true, text: async () => JSON.stringify({}) };
      }),
    );
    useAppStore.setState({ mode: "code", quotaOpen: true });
    render(<QuotaConsoleModal />);
    expect(screen.getByRole("heading", { name: "Code 算力舱与额度 (Ctrl+U)" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /API 渠道/ }));
    fireEvent.click(screen.getByRole("button", { name: /自定义接口地址/ }));
    const baseUrlInput = await screen.findByLabelText("自定义 Base URL");
    fireEvent.change(baseUrlInput, { target: { value: "ftp://bad" } });
    fireEvent.click(screen.getByRole("button", { name: /添加 API 渠道/ }));
    expect(screen.getByText(/自定义 Base URL 需以 http:\/\/ 或 https:\/\/ 开头/)).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "测试" }));
    await waitFor(() => {
      const errorBanner = screen.getAllByRole("alert").find((el) => el.getAttribute("data-tone") === "error");
      expect(errorBanner).toBeTruthy();
      expect(errorBanner).toHaveTextContent(/Invalid API key/);
    });
    useAppStore.setState({ quotaOpen: false });

    cleanup();

    // 6. SettingsModal invalid JSON theme shows error tone (NOT success tone)
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({}) })));
    useAppStore.setState({ settingsOpen: true });
    const settingsRender = render(<SettingsModal />);
    // R2b-1 (BU-01): Dialog renders into <body> through a portal, so its content is under baseElement, not container.
    const fileInput = settingsRender.baseElement.querySelector('dialog input[type="file"][accept*=".json"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    expect(settingsRender.container.contains(fileInput)).toBe(false);
    const badFile = new File(["{not-json"], "bad.json", { type: "application/json" });
    Object.defineProperty(badFile, "text", { value: async () => "{not-json" });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    await waitFor(() => {
      const alertBanner = screen.getByRole("alert");
      expect(alertBanner).toHaveAttribute("data-tone", "error");
      expect(alertBanner).toHaveTextContent(/主题 JSON 解析失败/);
    });
    useAppStore.setState({ settingsOpen: false });
  });

  it("Round 1 continuous scenario: Bot A send with quote -> switch to B draft+quote -> drop receipt -> return to A reconciles without duplicate POST", async () => {
    localStorage.clear();
    localStorage.setItem("crane_bot_conversation", JSON.stringify({ kind: "bot", id: "bot-a" }));
    localStorage.setItem(
      "crane_bot_quotes",
      JSON.stringify({
        "bot:bot-a:default": [{ id: "q-a1", sourceLabel: "Quote Q1", text: "Body Q1" }],
        "bot:bot-b:default": [{ id: "q-b1", sourceLabel: "Quote Q2", text: "Body Q2" }],
      }),
    );

    const enc = new TextEncoder();
    let botAChatCalls = 0;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let reconcilePhase: "uncertain" | "done" = "uncertain";
    let botAMessages: Array<{ id: string; type: "user" | "assistant"; text: string }> = [];

    const bots = [
      { id: "bot-a", kind: "platform", presetId: "grok", name: "Bot A", transport: "native", partition: "persist:crane-bot-a" },
      { id: "bot-b", kind: "platform", presetId: "grok", name: "Bot B", transport: "native", partition: "persist:crane-bot-b" },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const jsonRes = (data: unknown) => ({ ok: true, text: async () => JSON.stringify(data) });
        if (url === "/api/bots") return jsonRes({ bots, presets: [] });
        if (url === "/api/rooms") return jsonRes([]);
        if (url === "/api/vault/mounts") return jsonRes({ mounts: [] });
        if (url.includes("/api/role-cards")) return jsonRes({ cards: [] });
        if (url.includes("/api/bots/bot-a/messages")) return jsonRes({ messages: botAMessages, running: false });
        if (url.includes("/api/bots/bot-b/messages")) return jsonRes({ messages: [], running: false });
        if (url.includes("/models")) return jsonRes({ models: [] });
        if (url === "/api/bots/bot-a/chat") {
          botAChatCalls++;
          return {
            ok: true,
            status: 200,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                streamController = controller;
                controller.enqueue(enc.encode('data: {"type":"accepted"}\n\n'));
              },
            }),
          };
        }
        if (url.includes("/api/bots/bot-a/deliveries/") && url.endsWith("/reconcile") && init?.method === "POST") {
          if (reconcilePhase === "uncertain") {
            return jsonRes({ record: { status: "uncertain" }, running: false });
          }
          botAMessages = [
            { id: "srv-u1", type: "user", text: "[引用 Quote Q1]\nBody Q1\n\nSend to A" },
            { id: "srv-a1", type: "assistant", text: "Reconciled answer from A" },
          ];
          return jsonRes({ record: { status: "done", text: "Reconciled answer from A" }, running: false });
        }
        return jsonRes({});
      }),
    );

    render(<BotModeWorkspace />);

    const inputA = await screen.findByPlaceholderText("发消息给 Bot A…");
    expect(screen.getByText("Quote Q1")).toBeInTheDocument();
    fireEvent.change(inputA, { target: { value: "Send to A" } });
    fireEvent.click(screen.getByRole("button", { name: "发送 Bot 消息" }));

    await waitFor(() => expect(botAChatCalls).toBe(1));
    await waitFor(() => expect(streamController).not.toBeNull());
    expect(screen.queryByText("Quote Q1")).not.toBeInTheDocument();

    // Immediately switch to Bot B while Bot A's stream is still in flight
    fireEvent.click(screen.getByTitle("Bot B"));
    const inputB = await screen.findByPlaceholderText("发消息给 Bot B…");
    expect(screen.getByText("Quote Q2")).toBeInTheDocument();
    fireEvent.change(inputB, { target: { value: "Draft kept on Bot B" } });

    // Simulate Bot A losing receipt without a done frame (server already received & completed later)
    streamController!.close();
    await new Promise((r) => setTimeout(r, 30));

    // Return to Bot A: should auto-reconcile (showing uncertain badge first) without a second chat POST
    fireEvent.click(screen.getByTitle("Bot A"));
    expect(await screen.findByText("送达状态待确认")).toBeInTheDocument();
    expect(botAChatCalls).toBe(1);

    // Re-reconcile now that upstream finished
    reconcilePhase = "done";
    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    expect(await screen.findByText("Reconciled answer from A")).toBeInTheDocument();
    expect(botAChatCalls).toBe(1);

    // Return to Bot B: draft and Quote Q2 remain intact
    fireEvent.click(screen.getByTitle("Bot B"));
    const restoredB = (await screen.findByPlaceholderText("发消息给 Bot B…")) as HTMLTextAreaElement;
    expect(restoredB.value).toBe("Draft kept on Bot B");
    expect(screen.getByText("Quote Q2")).toBeInTheDocument();
  });

  it("isolates composer drafts per Hermes native sessionId under the same Bot", async () => {
    localStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ messages: [], models: [] }) })),
    );

    const bot = { id: "hermes-1", kind: "platform" as const, presetId: "hermes", name: "Hermes", transport: "native" as const, partition: "persist:h1" };
    const { rerender } = render(
      <BotStage
        bot={bot}
        hermes={{ configuration: { baseUrl: "http://127.0.0.1:8642", sessionId: "sess-alpha" } }}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    const boxAlpha = (await screen.findByLabelText("Bot 消息")) as HTMLTextAreaElement;
    fireEvent.change(boxAlpha, { target: { value: "alpha native draft" } });

    rerender(
      <BotStage
        bot={bot}
        hermes={{ configuration: { baseUrl: "http://127.0.0.1:8642", sessionId: "sess-beta" } }}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    const boxBeta = (await screen.findByLabelText("Bot 消息")) as HTMLTextAreaElement;
    expect(boxBeta.value).toBe("");
    fireEvent.change(boxBeta, { target: { value: "beta native draft" } });

    rerender(
      <BotStage
        bot={bot}
        hermes={{ configuration: { baseUrl: "http://127.0.0.1:8642", sessionId: "sess-alpha" } }}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    const boxAlphaRestored = (await screen.findByLabelText("Bot 消息")) as HTMLTextAreaElement;
    expect(boxAlphaRestored.value).toBe("alpha native draft");
  });
});
