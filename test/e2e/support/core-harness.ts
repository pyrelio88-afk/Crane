import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sandbox } from "./sandbox.ts";

const SUPPORT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SUPPORT_DIR, "..", "..", "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");

export interface StartCoreOptions {
  sandbox: Sandbox;
  desktop?: boolean;
  desktopSecret?: string;
  apiOnly?: boolean;
  lan?: boolean;
  extraArgs?: readonly string[];
  extraEnv?: Record<string, string | undefined>;
  readyTimeoutMs?: number;
}

export interface SseParsedEvent {
  _sseId?: number | string;
  _sseEvent?: string;
  [key: string]: unknown;
}

export interface FetchJsonOptions {
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface OpenSseOptions {
  token?: string;
  ticket?: string;
  lastEventId?: string | number;
  timeoutMs?: number;
  reconnect?: boolean;
  maxReconnects?: number;
  retryMs?: number;
  onEvent?: (event: SseParsedEvent) => Promise<void> | void;
  stopWhen?: (event: SseParsedEvent) => boolean;
}

export interface CoreHandle {
  readonly pid: number;
  readonly port: number;
  readonly baseUrl: string;
  readonly sandbox: Sandbox;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exited: () => boolean;
  bootstrapDesktop(secretOverride?: string): Promise<{ deviceId: string; token: string }>;
  createLocalSession(): Promise<{ ok: boolean; token: string; deviceId: string }>;
  issueTicket(token: string): Promise<{ ticket: string; ttlSec: number }>;
  fetchJson<T = any>(
    path: string,
    opts?: FetchJsonOptions,
  ): Promise<{ status: number; headers: Headers; body: T; text: string }>;
  openSse(path: string, opts?: OpenSseOptions): Promise<SseParsedEvent[]>;
  waitForExit(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  shutdown(token?: string): Promise<void>;
  kill(): Promise<void>;
}

function parsePortFromStdout(output: string): number | null {
  const patterns = [
    /Crane is running on https?:\/\/127\.0\.0\.1:(\d+)\//,
    /Crane desktop server on http:\/\/127\.0\.0\.1:(\d+)\//,
    /\(port (\d+), pid \d+\)/,
  ];
  for (const re of patterns) {
    const m = re.exec(output);
    if (m) {
      const port = Number(m[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
  }
  return null;
}

function readDesktopStatePort(craneHome: string, expectedPid: number): number | null {
  const statePath = join(craneHome, "state", "desktop.json");
  if (!existsSync(statePath)) return null;
  try {
    const raw = readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; port?: unknown };
    if (parsed.pid === expectedPid && typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port > 0) {
      return parsed.port;
    }
  } catch {
    // file may still be flushing
  }
  return null;
}

async function rawLoopbackPost(
  port: number,
  path: string,
  payload: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; text: string; body: any }> {
  const rawBody = JSON.stringify(payload ?? {});
  const bodyBuf = Buffer.from(rawBody, "utf8");
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        headers: {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          "content-length": String(bodyBuf.length),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: any = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            body = text;
          }
          resolvePromise({ status: res.statusCode ?? 0, text, body });
        });
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error(`Request timeout on POST ${path}`)));
    req.on("error", rejectPromise);
    req.end(bodyBuf);
  });
}

async function probePing(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, {
      signal: AbortSignal.timeout(1500),
    });
    if (res.status !== 200) return false;
    const data = (await res.json()) as { ok?: unknown };
    return data?.ok === true;
  } catch {
    return false;
  }
}

