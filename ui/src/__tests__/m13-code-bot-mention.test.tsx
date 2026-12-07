import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { UnifiedComposer } from "../modes/agent/UnifiedComposer.tsx";
import { BotMentionMenu } from "../components/BotMentionMenu.tsx";
import { BotModeWorkspace } from "../modes/bot/BotModeWorkspace.tsx";
import { BotRosterSidebar } from "../modes/bot/BotRosterSidebar.tsx";
import { BotStage } from "../modes/bot/BotStage.tsx";
import { useAppStore } from "../store/app-store.ts";
import type { BotItem } from "../lib/types/bot.ts";

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

const GROK_BOT: BotItem = {
  id: "grok-1",
  kind: "platform",
  presetId: "grok",
  name: "Grok Bot",
  description: "深度分析",
  transport: "native",
  partition: "persist:crane-bot-grok-1",
  derivedSessions: [
    {
      id: "sub-1",
      botId: "grok-1",
      title: "审查登录边界",
      scope: "session:sub-1",
      derivedFromThreadId: "coder/s9",
      derivedFromThreadTitle: "认证重构",
      lastActivity: "已发现 2 个边界问题",
      createdAt: 1000,
      updatedAt: 2000,
    },
  ],
};

const PERSONA_BOT: BotItem = {
  id: "persona-coder",
  kind: "persona",
  name: "码匠Persona",
  transport: "native",
  partition: "persist:crane-bot-persona-coder",
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("crane_token", "test-token");
  useAppStore.setState({
    mode: "code",
    workspaceRevision: 0,
    toasts: [],
    pendingNavigation: null,
    pendingDeletes: [],
    current: { code: null, bot: null },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M1.3 F7 — @bot mention in UnifiedComposer", () => {
  it("opens accessible @bot listbox excluding persona bots, inserts via keyboard, and dispatches to mention-bot", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      if (url === "/api/bots") return ok({ bots: [GROK_BOT, PERSONA_BOT], presets: [] });
      if (url === "/api/threads/coder/s9/mention-bot" && init?.method === "POST") {
        return ok({
          botId: "grok-1",
          session: {
            id: "sub-99",
            botId: "grok-1",
            title: "请审查这段代码",
            scope: "session:sub-99",
            derivedFromThreadId: "coder/s9",
            derivedFromThreadTitle: "T",
            createdAt: 10,
            updatedAt: 10,
          },
        }, 201);
      }
      return ok({ cards: [], entries: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSend = vi.fn(async () => {});
    render(
      <UnifiedComposer
        thread={{ key: "coder/s9", roleId: "coder", sessionId: "s9", title: "T", updated: 1, running: false }}
        reviewComments={[]}
        runtime={null}
        running={false}
        onRuntimeUpdated={() => {}}
        onProjectUpdated={() => {}}
        onRemoveComment={() => {}}
        onClearComments={() => {}}
        onSend={onSend}
        onCancel={async () => {}}
      />,
    );

    const box = screen.getByRole("textbox", { name: "开发指令" }) as HTMLTextAreaElement;
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/bots", expect.anything()));

    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });
    const listbox = await screen.findByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("@Grok Bot");
    expect(listbox).not.toHaveTextContent("码匠Persona");
    expect(box).toHaveAttribute("aria-expanded", "true");
    expect(box).toHaveAttribute("aria-controls", listbox.id);

    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("@Grok Bot ");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();

    // Empty prompt validation
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText(/请输入要发送给 @Grok Bot 的内容/)).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();

    // Submit with prompt -> calls mention-bot, refreshes workspace, pushes toast with 查看 CTA
    fireEvent.change(box, { target: { value: "@Grok Bot 请审查这段代码", selectionStart: 17 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/threads/coder/s9/mention-bot",
      expect.objectContaining({ method: "POST" }),
    ));
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe("");
    expect(useAppStore.getState().workspaceRevision).toBe(1);

    const toast = useAppStore.getState().toasts.find((t) => t.actionLabel === "查看");
    expect(toast).toBeTruthy();
    toast?.onAction?.();
    expect(useAppStore.getState().mode).toBe("bot");
    expect(useAppStore.getState().pendingNavigation?.target).toEqual({
      kind: "bot",
      botId: "grok-1",
      sessionId: "sub-99",
    });
  });

  it("does not hijack normal Code prompts containing @Injectable, @param, @scope/pkg, or unknown @foo", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      if (url === "/api/bots") return ok({ bots: [GROK_BOT], presets: [] });
      return ok({ cards: [], entries: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSend = vi.fn(async () => {});
    render(
      <UnifiedComposer
        thread={{ key: "coder/s9", roleId: "coder", sessionId: "s9", title: "T", updated: 1, running: false }}
        reviewComments={[]}
        runtime={null}
        running={false}
        onRuntimeUpdated={() => {}}
        onProjectUpdated={() => {}}
        onRemoveComment={() => {}}
        onClearComments={() => {}}
        onSend={onSend}
        onCancel={async () => {}}
      />,
    );

    const box = screen.getByRole("textbox", { name: "开发指令" }) as HTMLTextAreaElement;
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/bots", expect.anything()));

    for (const prompt of [
      "@Injectable() export class AuthService {}",
      "@param userId the id",
      "@scope/pkg needs upgrade",
      "@unknown please help",
      "请对比 @Grok Bot 的结论",
    ]) {
      fireEvent.change(box, { target: { value: prompt, selectionStart: prompt.length } });
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: prompt })));
    }
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/mention-bot"))).toBe(false);
  });

  it("preserves attached references, images, and reviewComments when dispatching @bot", async () => {
    localStorage.setItem("crane_code_refs:coder/s9", JSON.stringify(["src/auth.ts"]));
    localStorage.setItem("crane_code_imgs:coder/s9", JSON.stringify(["uploads/diagram.png"]));

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      if (url === "/api/bots") return ok({ bots: [GROK_BOT], presets: [] });
      if (url === "/api/threads/coder/s9/mention-bot" && init?.method === "POST") {
        return ok({
          botId: "grok-1",
          session: {
            id: "sub-attach",
            botId: "grok-1",
            title: "先看下这个问题",
            scope: "session:sub-attach",
            derivedFromThreadId: "coder/s9",
            derivedFromThreadTitle: "T",
            createdAt: 10,
            updatedAt: 10,
          },
        }, 201);
      }
      return ok({ cards: [], entries: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSend = vi.fn(async () => {});
    const onClearComments = vi.fn();
    render(
      <UnifiedComposer
        thread={{ key: "coder/s9", roleId: "coder", sessionId: "s9", title: "T", updated: 1, running: false }}
        reviewComments={[{ id: "rc-1", file: "src/app.ts", line: 12, comment: "检查空指针", createdAt: 1 }]}
        runtime={null}
        running={false}
        onRuntimeUpdated={() => {}}
        onProjectUpdated={() => {}}
        onRemoveComment={() => {}}
        onClearComments={onClearComments}
        onSend={onSend}
        onCancel={async () => {}}
      />,
    );

    const box = screen.getByRole("textbox", { name: "开发指令" }) as HTMLTextAreaElement;
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/bots", expect.anything()));

    expect(screen.getByText("src/auth.ts")).toBeInTheDocument();
    expect(screen.getByText("diagram.png")).toBeInTheDocument();
    expect(screen.getByText("src/app.ts:12")).toBeInTheDocument();

    fireEvent.change(box, { target: { value: "@Grok Bot 先看下这个问题", selectionStart: 17 } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/threads/coder/s9/mention-bot",
      expect.objectContaining({ method: "POST" }),
    ));
    expect(onSend).not.toHaveBeenCalled();
    expect(onClearComments).not.toHaveBeenCalled();
    expect(box.value).toBe("");
    expect(screen.getByText("src/auth.ts")).toBeInTheDocument();
    expect(screen.getByText("diagram.png")).toBeInTheDocument();
    expect(screen.getByText("src/app.ts:12")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("crane_code_refs:coder/s9") ?? "[]")).toEqual(["src/auth.ts"]);
    expect(JSON.parse(localStorage.getItem("crane_code_imgs:coder/s9") ?? "[]")).toEqual(["uploads/diagram.png"]);
  });

  it("displays accountHandle in BotMentionMenu when multiple visible Bots share the same name", () => {
    const dupA: BotItem = { ...GROK_BOT, id: "grok-a", name: "SharedBot", accountHandle: "@alice" };
    const dupB: BotItem = { ...GROK_BOT, id: "grok-b", name: "SharedBot", accountHandle: "@bob" };
    const unique: BotItem = { ...GROK_BOT, id: "other-c", name: "OtherBot", accountHandle: "@charlie" };
    render(<BotMentionMenu bots={[dupA, dupB, unique]} onSelect={() => {}} />);

    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveTextContent("@alice");
    expect(options[1]).toHaveTextContent("@bob");
    expect(options[2]).not.toHaveTextContent("@charlie");
  });
});

