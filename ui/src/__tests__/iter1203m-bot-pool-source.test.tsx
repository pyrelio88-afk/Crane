// iter-1203 P0-3 界面：Bot 的认证来源可以选「号池」：只列出已对这个 Bot 放行的渠道，可选具体 Key / 登录账号 / 模型；
// 没放行的渠道可以逐个「放行」；Bot 专用 API 保留，并可一键（确认后）迁入号池。合成数据。
// 统一号池：服务端的 closed 只含「Bot」用途且还没对这个 Bot 放行的渠道；归 Code 的渠道放行会被拒绝（400），界面原样显示原因。
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BotComputeSection } from "../modes/bot/BotWorkbench.tsx";

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

const OPTIONS = {
  providers: [{ id: "relay", name: "Relay", protocol: "openai", defaultModel: "m", models: ["m", "m-pro"],
    keys: [{ id: "k1", name: "主 Key", hint: "aaaa", enabled: true }, { id: "k2", name: "备用 Key", hint: "bbbb", enabled: true }],
    accounts: [{ id: "a1", name: "Plus 账号", enabled: true }] }],
  closed: [{ id: "other", name: "Other Relay" }],
};

function stub() {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/bot-compute/capabilities") return jsonRes({ clis: [], nodeVersion: "v22", platform: "linux", arch: "x64", sshAvailable: false, instabox: { cliInstalled: false, guideCommand: "", specs: "" } });
    if (url === "/api/bots/b1/pool-options") return jsonRes(OPTIONS);
    return jsonRes({ ok: true, bot: {} });
  }));
  return calls;
}
const bodyOf = (calls: Array<{ url: string; init?: RequestInit }>, url: string) => JSON.parse(String(calls.filter((c) => c.url === url && c.init?.method).at(-1)!.init!.body));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Bot credential source: 号池", () => {
  it("lists only opened channels, groups API Key / 登录账号, and saves the exact channel / key / model", async () => {
    const calls = stub();
    render(<BotComputeSection bot={{ id: "b1", name: "B", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any} onChanged={() => {}} />);
    const source = screen.getByLabelText("检查器认证来源") as HTMLSelectElement;
    expect([...source.options].map((o) => o.value)).toContain("pool");
    fireEvent.change(source, { target: { value: "pool" } });
    const channel = await screen.findByLabelText("检查器号池渠道") as HTMLSelectElement;
    await waitFor(() => expect([...channel.options].map((o) => o.value)).toEqual(["", "relay"]));
    fireEvent.change(channel, { target: { value: "relay" } });
    const cred = screen.getByLabelText("检查器号池账号") as HTMLSelectElement;
    expect(within(cred).getAllByRole("group").map((g) => g.getAttribute("label"))).toEqual(["API Key", "登录账号"]);
    fireEvent.change(cred, { target: { value: "k2" } });
    fireEvent.change(screen.getByLabelText("检查器号池模型"), { target: { value: "m-pro" } });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/bots/b1/compute" && c.init?.method === "PATCH")).toBe(true));
    expect(bodyOf(calls, "/api/bots/b1/compute").runtimeBinding).toMatchObject({ credentialSource: "pool", poolProvider: "relay", poolCredential: "k2", poolModel: "m-pro" });
  });

  it("a closed channel is opened one by one for this Bot", async () => {
    const calls = stub();
    render(<BotComputeSection bot={{ id: "b1", name: "B", runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "relay" } } as any} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "对此 Bot 放行 Other Relay" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/pool/other/bots")).toBe(true));
    expect(bodyOf(calls, "/api/pool/other/bots")).toEqual({ botId: "b1", allow: true });
  });

  it("opening a channel that belongs to Code is refused by the server and the reason is shown", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const refusal = "这个渠道归 Code 使用，不能对 Bot 放行；要给 Bot 用，请以「Bot」用途重新添加";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/bot-compute/capabilities") return jsonRes({ clis: [], nodeVersion: "v22", platform: "linux", arch: "x64", sshAvailable: false, instabox: { cliInstalled: false, guideCommand: "", specs: "" } });
      if (url === "/api/bots/b1/pool-options") return jsonRes(OPTIONS);
      if (url === "/api/pool/other/bots") return jsonRes({ error: refusal }, 400);
      return jsonRes({ ok: true, bot: {} });
    }));
    render(<BotComputeSection bot={{ id: "b1", name: "B", runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "relay" } } as any} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "对此 Bot 放行 Other Relay" }));
    expect(await screen.findByText(refusal)).toBeInTheDocument();
    expect(screen.queryByText("已对这个 Bot 放行该渠道")).toBeNull();
    expect(calls.some((c) => c.url === "/api/bots/b1/compute" && c.init?.method === "PATCH")).toBe(false);
  });

  it("the Bot's own API key can be moved into the pool after a confirmation", async () => {
    const calls = stub();
    render(<BotComputeSection bot={{ id: "b1", name: "B", hasBotApiKey: true, runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m" } } as any} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "把 Bot 专用 Key 迁入号池" }));
    expect(calls.some((c) => c.url === "/api/bots/b1/move-api-key-to-pool")).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "确认迁入" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/bots/b1/move-api-key-to-pool")).toBe(true));
    expect(bodyOf(calls, "/api/bots/b1/move-api-key-to-pool")).toEqual({ confirm: true });
  });
});
