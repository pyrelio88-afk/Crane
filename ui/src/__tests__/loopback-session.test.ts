import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch, getStoredToken, setStoredToken, streamPostSSE } from "../lib/api.ts";

const reply = (data: unknown, status = 200) => Response.json(data, { status });
const badDevice = () => Response.json({ error: "bad or missing device token" }, {
  status: 401, headers: { "www-authenticate": 'Bearer realm="Crane Core"' },
});
const auth = (init?: RequestInit) => new Headers(init?.headers).get("authorization");
const onHost = (hostname: string) => vi.stubGlobal("window", { location: { hostname } });

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("Crane loopback session recovery", () => {
  it("uses one bootstrap for concurrent vault and history requests", async () => {
    onHost("127.0.0.1");
    setStoredToken("previous-device");
    const issued = vi.fn(() => reply({ token: "current-device" }));
    const requests = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/local-session") return issued();
      return auth(init) === "Bearer current-device" ? reply({ url }) : badDevice();
    });
    vi.stubGlobal("fetch", requests);

    await expect(Promise.all([apiFetch("/vault/mounts"), apiFetch("/bots/b/messages")])).resolves.toEqual([
      { url: "/api/vault/mounts" }, { url: "/api/bots/b/messages" },
    ]);
    expect(issued).toHaveBeenCalledOnce();
    expect(requests).toHaveBeenCalledTimes(5);
    expect(getStoredToken()).toBe("current-device");
  });

  it("replays a rejected SSE POST once while preserving its body and signal", async () => {
    onHost("localhost");
    const signal = new AbortController().signal;
    const requests = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/local-session") return reply({ token: "new-device" });
      return auth(init) ? new Response('event: delta\ndata: {"text":"back"}\n\n') : badDevice();
    });
    vi.stubGlobal("fetch", requests);
    const received = vi.fn();

    await streamPostSSE("/bots/b/talk", { requestId: "same-request" }, received, signal);
    const attempts = requests.mock.calls.filter(([url]) => url === "/api/bots/b/talk");
    expect(attempts).toHaveLength(2);
    for (const [, init] of attempts) expect(init).toMatchObject({ body: '{"requestId":"same-request"}', method: "POST", signal });
    expect(received).toHaveBeenCalledExactlyOnceWith({ event: "delta", data: { text: "back" } });
  });

  it.each([
    { hostname: "workbench.local", core: true, explicit: false },
    { hostname: "127.0.0.1", core: false, explicit: false },
    { hostname: "127.0.0.1", core: true, explicit: true },
  ])("keeps the original authorization failure for $hostname / core=$core / explicit=$explicit", async ({ hostname, core, explicit }) => {
    onHost(hostname);
    const error = "bad or missing device token";
    const requests = vi.fn(async () => core ? badDevice() : reply({ error }, 401));
    vi.stubGlobal("fetch", requests);
    const headers = explicit ? { authorization: "Bearer external-device" } : undefined;

    await expect(apiFetch("/settings", { headers })).rejects.toMatchObject({ status: 401, message: error });
    expect(requests).toHaveBeenCalledOnce();
  });

  it("does not repeat-bootstrap or replay again if the refreshed token is rejected", async () => {
    onHost("127.0.0.1");
    const requests = vi.fn(async (url: string) => url === "/api/local-session" ? reply({ token: "rejected-device" }) : badDevice());
    vi.stubGlobal("fetch", requests);

    await expect(apiFetch("/settings")).rejects.toMatchObject({ status: 401 });
    expect(requests.mock.calls.map(([url]) => url)).toEqual(["/api/settings", "/api/local-session", "/api/settings"]);
  });

  it("does not retry a request aborted while its shared bootstrap was in progress", async () => {
    onHost("127.0.0.1");
    const controller = new AbortController();
    let issue!: (response: Response) => void;
    const issued = new Promise<Response>((resolve) => { issue = resolve; });
    const bootstrap = vi.fn(() => issued);
    const requests = vi.fn(async (url: string) => url === "/api/local-session" ? bootstrap() : badDevice());
    vi.stubGlobal("fetch", requests);

    const pending = apiFetch("/vault/mounts", { signal: controller.signal });
    const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(bootstrap).toHaveBeenCalledOnce());
    controller.abort();
    issue(reply({ token: "refreshed-device" }));
    await cancelled;
    expect(requests.mock.calls.map(([url]) => url)).toEqual(["/api/vault/mounts", "/api/local-session"]);
  });
});