describe("M1.3 F7 — BotRosterSidebar, BotModeWorkspace & BotStage derived sub-sessions", () => {
  it("renders derived sessions nested under parent Bot with single active row and scoped fetch/send", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
      if (url === "/api/bots") return ok({ bots: [GROK_BOT], presets: [] });
      if (url === "/api/rooms") return ok([]);
      if (url === "/api/roles") return ok([]);
      if (url.startsWith("/api/bots/grok-1/messages?sessionId=sub-1")) {
        return ok({
          messages: [
            { id: "m1", type: "user", text: "审查登录边界", ts: 1001 },
            { id: "m2", type: "assistant", text: "已发现 2 个边界问题", ts: 1002 },
          ],
          running: false,
          sessionId: "sub-1",
        });
      }
      if (url.startsWith("/api/bots/grok-1/messages")) {
        return ok({ messages: [], running: false });
      }
      if (url === "/api/bots/grok-1/models") return ok({ models: [] });
      if (url.startsWith("/api/bots/grok-1/deliveries")) return ok({ deliveries: [], running: false });
      return ok({});
    });
    vi.stubGlobal("fetch", fetchMock);

    useAppStore.setState({ mode: "bot" });
    render(<BotModeWorkspace active />);

    const group = await screen.findByRole("group", { name: "Grok Bot 的派生会话" });
    const subBtn = within(group).getByRole("button", { name: "审查登录边界" });
    expect(subBtn).toBeInTheDocument();

    // Initially parent Bot is active; sub-session is not active.
    const parentRowBtn = document.querySelector(".crane-bl-roster-row .crane-bl-row-main") as HTMLElement;
    expect(parentRowBtn).toHaveAttribute("aria-current", "page");
    expect(subBtn).not.toHaveAttribute("aria-current", "page");

    fireEvent.click(subBtn);

    await waitFor(() => {
      expect(within(screen.getByRole("group", { name: "Grok Bot 的派生会话" })).getByRole("button", { name: "审查登录边界" }))
        .toHaveAttribute("aria-current", "page");
    });
    expect(parentRowBtn).not.toHaveAttribute("aria-current", "page");
    expect(document.querySelectorAll('[aria-current="page"]')).toHaveLength(1);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/bots/grok-1/messages?sessionId=sub-1", expect.anything()));
    expect(await screen.findByText("已发现 2 个边界问题")).toBeInTheDocument();

    // Origin link back to Code thread is clickable.
    const originBtn = screen.getByRole("button", { name: /来自 Code「认证重构」/ });
    fireEvent.click(originBtn);
    expect(useAppStore.getState().mode).toBe("code");
    expect(useAppStore.getState().pendingNavigation?.target).toEqual({
      kind: "code",
      roleId: "coder",
      sessionId: "s9",
    });
  });

  it("supports search filtering and deleting derived sub-sessions in BotRosterSidebar", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      if (url === "/api/roles") return ok([]);
      if (url === "/api/bots/grok-1/sessions/sub-1" && init?.method === "DELETE") return ok({ ok: true });
      return ok({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSelect = vi.fn();
    const onRefresh = vi.fn();
    render(
      <BotRosterSidebar
        embedded
        externalSearch="边界"
        bots={[GROK_BOT]}
        presets={[]}
        rooms={[]}
        selection={{ kind: "bot", id: "grok-1", sessionId: "sub-1" }}
        onSelect={onSelect}
        onRefresh={onRefresh}
      />,
    );

    const delBtn = screen.getByRole("button", { name: "删除派生会话 审查登录边界" });
    fireEvent.click(delBtn);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/bots/grok-1/sessions/sub-1",
      expect.objectContaining({ method: "DELETE" }),
    ));
    expect(onSelect).toHaveBeenCalledWith({ kind: "bot", id: "grok-1" });
    expect(onRefresh).toHaveBeenCalled();
  });

  it("BotStage sends scoped chat payload when sessionIdOverride is provided", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
      if (url.startsWith("/api/bots/grok-1/messages?sessionId=sub-1")) return ok({ messages: [], running: false });
      if (url === "/api/bots/grok-1/models") return ok({ models: [] });
      if (url.startsWith("/api/bots/grok-1/deliveries")) return ok({ deliveries: [], running: false });
      if (url === "/api/bots/grok-1/chat") {
        return new Response('data: {"type":"done","text":"收到","status":"done","requestId":"r1"}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return ok({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <BotStage
        bot={GROK_BOT}
        sessionIdOverride="sub-1"
        derivedSession={GROK_BOT.derivedSessions![0]}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    const input = await screen.findByRole("textbox", { name: "Bot 消息" });
    fireEvent.change(input, { target: { value: "再确认一下" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      const chatCall = fetchMock.mock.calls.find(([u]) => String(u) === "/api/bots/grok-1/chat");
      expect(chatCall).toBeTruthy();
      expect(JSON.parse(String(chatCall?.[1]?.body))).toMatchObject({
        text: "再确认一下",
        sessionId: "sub-1",
      });
    });
  });

  it("BotStage renders BotChat (not archive or 连接 Hermes) for derived sub-session on BotArk-archived / unconfigured Hermes Bot", async () => {
    const hermesArchivedBot: BotItem = {
      id: "hermes-botark-1",
      kind: "platform",
      presetId: "hermes",
      migratedFrom: "botark",
      name: "Hermes Bot",
      transport: "native",
      partition: "persist:crane-bot-hermes-botark-1",
      derivedSessions: [
        {
          id: "sub-h1",
          botId: "hermes-botark-1",
          title: "远端超时诊断",
          scope: "session:sub-h1",
          derivedFromThreadId: "coder/s9",
          derivedFromThreadTitle: "网关修复",
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
      if (url === "/api/bots/hermes-botark-1/messages?sessionId=sub-h1") {
        return ok({
          messages: [
            { id: "u1", type: "user", text: "检查连接", ts: 1001 },
            { id: "e1", type: "error", text: "connect the Hermes API server in the Bot inspector", ts: 1002 },
          ],
          running: false,
          sessionId: "sub-h1",
        });
      }
      if (url === "/api/bots/hermes-botark-1/models") return ok({ models: [] });
      if (url.startsWith("/api/bots/hermes-botark-1/deliveries")) return ok({ deliveries: [], running: false });
      return ok({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <BotStage
        bot={hermesArchivedBot}
        hermes={null}
        sessionIdOverride="sub-h1"
        derivedSession={hermesArchivedBot.derivedSessions![0]}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    expect(await screen.findByText("connect the Hermes API server in the Bot inspector")).toBeInTheDocument();
    expect(screen.queryByText("连接 Hermes")).toBeNull();
    expect(screen.queryByRole("group", { name: "Hermes 对话来源" })).toBeNull();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("local=1"))).toBe(false);
    expect(fetchMock).toHaveBeenCalledWith("/api/bots/hermes-botark-1/messages?sessionId=sub-h1", expect.anything());
  });

  it("BotStage scopes crane:bot-running events to matching sessionIdOverride", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
      if (url.startsWith("/api/bots/grok-1/messages")) return ok({ messages: [], running: false });
      if (url === "/api/bots/grok-1/models") return ok({ models: [] });
      if (url.startsWith("/api/bots/grok-1/deliveries")) return ok({ deliveries: [], running: false });
      return ok({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const archivedHermes: BotItem = {
      ...GROK_BOT,
      presetId: "hermes",
      migratedFrom: "botark",
    };

    const { container } = render(
      <BotStage
        bot={archivedHermes}
        hermes={{ configuration: { baseUrl: "http://127.0.0.1:9999" }, running: false }}
        sessionIdOverride="sub-1"
        derivedSession={GROK_BOT.derivedSessions![0]}
        pendingQuotes={[]}
        onRemoveQuote={() => {}}
        onClearQuotes={() => {}}
      />,
    );

    await screen.findByRole("textbox", { name: "Bot 消息" });
    expect(container.querySelector(".crane-bc-sub [role='radiogroup']")).toBeNull();

    // Main-session running event must NOT leak into sub-session BotStage running state, and vice versa.
    act(() => {
      window.dispatchEvent(new CustomEvent("crane:bot-running", { detail: { botId: archivedHermes.id, running: true } }));
    });
    expect(screen.queryByRole("button", { name: "停止生成" })).toBeNull();
  });
});
