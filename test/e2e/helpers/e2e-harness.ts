import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import {
  startCore,
  type CoreHandle,
  type SseParsedEvent,
  type StartCoreOptions,
} from "../support/core-harness.ts";
import { createSandbox, type Sandbox } from "../support/sandbox.ts";

export interface RecordedCustomReq {
  method: string;
  path: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  body: any;
  at: number;
}

export function e2eTestId(
  feature: `F${string}`,
  tier: 1 | 2 | 3 | 4,
  index: number,
  title: string,
): string {
  const idx = String(index).padStart(2, "0");
  return `[${feature}-T${tier}-${idx}] ${title}`;
}

export async function withCoreSandbox<T>(
  label: string,
  fn: (ctx: { sandbox: Sandbox; core: CoreHandle; token: string }) => Promise<T>,
  opts: {
    coreOpts?: Partial<StartCoreOptions>;
    desktop?: boolean;
    beforeStart?: (sandbox: Sandbox) => void | Promise<void>;
  } = {},
): Promise<T> {
  const sandbox = createSandbox(label);
  let core: CoreHandle | undefined;
  let token = "";
  try {
    await opts.beforeStart?.(sandbox);
    const desktop = opts.desktop ?? opts.coreOpts?.desktop ?? false;
    core = await startCore({
      ...(opts.coreOpts ?? {}),
      sandbox,
      desktop,
    });
    if (desktop) {
      const boot = await core.bootstrapDesktop();
      token = boot.token;
    } else {
      const local = await core.createLocalSession();
      token = local.token;
    }
    return await fn({ sandbox, core, token });
  } finally {
    if (core) {
      await core.shutdown(token || undefined).catch(() => undefined);
      await core.kill().catch(() => undefined);
    }
    await sandbox.cleanup();
  }
}

export async function pollUntil<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
  intervalMs = 80,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined && value !== false) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(`pollUntil timed out after ${timeoutMs}ms${suffix}`);
}

export async function rawHttpRequest(
  port: number,
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string | Buffer; timeoutMs?: number } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`rawHttpRequest timeout on ${method} ${path}`)));
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