export async function startCore(opts: StartCoreOptions): Promise<CoreHandle> {
  const {
    sandbox,
    desktop = false,
    apiOnly = false,
    lan = false,
    extraArgs = [],
    extraEnv = {},
    readyTimeoutMs = 20_000,
  } = opts;

  const secret = opts.desktopSecret ?? (desktop ? randomBytes(24).toString("base64url") : undefined);
  if (desktop && (!secret || secret.length < 32)) {
    throw new Error("desktopSecret must be at least 32 characters when desktop mode is enabled");
  }

  const args = [
    "--experimental-strip-types",
    "--no-warnings",
    CLI_PATH,
    "serve",
    "--port",
    "0",
    ...(desktop ? ["--desktop"] : []),
    ...(apiOnly ? ["--api-only"] : []),
    ...(lan ? ["--lan"] : []),
    ...extraArgs,
  ];

  const env = sandbox.childEnv({
    ...(secret ? { CRANE_DESKTOP_SECRET: secret } : {}),
    ...extraEnv,
  });

  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  if (!child.pid) {
    throw new Error("Failed to spawn Crane core process (missing pid)");
  }
  const pid = child.pid;

  let outBuf = "";
  let errBuf = "";
  const procState: {
    exitState: { code: number | null; signal: NodeJS.Signals | null } | null;
    spawnError: Error | null;
  } = { exitState: null, spawnError: null };
  const exitWaiters: Array<(state: { code: number | null; signal: NodeJS.Signals | null }) => void> = [];

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    outBuf += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    errBuf += chunk;
  });
  child.on("error", (err) => {
    procState.spawnError = err;
  });
  child.on("exit", (code, signal) => {
    const state = { code, signal };
    procState.exitState = state;
    while (exitWaiters.length > 0) {
      const resolveWaiter = exitWaiters.shift();
      resolveWaiter?.(state);
    }
  });

  const killChildSync = (): void => {
    if (procState.exitState) return;
    try {
      child.kill();
    } catch {
      // ignore
    }
    if (process.platform === "win32") {
      try {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 5000,
        });
      } catch {
        // ignore
      }
    }
  };

  let discoveredPort: number | null = null;
  const deadline = Date.now() + readyTimeoutMs;

  while (Date.now() < deadline) {
    if (procState.spawnError) {
      killChildSync();
      throw new Error(`Core spawn error: ${procState.spawnError.message}\nstderr: ${errBuf}\nstdout: ${outBuf}`);
    }
    if (procState.exitState) {
      throw new Error(
        `Core exited prematurely (code=${procState.exitState.code}, signal=${procState.exitState.signal})\nstderr: ${errBuf}\nstdout: ${outBuf}`,
      );
    }

    const fromOut = parsePortFromStdout(outBuf);
    const fromDesktop = desktop ? readDesktopStatePort(sandbox.craneHome, pid) : null;
    const candidate = desktop ? fromDesktop ?? fromOut : fromOut;

    if (candidate !== null && (!desktop || fromDesktop === candidate)) {
      if (await probePing(candidate)) {
        discoveredPort = candidate;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  if (discoveredPort === null) {
    killChildSync();
    throw new Error(`Core readiness timeout after ${readyTimeoutMs}ms\nstderr: ${errBuf}\nstdout: ${outBuf}`);
  }

  const port = discoveredPort;
  const baseUrl = `http://127.0.0.1:${port}`;
  let defaultToken: string | undefined;

  const waitForExit = async (timeoutMs = 5000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (procState.exitState) return procState.exitState;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const idx = exitWaiters.indexOf(onExit);
        if (idx >= 0) exitWaiters.splice(idx, 1);
        rejectPromise(new Error(`Core process ${pid} did not exit within ${timeoutMs}ms`));
      }, timeoutMs);
      const onExit = (state: { code: number | null; signal: NodeJS.Signals | null }) => {
        clearTimeout(timer);
        resolvePromise(state);
      };
      exitWaiters.push(onExit);
    });
  };

  const kill = async (): Promise<void> => {
    if (procState.exitState) return;
    try {
      child.kill();
    } catch {
      // ignore
    }
    try {
      await waitForExit(3000);
      return;
    } catch {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 5000,
        });
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      await waitForExit(3000).catch(() => undefined);
    }
  };

  const shutdown = async (token?: string): Promise<void> => {
    if (procState.exitState) return;
    const authToken = token ?? defaultToken;
    if (authToken) {
      try {
        const res = await fetch(`${baseUrl}/api/shutdown`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${authToken}`,
            host: `127.0.0.1:${port}`,
          },
          signal: AbortSignal.timeout(4000),
        });
        if (res.status === 202 || res.status === 200) {
          try {
            await waitForExit(5000);
            return;
          } catch {
            // fall through to kill
          }
        }
      } catch {
        // fall through to kill
      }
    }
    await kill();
  };

  const bootstrapDesktop = async (secretOverride?: string): Promise<{ deviceId: string; token: string }> => {
    const usedSecret = secretOverride ?? secret;
    if (!usedSecret) {
      throw new Error("bootstrapDesktop requires Core started with desktop: true or an explicit secretOverride");
    }
    const res = await rawLoopbackPost(port, "/api/desktop/bootstrap", { secret: usedSecret }, {});
    if (res.status !== 200 || typeof res.body?.token !== "string") {
      throw new Error(`POST /api/desktop/bootstrap failed (${res.status}): ${res.text}`);
    }
    defaultToken = res.body.token;
    return res.body as { deviceId: string; token: string };
  };

  const createLocalSession = async (): Promise<{ ok: boolean; token: string; deviceId: string }> => {
    const res = await rawLoopbackPost(port, "/api/local-session", {}, { origin: baseUrl });
    if (res.status !== 200 || typeof res.body?.token !== "string") {
      throw new Error(`POST /api/local-session failed (${res.status}): ${res.text}`);
    }
    defaultToken = res.body.token;
    return res.body as { ok: boolean; token: string; deviceId: string };
  };

  const issueTicket = async (token: string): Promise<{ ticket: string; ttlSec: number }> => {
    const res = await fetchJson<{ ticket: string; ttlSec: number }>("/api/tickets", {
      method: "POST",
      token,
      body: {},
    });
    if (res.status !== 200 || typeof res.body?.ticket !== "string") {
      throw new Error(`POST /api/tickets failed (${res.status}): ${res.text}`);
    }
    return res.body;
  };

  const fetchJson = async <T = any>(
    path: string,
    fetchOpts: FetchJsonOptions = {},
  ): Promise<{ status: number; headers: Headers; body: T; text: string }> => {
    const headers: Record<string, string> = { ...(fetchOpts.headers ?? {}) };
    if (fetchOpts.token && !headers.authorization && !headers.Authorization) {
      headers.authorization = `Bearer ${fetchOpts.token}`;
    }
    let payload: string | undefined;
    if (fetchOpts.body !== undefined) {
      if (typeof fetchOpts.body === "string") {
        payload = fetchOpts.body;
      } else {
        payload = JSON.stringify(fetchOpts.body);
        if (!headers["content-type"] && !headers["Content-Type"]) {
          headers["content-type"] = "application/json";
        }
      }
    }
    const targetUrl = path.startsWith("http://") || path.startsWith("https://") ? path : `${baseUrl}${path}`;
    const res = await fetch(targetUrl, {
      method: fetchOpts.method ?? (payload !== undefined ? "POST" : "GET"),
      headers,
      body: payload,
      signal: AbortSignal.timeout(fetchOpts.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body: body as T, text };
  };

  const openSse = async (path: string, sseOpts: OpenSseOptions = {}): Promise<SseParsedEvent[]> => {
    const baseUrlObj = new URL(path.startsWith("http") ? path : `${baseUrl}${path}`);
    if (sseOpts.ticket) baseUrlObj.searchParams.set("ticket", sseOpts.ticket);

    const deadline = Date.now() + (sseOpts.timeoutMs ?? 15_000);
    const allowReconnect = sseOpts.reconnect === true;
    const maxReconnects = sseOpts.maxReconnects ?? 3;
    let retryDelayMs = sseOpts.retryMs ?? 250;
    let stickyLastEventId = sseOpts.lastEventId !== undefined ? String(sseOpts.lastEventId) : undefined;
    let reconnectCount = 0;
    const events: SseParsedEvent[] = [];

    for (;;) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`SSE ${baseUrlObj.pathname} timed out after ${sseOpts.timeoutMs ?? 15_000}ms`);
      }

      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (sseOpts.token) headers.authorization = `Bearer ${sseOpts.token}`;
      if (stickyLastEventId !== undefined) headers["last-event-id"] = stickyLastEventId;

      const res = await fetch(baseUrlObj.toString(), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(Math.max(100, remainingMs)),
      });
      if (!res.ok || !res.body) {
        const errText = await res.text().catch(() => "");
        throw new Error(`SSE ${baseUrlObj.pathname} failed (${res.status}): ${errText}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let dataLines: string[] = [];
      let eventType: string | undefined;
      let eventIdThisFrame: string | undefined;
      let shouldStop = false;

      const extractLines = (streamDone: boolean): string[] => {
        const lines: string[] = [];
        let start = 0;
        while (start < buffer.length) {
          const crIdx = buffer.indexOf("\r", start);
          const lfIdx = buffer.indexOf("\n", start);
          let nlIdx = -1;
          if (crIdx >= 0 && lfIdx >= 0) nlIdx = Math.min(crIdx, lfIdx);
          else nlIdx = crIdx >= 0 ? crIdx : lfIdx;

          if (nlIdx < 0) break;

          if (buffer[nlIdx] === "\r") {
            if (nlIdx === buffer.length - 1 && !streamDone) {
              break;
            }
            lines.push(buffer.slice(start, nlIdx));
            start = buffer[nlIdx + 1] === "\n" ? nlIdx + 2 : nlIdx + 1;
          } else {
            lines.push(buffer.slice(start, nlIdx));
            start = nlIdx + 1;
          }
        }
        buffer = buffer.slice(start);
        if (streamDone && buffer.length > 0) {
          lines.push(buffer);
          buffer = "";
        }
        return lines;
      };

      const dispatchFrame = async (): Promise<boolean> => {
        if (dataLines.length === 0) {
          eventType = undefined;
          eventIdThisFrame = undefined;
          return false;
        }
        const dataText = dataLines.join("\n");
        dataLines = [];
        const currentEventType = eventType;
        const currentEventId = eventIdThisFrame;
        eventType = undefined;
        eventIdThisFrame = undefined;

        if (dataText === "[DONE]") {
          return true;
        }

        let parsed: SseParsedEvent;
        try {
          const obj = JSON.parse(dataText) as unknown;
          parsed =
            typeof obj === "object" && obj !== null && !Array.isArray(obj)
              ? { ...(obj as Record<string, unknown>) }
              : { value: obj };
        } catch {
          parsed = { raw: dataText };
        }

        if (currentEventId !== undefined) {
          if (/^(?:0|[1-9]\d*)$/.test(currentEventId)) {
            const numId = Number(currentEventId);
            parsed._sseId = Number.isSafeInteger(numId) ? numId : currentEventId;
          } else {
            parsed._sseId = currentEventId;
          }
        }
        if (currentEventType !== undefined) parsed._sseEvent = currentEventType;

        events.push(parsed);
        await sseOpts.onEvent?.(parsed);
        if (sseOpts.stopWhen?.(parsed)) {
          return true;
        }
        return false;
      };

      const processLine = async (line: string): Promise<boolean> => {
        if (line === "") {
          return dispatchFrame();
        }
        if (line.startsWith(":")) {
          return false;
        }
        const colonIdx = line.indexOf(":");
        const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
        const rawVal = colonIdx >= 0 ? line.slice(colonIdx + 1) : "";
        const val = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;

        if (field === "data") {
          dataLines.push(val);
        } else if (field === "event") {
          eventType = val;
        } else if (field === "id") {
          if (!val.includes("\0")) {
            stickyLastEventId = val;
            eventIdThisFrame = val;
          }
        } else if (field === "retry") {
          if (/^\d+$/.test(val)) {
            retryDelayMs = Number(val);
          }
        }
        return false;
      };

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            const lines = extractLines(true);
            for (const line of lines) {
              if (await processLine(line)) {
                shouldStop = true;
                break;
              }
            }
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = extractLines(false);
          for (const line of lines) {
            if (await processLine(line)) {
              shouldStop = true;
              break;
            }
          }
          if (shouldStop) {
            await reader.cancel().catch(() => undefined);
            return events;
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (shouldStop) {
        return events;
      }
      if (!allowReconnect || reconnectCount >= maxReconnects) {
        return events;
      }
      const sleepMs = Math.min(retryDelayMs, Math.max(0, deadline - Date.now()));
      if (sleepMs <= 0 && Date.now() >= deadline) {
        return events;
      }
      reconnectCount++;
      if (sleepMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
    }
  };

  return {
    pid,
    port,
    baseUrl,
    sandbox,
    stdout: () => outBuf,
    stderr: () => errBuf,
    exited: () => procState.exitState !== null,
    bootstrapDesktop,
    createLocalSession,
    issueTicket,
    fetchJson,
    openSse,
    waitForExit,
    shutdown,
    kill,
  };
}