async function addVaultProvider(
  core: CoreHandle,
  token: string,
  protocol: "openai" | "anthropic",
  opts: {
    id?: string;
    name?: string;
    baseUrl: string;
    models: string[];
    apiKey?: string;
    contextWindow?: number;
    modelMap?: Record<string, string>;
  },
): Promise<string> {
  const defaultKey = protocol === "anthropic" ? "sk-ant-e2e-mock-1234567890abcd" : "sk-e2e-openai-mock-1234567890";
  const payload: Record<string, unknown> = {
    ...(opts.id ? { id: opts.id } : {}),
    name: opts.name ?? (protocol === "anthropic" ? "MockAnthropic" : "MockOpenAI"),
    protocol,
    baseUrl: opts.baseUrl,
    key: opts.apiKey ?? defaultKey,
    models: opts.models,
    ...(opts.models[0] ? { defaultModel: opts.models[0] } : {}),
    ...(opts.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
    ...(opts.modelMap ? { modelMap: opts.modelMap } : {}),
  };
  const res = await core.fetchJson<{ id: string }>("/api/pool", {
    method: "POST",
    token,
    body: payload,
  });
  assert.equal(res.status, 200, `Expected 200 adding ${protocol} vault provider, got ${res.status}: ${res.text}`);
  assert.equal(typeof res.body?.id, "string");
  return res.body.id;
}

export async function addOpenAiVaultProvider(
  core: CoreHandle,
  token: string,
  opts: {
    id?: string;
    name?: string;
    baseUrl: string;
    models: string[];
    apiKey?: string;
    contextWindow?: number;
    modelMap?: Record<string, string>;
  },
): Promise<string> {
  return addVaultProvider(core, token, "openai", opts);
}

export async function addAnthropicVaultProvider(
  core: CoreHandle,
  token: string,
  opts: {
    id?: string;
    name?: string;
    baseUrl: string;
    models: string[];
    apiKey?: string;
    contextWindow?: number;
    modelMap?: Record<string, string>;
  },
): Promise<string> {
  return addVaultProvider(core, token, "anthropic", opts);
}

export async function createAgentSession(
  core: CoreHandle,
  token: string,
  opts: { roleId?: string; model?: string; workspace?: string; title?: string } = {},
): Promise<{ roleId: string; sessionId: string }> {
  const roleId = opts.roleId ?? "coder";

  if (opts.model !== undefined) {
    const patchRes = await core.fetchJson(`/api/roles/${encodeURIComponent(roleId)}/config`, {
      method: "PATCH",
      token,
      body: { model: opts.model },
    });
    assert.equal(patchRes.status, 200, `Expected 200 patching role ${roleId} model, got ${patchRes.status}: ${patchRes.text}`);
  }

  let projectId: string | undefined;
  if (opts.workspace !== undefined) {
    mkdirSync(opts.workspace, { recursive: true });
    const projRes = await core.fetchJson<{ id: string }>("/api/projects", {
      method: "POST",
      token,
      body: { primaryRepo: opts.workspace, name: `e2e-proj-${roleId}` },
    });
    assert.equal(projRes.status, 201, `Expected 201 creating project for ${opts.workspace}, got ${projRes.status}: ${projRes.text}`);
    projectId = projRes.body.id;
  }

  const sessRes = await core.fetchJson<{ id: string }>(`/api/roles/${encodeURIComponent(roleId)}/sessions`, {
    method: "POST",
    token,
    body: {
      greet: false,
      ...(projectId ? { projectId, worktree: false } : {}),
    },
  });
  assert.equal(sessRes.status, 200, `Expected 200 creating session for ${roleId}, got ${sessRes.status}: ${sessRes.text}`);
  const sessionId = sessRes.body.id;
  assert.equal(typeof sessionId, "string");

  if (opts.title !== undefined) {
    const renameRes = await core.fetchJson(
      `/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        token,
        body: { title: opts.title },
      },
    );
    assert.equal(renameRes.status, 200, `Expected 200 renaming session ${sessionId}, got ${renameRes.status}: ${renameRes.text}`);
  }

  return { roleId, sessionId };
}

export function signLarkWebhook(
  rawBody: string | Buffer,
  encryptKey: string,
  opts: { timestampSec?: number; nonce?: string } = {},
): { timestamp: string; nonce: string; signature: string } {
  const timestamp = String(opts.timestampSec ?? Math.floor(Date.now() / 1000));
  const nonce = opts.nonce ?? randomBytes(8).toString("hex");
  const prefix = Buffer.from(`${timestamp}${nonce}${encryptKey}`, "utf8");
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
  const signature = createHash("sha256").update(Buffer.concat([prefix, bodyBuf])).digest("hex");
  return { timestamp, nonce, signature };
}

function runGitSync(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  runGitSync(dir, ["init"]);
  runGitSync(dir, ["config", "user.name", "Crane E2E Tester"]);
  runGitSync(dir, ["config", "user.email", "e2e@example.test"]);
  writeFileSync(join(dir, "README.md"), "initial line\n", "utf8");
  runGitSync(dir, ["add", "README.md"]);
  runGitSync(dir, ["commit", "-m", "initial commit"]);
}

export function createGitWorktree(mainDir: string, wtDir: string): void {
  const branch = `wt-${randomBytes(4).toString("hex")}`;
  runGitSync(mainDir, ["worktree", "add", wtDir, "-b", branch]);
}

function isDisconnectError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ERR_STREAM_PREMATURE_CLOSE" ||
    err.message === "aborted"
  );
}

async function readIncomingBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = new Error("aborted") as Error & { code?: string };
      err.code = "ECONNRESET";
      reject(err);
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

export async function startCustomSseServer(
  handler: (req: RecordedCustomReq, res: ServerResponse) => void | Promise<void>,
): Promise<{
  port: number;
  baseUrl: string;
  originUrl: string;
  requests: RecordedCustomReq[];
  close(): Promise<void>;
}> {
  const requests: RecordedCustomReq[] = [];
  const sockets = new Set<Socket>();

  const handle = async (req: import("node:http").IncomingMessage, res: ServerResponse): Promise<void> => {
    res.on("error", () => undefined);
    try {
      const rawUrl = req.url ?? "/";
      const urlObj = new URL(rawUrl, "http://127.0.0.1");
      const rawBody = await readIncomingBody(req);
      let parsedBody: any = {};
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      const recorded: RecordedCustomReq = {
        method: req.method ?? "GET",
        path: urlObj.pathname,
        url: rawUrl,
        headers: { ...req.headers },
        rawBody,
        body: parsedBody,
        at: Date.now(),
      };
      requests.push(recorded);

      await handler(recorded, res);
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Unhandled custom SSE route: ${recorded.method} ${recorded.path}` }));
      }
    } catch (err) {
      if (isDisconnectError(err) || (req.destroyed && !req.complete) || Boolean(req.socket?.destroyed) || res.destroyed) {
        if (!res.destroyed && !res.writableEnded) {
          res.destroy();
        }
        return;
      }
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    }
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => undefined);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("startCustomSseServer failed to bind ephemeral port");
  }

  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    originUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export function parseSseFrames(raw: string): SseParsedEvent[] {
  const events: SseParsedEvent[] = [];
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    let eventType: string | undefined;
    let eventId: string | undefined;
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      const colonIdx = line.indexOf(":");
      const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
      const rawVal = colonIdx >= 0 ? line.slice(colonIdx + 1) : "";
      const val = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;
      if (field === "data") dataLines.push(val);
      else if (field === "event") eventType = val;
      else if (field === "id") eventId = val;
    }
    if (dataLines.length === 0) continue;
    const dataText = dataLines.join("\n");
    if (dataText === "[DONE]") continue;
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
    if (eventId !== undefined) {
      parsed._sseId = /^(?:0|[1-9]\d*)$/.test(eventId) ? Number(eventId) : eventId;
    }
    if (eventType !== undefined) parsed._sseEvent = eventType;
    events.push(parsed);
  }
  return events;
}

export async function sendSessionMessage(
  core: CoreHandle,
  token: string,
  roleId: string,
  sessionId: string,
  payload: { text: string; model?: string; mode?: string; images?: string[] },
  timeoutMs = 20_000,
): Promise<{ status: number; raw: string; events: SseParsedEvent[] }> {
  const res = await fetch(
    `${core.baseUrl}/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  const raw = await res.text();
  const events = res.ok ? parseSseFrames(raw) : [];
  return { status: res.status, raw, events };
}
