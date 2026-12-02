import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { E2E_CONFIG } from "./support/config.ts";
import { startCore, type CoreHandle } from "./support/core-harness.ts";
import { startMockLlm } from "./support/mock-llm.ts";
import { startMockProxy } from "./support/mock-proxy.ts";
import { testId } from "./support/phase-gate.ts";
import { assertNoCredentialLeaks } from "./support/redaction-guard.ts";
import { createSandbox, type Sandbox } from "./support/sandbox.ts";

interface SettingsSnapshot {
  revision: number;
  updated: number;
  values: {
    theme: string;
    language: string;
    font: string;
    fontSize: number;
    serverName: string;
  };
}

interface TerminalLineView {
  seq: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
  raw: string;
  ts: number;
}

interface TerminalSnapshotView {
  id: string;
  threadKey: string;
  cwd: string;
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  seq: number;
  lines: TerminalLineView[];
}

interface BotView {
  id: string;
  kind: string;
  presetId?: string;
  name: string;
  description?: string;
  transport: string;
  pinned?: boolean;
  group?: string;
  avatarShape?: string;
  avatarColor?: string;
  avatarExpression?: string;
  avatarAccessory?: string;
  partition: string;
  networkMode?: string;
  webSessionKey?: string;
  webProxyProtected?: boolean;
  webNetworkMode?: string;
  webNetworkSource?: string;
}

function terminalEchoCommand(marker: string): string {
  return process.platform === "win32" ? `Write-Output '${marker}'\r\n` : `printf '${marker}\\n'\n`;
}

function terminalExitCommand(): string {
  return process.platform === "win32" ? "exit\r\n" : "exit\n";
}

function terminalOneShotCommand(marker: string, exitCode: number): string {
  return process.platform === "win32"
    ? `Write-Output '${marker}'; exit ${exitCode}`
    : `printf '${marker}\\n'; exit ${exitCode}`;
}

async function pollUntil<T>(
  fn: () => Promise<T | null | undefined>,
  label: string,
  timeoutMs = 10_000,
  intervalMs = 80,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

function runGitSync(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  runGitSync(repoDir, ["init"]);
  runGitSync(repoDir, ["config", "user.name", "Crane E2E Tester"]);
  runGitSync(repoDir, ["config", "user.email", "e2e@example.test"]);
  writeFileSync(join(repoDir, "README.md"), "initial line\n", "utf8");
  runGitSync(repoDir, ["add", "README.md"]);
  runGitSync(repoDir, ["commit", "-m", "initial commit"]);
}

async function withCore(
  label: string,
  opts: { desktop?: boolean; apiOnly?: boolean; lan?: boolean; extraEnv?: Record<string, string | undefined> },
  fn: (ctx: { sandbox: Sandbox; core: CoreHandle; token: string }) => Promise<void>,
): Promise<void> {
  const sandbox = createSandbox(label);
  const core = await startCore({ sandbox, ...opts });
  let shutdownToken: string | undefined;
  try {
    const auth = opts.desktop ? await core.bootstrapDesktop() : await core.createLocalSession();
    shutdownToken = auth.token;
    await fn({ sandbox, core, token: auth.token });
  } finally {
    await core.shutdown(shutdownToken).catch(() => undefined);
    await core.kill().catch(() => undefined);
    await sandbox.cleanup();
  }
}

async function addOpenAiVaultProvider(core: CoreHandle, token: string, baseUrl: string, key: string, model = "mock-gpt-4o"): Promise<{ id: string }> {
  const res = await core.fetchJson<{ id: string }>("/api/pool", {
    method: "POST",
    token,
    body: {
      name: "mock-oai",
      protocol: "openai",
      baseUrl,
      key,
      models: [model],
      defaultModel: model,
    },
  });
  assert.equal(res.status, 200, `Expected 200 adding OpenAI pool provider, got ${res.status}: ${res.text}`);
  return res.body;
}

async function addAnthropicVaultProvider(core: CoreHandle, token: string, baseUrl: string, key: string, model = "mock-claude-sonnet"): Promise<{ id: string }> {
  const res = await core.fetchJson<{ id: string }>("/api/pool", {
    method: "POST",
    token,
    body: {
      name: "mock-anth",
      protocol: "anthropic",
      baseUrl,
      key,
      models: [model],
      defaultModel: model,
    },
  });
  assert.equal(res.status, 200, `Expected 200 adding Anthropic pool provider, got ${res.status}: ${res.text}`);
  return res.body;
}

describe("F8: Core Health, Readiness, SSE, Settings, Reload & Built-in Gateway", () => {
  it(testId("F8", 1, 1, "Core ping, health, status, host, and release contracts"), async () => {
    await withCore("f8-t1-01", {}, async ({ core, token }) => {
      const ping = await core.fetchJson<{ ok: boolean }>("/api/ping");
      assert.equal(ping.status, 200);
      assert.equal(ping.body.ok, true);

      const health = await core.fetchJson<{ ok: boolean; recovered: unknown[] }>("/api/health", { token });
      assert.equal(health.status, 200);
      assert.equal(health.body.ok, true);
      assert.equal(Array.isArray(health.body.recovered), true);

      const status = await core.fetchJson<{ runningRoles: string[]; pendingApprovals: number }>("/api/status", { token });
      assert.equal(status.status, 200);
      assert.equal(Array.isArray(status.body.runningRoles), true);
      assert.equal(typeof status.body.pendingApprovals, "number");

      const host = await core.fetchJson<{
        name: string;
        platform: string;
        release: string;
        arch: string;
        node: string;
        cpus: number;
        memGB: number;
      }>("/api/host", { token });
      assert.equal(host.status, 200);
      assert.equal(typeof host.body.name, "string");
      assert.equal(host.body.platform, process.platform);
      assert.equal(host.body.arch, process.arch);
      assert.equal(host.body.node, process.version);
      assert.ok(host.body.cpus > 0);
      assert.ok(host.body.memGB >= 0);

      const rel = await core.fetchJson<{ version: string | null; highlights: unknown[] }>("/api/release", { token });
      assert.equal(rel.status, 200);
      assert.equal(Array.isArray(rel.body.highlights), true);
    });
  });

  it(testId("F8", 1, 2, "/api/events SSE ready handshake, ticket auth, and live broadcast"), async () => {
    await withCore("f8-t1-02", {}, async ({ core, token }) => {
      const bearerEvents = await core.openSse("/api/events", {
        token,
        stopWhen: (ev) => ev.type === "ready",
      });
      assert.equal(bearerEvents.length, 1);
      assert.equal(bearerEvents[0].type, "ready");
      assert.equal(typeof bearerEvents[0].at, "number");
      assert.equal(typeof bearerEvents[0].pendingApprovals, "number");

      const { ticket } = await core.issueTicket(token);
      let patchSent = false;
      const ticketEvents = await core.openSse("/api/events", {
        ticket,
        onEvent: async (ev) => {
          if (ev.type === "ready" && !patchSent) {
            patchSent = true;
            const res = await core.fetchJson<SettingsSnapshot>("/api/settings", {
              method: "PATCH",
              token,
              body: { revision: 0, values: { theme: "dark" } },
            });
            assert.equal(res.status, 200);
          }
        },
        stopWhen: (ev) => ev.type === "settings_updated",
      });
      assert.ok(ticketEvents.some((ev) => ev.type === "ready"));
      const updatedEvent = ticketEvents.find((ev) => ev.type === "settings_updated");
      assert.ok(updatedEvent);
      assert.equal(updatedEvent.revision, 1);
    });
  });

  it(testId("F8", 1, 3, "Settings read, optimistic-revision update, persistence, and /api/reload"), async () => {
    await withCore("f8-t1-03", {}, async ({ core, token }) => {
      const initial = await core.fetchJson<SettingsSnapshot>("/api/settings", { token });
      assert.equal(initial.status, 200);
      assert.equal(initial.body.revision, 0);
      assert.equal(typeof initial.body.values.serverName, "string");
      assert.ok(initial.body.values.serverName.trim().length > 0);

      const nextValues = {
        theme: "dark",
        language: "en",
        font: "mono",
        fontSize: 16,
        serverName: "Studio Core",
      };
      const patched = await core.fetchJson<SettingsSnapshot>("/api/settings", {
        method: "PATCH",
        token,
        body: { revision: 0, values: nextValues },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.body.revision, 1);
      assert.deepEqual(patched.body.values, nextValues);

      const reread = await core.fetchJson<SettingsSnapshot>("/api/settings", { token });
      assert.equal(reread.status, 200);
      assert.equal(reread.body.revision, 1);
      assert.deepEqual(reread.body.values, nextValues);

      const reload = await core.fetchJson<{ ok: boolean }>("/api/reload", { method: "POST", token, body: {} });
      assert.equal(reload.status, 200);
      assert.equal(reload.body.ok, true);
    });
  });

  it(testId("F8", 1, 4, "Gateway /v1/models and /v1/chat/completions JSON + SSE via mock-llm"), async () => {
    const llm = await startMockLlm([
      { text: "oai-json", json: true },
      { text: "oai-stream", chunk: 4 },
    ]);
    try {
      await withCore("f8-t1-04", {}, async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, llm.baseUrl, "sk-mock-openai-1234567890", "mock-gpt-4o");

        const modelsRes = await core.fetchJson<{ object: string; data: Array<{ id: string }> }>("/v1/models", { token });
        assert.equal(modelsRes.status, 200);
        assert.equal(modelsRes.body.object, "list");
        const modelIds = modelsRes.body.data.map((m) => m.id);
        assert.ok(modelIds.includes("auto"));
        assert.ok(modelIds.includes("mock-gpt-4o"));

        const jsonRes = await core.fetchJson<{
          object: string;
          choices: Array<{ message: { role: string; content: string } }>;
        }>("/v1/chat/completions", {
          method: "POST",
          token,
          body: {
            model: "mock-gpt-4o",
            stream: false,
            messages: [{ role: "user", content: "hello json" }],
          },
        });
        assert.equal(jsonRes.status, 200);
        assert.equal(jsonRes.body.object, "chat.completion");
        assert.equal(jsonRes.body.choices[0].message.content, "oai-json");

        const streamRes = await fetch(`${core.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "mock-gpt-4o",
            stream: true,
            messages: [{ role: "user", content: "hello stream" }],
          }),
        });
        assert.equal(streamRes.status, 200);
        const sseRaw = await streamRes.text();
        assert.ok(sseRaw.includes("data: [DONE]"), `Expected [DONE] in SSE stream: ${sseRaw}`);

        let assembled = "";
        for (const line of sseRaw.split(/\r?\n/)) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (payload === "[DONE]") continue;
          const parsed = JSON.parse(payload) as {
            object?: string;
            choices?: Array<{ delta?: { content?: string } }>;
          };
          assert.equal(parsed.object, "chat.completion.chunk");
          assembled += parsed.choices?.[0]?.delta?.content ?? "";
        }
        assert.equal(assembled, "oai-stream");
        assert.equal(llm.requests.length, 2);
      });
    } finally {
      await llm.close();
    }
  });

  it(testId("F8", 1, 5, "Gateway /v1/messages Anthropic JSON + SSE via mock-llm"), async () => {
    const llm = await startMockLlm([
      { text: "anth-json", json: true },
      { text: "anth-stream", chunk: 4 },
    ]);
    try {
      await withCore("f8-t1-05", {}, async ({ core, token }) => {
        await addAnthropicVaultProvider(core, token, llm.baseUrl, "sk-ant-mock-anthropic-1234567890", "mock-claude-sonnet");

        const jsonRes = await core.fetchJson<{
          type: string;
          role: string;
          content: Array<{ type: string; text: string }>;
        }>("/v1/messages", {
          method: "POST",
          token,
          body: {
            model: "mock-claude-sonnet",
            stream: false,
            max_tokens: 64,
            messages: [{ role: "user", content: "hello anth json" }],
          },
        });
        assert.equal(jsonRes.status, 200);
        assert.equal(jsonRes.body.type, "message");
        assert.equal(jsonRes.body.role, "assistant");
        assert.equal(jsonRes.body.content[0]?.text, "anth-json");

        const streamRes = await fetch(`${core.baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "mock-claude-sonnet",
            stream: true,
            max_tokens: 64,
            messages: [{ role: "user", content: "hello anth stream" }],
          }),
        });
        assert.equal(streamRes.status, 200);
        const raw = await streamRes.text();
        assert.ok(raw.includes("event: message_start"));
        assert.ok(raw.includes("event: content_block_delta"));
        assert.ok(raw.includes("text_delta"));
        assert.ok(raw.includes("event: message_stop"));

        let deltaText = "";
        for (const line of raw.split(/\r?\n/)) {
          if (!line.startsWith("data: ")) continue;
          const ev = JSON.parse(line.slice(6)) as { type?: string; delta?: { type?: string; text?: string } };
          if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
            deltaText += ev.delta.text ?? "";
          }
        }
        assert.equal(deltaText, "anth-stream");
      });
    } finally {
      await llm.close();
    }
  });

  it(testId("F8", 1, 6, "Gateway token rotation, x-api-key auth, and status introspection"), async () => {
    const llm = await startMockLlm([{ text: "gw-token-ok", json: true }]);
    try {
      await withCore("f8-t1-06", {}, async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, llm.baseUrl, "sk-mock-openai-rotate-1234567890", "mock-gpt-4o");

        const rot1 = await core.fetchJson<{ token: string; hint: string }>("/api/gateway/rotate-token", {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(rot1.status, 200);
        assert.ok(rot1.body.token.startsWith("crg_"));
        const tok1 = rot1.body.token;

        const status = await core.fetchJson<{ tokenHint: string | null; maskingEnabled: boolean }>("/api/gateway/status", { token });
        assert.equal(status.status, 200);
        assert.equal(status.body.tokenHint, tok1.slice(-4));

        const modelsBearer = await core.fetchJson<{ object: string }>("/v1/models", {
          headers: { authorization: `Bearer ${tok1}` },
        });
        assert.equal(modelsBearer.status, 200);
        assert.equal(modelsBearer.body.object, "list");

        const chatApiKey = await core.fetchJson<{ choices: Array<{ message: { content: string } }> }>("/v1/chat/completions", {
          method: "POST",
          headers: { "x-api-key": tok1 },
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "ping" }] },
        });
        assert.equal(chatApiKey.status, 200);
        assert.equal(chatApiKey.body.choices[0].message.content, "gw-token-ok");

        const rot2 = await core.fetchJson<{ token: string; hint: string }>("/api/gateway/rotate-token", {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(rot2.status, 200);
        const tok2 = rot2.body.token;
        assert.notEqual(tok2, tok1);

        const oldRejected = await core.fetchJson("/v1/models", { headers: { authorization: `Bearer ${tok1}` } });
        assert.equal(oldRejected.status, 401);

        const newAccepted = await core.fetchJson("/v1/models", { headers: { "x-api-key": tok2 } });
        assert.equal(newAccepted.status, 200);
      });
    } finally {
      await llm.close();
    }
  });

  it(testId("F8", 2, 1, "Auth enforcement, cross-origin rejection, and single-use SSE ticket expiry"), async () => {
    await withCore("f8-t2-01", {}, async ({ core, token }) => {
      const protectedApiRoutes = [
        { path: "/api/health", method: "GET" },
        { path: "/api/status", method: "GET" },
        { path: "/api/host", method: "GET" },
        { path: "/api/release", method: "GET" },
        { path: "/api/settings", method: "GET" },
        { path: "/api/reload", method: "POST" },
        { path: "/api/events", method: "GET" },
      ];
      for (const route of protectedApiRoutes) {
        const res = await core.fetchJson(route.path, { method: route.method });
        assert.equal(res.status, 401, `Expected 401 on unauthenticated ${route.method} ${route.path}, got ${res.status}`);
        assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
      }

      const gwUnauth = await core.fetchJson("/v1/models");
      assert.equal(gwUnauth.status, 401);

      const crossPing = await core.fetchJson<{ error: string }>("/api/ping", {
        headers: { origin: "https://evil.example" },
      });
      assert.equal(crossPing.status, 403);
      assert.equal(crossPing.body.error, "cross-origin request forbidden");

      const crossStatus = await core.fetchJson<{ error: string }>("/api/status", {
        token,
        headers: { "sec-fetch-site": "cross-site" },
      });
      assert.equal(crossStatus.status, 403);
      assert.equal(crossStatus.body.error, "cross-origin request forbidden");

      const { ticket } = await core.issueTicket(token);
      const firstUse = await core.openSse("/api/events", {
        ticket,
        stopWhen: (ev) => ev.type === "ready",
      });
      assert.equal(firstUse.length, 1);

      const secondUse = await core.fetchJson(`/api/events?ticket=${encodeURIComponent(ticket)}`);
      assert.equal(secondUse.status, 401);
    });
  });

  it(testId("F8", 2, 2, "Settings validation and optimistic concurrency errors (428, 409, 400)"), async () => {
    await withCore("f8-t2-02", {}, async ({ core, token }) => {
      const missingRev = await core.fetchJson("/api/settings", {
        method: "PATCH",
        token,
        body: { values: { theme: "dark" } },
      });
      assert.equal(missingRev.status, 428);

      const staleRev = await core.fetchJson<{ error: string; current: SettingsSnapshot }>("/api/settings", {
        method: "PATCH",
        token,
        body: { revision: 99, values: { theme: "dark" } },
      });
      assert.equal(staleRev.status, 409);
      assert.equal(staleRev.body.current.revision, 0);

      const extraTopKey = await core.fetchJson<{ error: string }>("/api/settings", {
        method: "PATCH",
        token,
        body: { revision: 0, values: {}, extra: 1 },
      });
      assert.equal(extraTopKey.status, 400);
      assert.equal(extraTopKey.body.error, "expected revision and values");

      const badValues = [
        { fontSize: 99 },
        { theme: "neon" },
        { language: "fr-FR" },
        { font: "comic" },
        { serverName: "   " },
        { unknownKey: "abc" },
      ];
      for (const values of badValues) {
        const res = await core.fetchJson("/api/settings", {
          method: "PATCH",
          token,
          body: { revision: 0, values },
        });
        assert.equal(res.status, 400, `Expected 400 for invalid settings ${JSON.stringify(values)}, got ${res.status}`);
      }

      const current = await core.fetchJson<SettingsSnapshot>("/api/settings", { token });
      assert.equal(current.status, 200);
      assert.equal(current.body.revision, 0);
    });
  });

  it(testId("F8", 2, 3, "Gateway /v1/* validation and missing-provider error handling (400, 404, 401, 501)"), async () => {
    await withCore("f8-t2-03", {}, async ({ core, token }) => {
      const missingChatModel = await core.fetchJson("/v1/chat/completions", {
        method: "POST",
        token,
        body: { messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(missingChatModel.status, 400);

      const noProvidersChat = await core.fetchJson("/v1/chat/completions", {
        method: "POST",
        token,
        body: { model: "nonexistent-model", messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(noProvidersChat.status, 404);

      const missingAnthModel = await core.fetchJson<{ type: string; error: { type: string; message: string } }>("/v1/messages", {
        method: "POST",
        token,
        body: { max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(missingAnthModel.status, 400);
      assert.equal(missingAnthModel.body.type, "error");
      assert.equal(missingAnthModel.body.error.type, "invalid_request_error");

      const nonTextChat = await core.fetchJson("/v1/chat/completions", {
        method: "POST",
        token,
        body: {
          model: "mock-gpt-4o",
          messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/a.png" } }] }],
        },
      });
      assert.equal(nonTextChat.status, 501);

      const badToken = await core.fetchJson("/v1/models", {
        headers: { authorization: "Bearer crg_invalid_token_value_12345" },
      });
      assert.equal(badToken.status, 401);
    });
  });

  it(testId("F8", 2, 4, "/api/shutdown rejects unauthenticated and proxy-forwarded requests, exits cleanly on valid loopback"), async () => {
    const sandbox = createSandbox("f8-t2-04");
    const core = await startCore({ sandbox });
    let token: string | undefined;
    try {
      const local = await core.createLocalSession();
      token = local.token;

      const unauth = await core.fetchJson("/api/shutdown", { method: "POST", body: {} });
      assert.equal(unauth.status, 401);

      const forwarded = await core.fetchJson<{ error: string }>("/api/shutdown", {
        method: "POST",
        token,
        headers: { "x-forwarded-for": "1.2.3.4" },
        body: {},
      });
      assert.equal(forwarded.status, 403);
      assert.equal(forwarded.body.error, "shutdown is only accepted from this computer");

      const stillAlive = await core.fetchJson<{ ok: boolean }>("/api/ping");
      assert.equal(stillAlive.status, 200);
      assert.equal(stillAlive.body.ok, true);

      const validShutdown = await core.fetchJson<{ ok: boolean }>("/api/shutdown", {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(validShutdown.status, 202);
      assert.equal(validShutdown.body.ok, true);

      const exitState = await core.waitForExit(5000);
      assert.equal(core.exited(), true);
      assert.equal(exitState.code, 0);
    } finally {
      await core.kill().catch(() => undefined);
      await sandbox.cleanup();
    }
  });

  it(testId("F8", 2, 5, "Gateway propagates upstream 400 without retry and blocks double-delivery on mid-stream drop"), async () => {
    const llm = await startMockLlm([
      { status: 400, body: JSON.stringify({ error: { message: "bad prompt" } }) },
      { text: "partial-chunk-payload", chunk: 4, dropAfter: 2 },
    ]);
    try {
      await withCore("f8-t2-05", {}, async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, llm.baseUrl, "sk-mock-openai-failover-1234567890", "mock-gpt-4o");

        const badReqRes = await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: {
            model: "mock-gpt-4o",
            stream: false,
            messages: [{ role: "user", content: "trigger 400" }],
          },
        });
        assert.notEqual(badReqRes.status, 200);
        assert.equal(badReqRes.status, 400);
        assert.equal(llm.requests.length, 1);

        const streamDropRes = await fetch(`${core.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "mock-gpt-4o",
            stream: true,
            messages: [{ role: "user", content: "trigger mid-stream drop" }],
          }),
        });
        const dropText = await streamDropRes.text();
        assert.equal(llm.requests.length, 2, "Mid-stream drop must NOT trigger a retry / double delivery");
        if (streamDropRes.status === 200) {
          assert.match(dropText, /error/);
          assert.match(dropText, /no double delivery|outcome unknown/i);
        } else {
          assert.equal(streamDropRes.status, 502);
        }
      });
    } finally {
      await llm.close();
    }
  });

  it(testId("F8", 2, 6, "Secret redaction across Gateway/Pool APIs and Core stdout/stderr"), async () => {
    const openaiSecret = "sk-proj-e2etestsecretkey1234567890";
    const anthropicSecret = "sk-ant-api03-e2etestsecretkey1234567890";
    const sandbox = createSandbox("f8-t2-06");
    const core = await startCore({ sandbox });
    let token: string | undefined;
    try {
      const local = await core.createLocalSession();
      token = local.token;

      await addOpenAiVaultProvider(core, token, "http://127.0.0.1:1/v1", openaiSecret, "mock-gpt-4o");
      await addAnthropicVaultProvider(core, token, "http://127.0.0.1:2/v1", anthropicSecret, "mock-claude-sonnet");

      const rot = await core.fetchJson<{ token: string }>("/api/gateway/rotate-token", { method: "POST", token, body: {} });
      assert.equal(rot.status, 200);

      const pool = await core.fetchJson("/api/pool", { token });
      assert.equal(pool.status, 200);
      const gwStatus = await core.fetchJson("/api/gateway/status", { token });
      assert.equal(gwStatus.status, 200);
      const models = await core.fetchJson("/v1/models", { token });
      assert.equal(models.status, 200);

      await core.shutdown(token);

      const forbidden = [openaiSecret, anthropicSecret, token, rot.body.token];
      assertNoCredentialLeaks(pool.body, forbidden, { source: "GET /api/pool" });
      assertNoCredentialLeaks(gwStatus.body, forbidden, { source: "GET /api/gateway/status" });
      assertNoCredentialLeaks(models.body, forbidden, { source: "GET /v1/models" });
      assertNoCredentialLeaks(core.stdout(), forbidden, { source: "core.stdout" });
      assertNoCredentialLeaks(core.stderr(), forbidden, { source: "core.stderr" });
    } finally {
      await core.kill().catch(() => undefined);
      await sandbox.cleanup();
    }
  });
});

describe("F17: Persistent Terminals (Core HTTP + SSE PTY Lifecycle)", () => {
  it(testId("F17", 1, 1, "Create, get, and list persistent terminal by threadKey"), async () => {
    await withCore("f17-t1-01", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      const createdIds: string[] = [];
      try {
        const createRes = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { threadKey: "coder/f17-1", cwd: termDir },
        });
        assert.equal(createRes.status, 201);
        createdIds.push(createRes.body.id);
        assert.equal(createRes.body.id, "term-coder-f17-1");
        assert.equal(createRes.body.threadKey, "coder/f17-1");
        assert.equal(createRes.body.cwd, termDir);
        assert.equal(createRes.body.running, true);
        assert.ok(typeof createRes.body.pid === "number" && createRes.body.pid > 0);

        const listRes = await core.fetchJson<{ terminals: TerminalSnapshotView[] }>(
          "/api/terminals?threadKey=coder%2Ff17-1",
          { token },
        );
        assert.equal(listRes.status, 200);
        assert.ok(listRes.body.terminals.some((term) => term.id === "term-coder-f17-1"));

        const getRes = await core.fetchJson<TerminalSnapshotView>("/api/terminals/term-coder-f17-1", { token });
        assert.equal(getRes.status, 200);
        assert.equal(getRes.body.id, "term-coder-f17-1");
        assert.equal(getRes.body.pid, createRes.body.pid);
      } finally {
        for (const id of createdIds) {
          await core.fetchJson(`/api/terminals/${encodeURIComponent(id)}`, { method: "DELETE", token }).catch(() => undefined);
        }
      }
    });
  });

  it(testId("F17", 1, 2, "Interactive terminal input & stdout polling"), async () => {
    await withCore("f17-t1-02", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      const tid = "f17-input-term";
      try {
        const created = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: tid, threadKey: "coder/f17-2", cwd: termDir },
        });
        assert.equal(created.status, 201);

        const inputRes = await core.fetchJson<{ ok: boolean }>(`/api/terminals/${tid}/input`, {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("F17_INPUT_OK_42") },
        });
        assert.equal(inputRes.status, 200);
        assert.equal(inputRes.body.ok, true);

        const snap = await pollUntil(async () => {
          const res = await core.fetchJson<TerminalSnapshotView>(`/api/terminals/${tid}`, { token });
          if (res.status !== 200) return null;
          return res.body.lines.some((line) => line.stream === "stdout" && line.text.includes("F17_INPUT_OK_42"))
            ? res.body
            : null;
        }, "F17_INPUT_OK_42 stdout line");

        for (let i = 1; i < snap.lines.length; i++) {
          assert.ok(snap.lines[i].seq > snap.lines[i - 1].seq, "line seq must increase monotonically");
        }
      } finally {
        await core.fetchJson(`/api/terminals/${tid}`, { method: "DELETE", token }).catch(() => undefined);
      }
    });
  });

  it(testId("F17", 1, 3, "Terminal SSE /api/terminals/:id/events initial snapshot and live line stream"), async () => {
    await withCore("f17-t1-03", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      const tid = "f17-sse-term";
      try {
        const created = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: tid, threadKey: "coder/f17-3", cwd: termDir },
        });
        assert.equal(created.status, 201);

        const { ticket } = await core.issueTicket(token);
        let sentInput = false;
        const events = await core.openSse(`/api/terminals/${tid}/events`, {
          ticket,
          timeoutMs: 12_000,
          onEvent: async (ev) => {
            if (ev.type === "snapshot" && !sentInput) {
              sentInput = true;
              const writeRes = await core.fetchJson<{ ok: boolean }>(`/api/terminals/${tid}/input`, {
                method: "POST",
                token,
                body: { data: terminalEchoCommand("F17_SSE_LIVE_99") },
              });
              assert.equal(writeRes.status, 200);
            }
          },
          stopWhen: (ev) => {
            const line = ev.line as { text?: string } | undefined;
            return ev.type === "line" && Boolean(line?.text?.includes("F17_SSE_LIVE_99"));
          },
        });

        assert.ok(events.length >= 2);
        assert.equal(events[0].type, "snapshot");
        assert.equal(events[0].id, tid);
        assert.equal(events[0].running, true);
        assert.ok(
          events.some((ev) => {
            const line = ev.line as { text?: string } | undefined;
            return ev.type === "line" && Boolean(line?.text?.includes("F17_SSE_LIVE_99"));
          }),
        );
      } finally {
        await core.fetchJson(`/api/terminals/${tid}`, { method: "DELETE", token }).catch(() => undefined);
      }
    });
  });

  it(testId("F17", 1, 4, "Multiple concurrent terminals per thread with independent streams"), async () => {
    await withCore("f17-t1-04", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      try {
        const t1 = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: "t-one", threadKey: "coder/f17-multi", cwd: termDir },
        });
        const t2 = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: "t-two", threadKey: "coder/f17-multi", cwd: termDir },
        });
        assert.equal(t1.status, 201);
        assert.equal(t2.status, 201);
        assert.notEqual(t1.body.pid, t2.body.pid);

        const list = await core.fetchJson<{ terminals: TerminalSnapshotView[] }>(
          "/api/terminals?threadKey=coder%2Ff17-multi",
          { token },
        );
        assert.equal(list.status, 200);
        const ids = list.body.terminals.map((x) => x.id).sort();
        assert.deepEqual(ids, ["t-one", "t-two"]);

        await core.fetchJson("/api/terminals/t-one/input", {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("MARKER_ONE_ALPHA") },
        });
        await core.fetchJson("/api/terminals/t-two/input", {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("MARKER_TWO_BETA") },
        });

        const snap1 = await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>("/api/terminals/t-one", { token });
          return r.body.lines.some((l) => l.text.includes("MARKER_ONE_ALPHA")) ? r.body : null;
        }, "t-one marker");
        const snap2 = await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>("/api/terminals/t-two", { token });
          return r.body.lines.some((l) => l.text.includes("MARKER_TWO_BETA")) ? r.body : null;
        }, "t-two marker");

        assert.equal(snap1.lines.some((l) => l.text.includes("MARKER_TWO_BETA")), false);
        assert.equal(snap2.lines.some((l) => l.text.includes("MARKER_ONE_ALPHA")), false);

        const del1 = await core.fetchJson<{ ok: boolean }>("/api/terminals/t-one", { method: "DELETE", token });
        assert.equal(del1.status, 200);
        assert.equal(del1.body.ok, true);

        const afterDelInput = await core.fetchJson<{ ok: boolean }>("/api/terminals/t-two/input", {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("MARKER_TWO_STILL_ALIVE") },
        });
        assert.equal(afterDelInput.status, 200);
        assert.equal(afterDelInput.body.ok, true);

        await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>("/api/terminals/t-two", { token });
          return r.body.running && r.body.lines.some((l) => l.text.includes("MARKER_TWO_STILL_ALIVE")) ? r.body : null;
        }, "t-two alive after t-one deleted");
      } finally {
        await core.fetchJson("/api/terminals/t-one", { method: "DELETE", token }).catch(() => undefined);
        await core.fetchJson("/api/terminals/t-two", { method: "DELETE", token }).catch(() => undefined);
      }
    });
  });

  it(testId("F17", 1, 5, "Reopen terminal after natural exit AND after DELETE"), async () => {
    await withCore("f17-t1-05", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      const tid = "t-reopen";
      try {
        const first = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: tid, threadKey: "coder/reopen", cwd: termDir },
        });
        assert.equal(first.status, 201);

        await core.fetchJson(`/api/terminals/${tid}/input`, {
          method: "POST",
          token,
          body: { data: terminalExitCommand() },
        });

        await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>(`/api/terminals/${tid}`, { token });
          return r.status === 200 && r.body.running === false ? r.body : null;
        }, "natural exit of t-reopen");

        const reopened = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: tid, threadKey: "coder/reopen", cwd: termDir },
        });
        assert.equal(reopened.status, 201);
        assert.equal(reopened.body.running, true);
        assert.equal(reopened.body.exitCode, null);

        await core.fetchJson(`/api/terminals/${tid}/input`, {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("REOPENED_AFTER_EXIT") },
        });
        await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>(`/api/terminals/${tid}`, { token });
          return r.body.lines.some((l) => l.text.includes("REOPENED_AFTER_EXIT")) ? r.body : null;
        }, "reopened terminal output");

        const delRes = await core.fetchJson<{ ok: boolean }>(`/api/terminals/${tid}`, { method: "DELETE", token });
        assert.equal(delRes.status, 200);
        assert.equal(delRes.body.ok, true);

        const missing = await core.fetchJson(`/api/terminals/${tid}`, { token });
        assert.equal(missing.status, 404);

        const recreated = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: tid, threadKey: "coder/reopen", cwd: termDir },
        });
        assert.equal(recreated.status, 201);
        assert.equal(recreated.body.running, true);
      } finally {
        await core.fetchJson(`/api/terminals/${tid}`, { method: "DELETE", token }).catch(() => undefined);
      }
    });
  });

  it(testId("F17", 1, 6, "One-shot command terminal executes and records exit code"), async () => {
    await withCore("f17-t1-06", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      let createdId: string | undefined;
      try {
        const res = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: {
            threadKey: "coder/oneshot",
            cwd: termDir,
            command: terminalOneShotCommand("F17_ONE_SHOT", 7),
          },
        });
        assert.equal(res.status, 201);
        createdId = res.body.id;
        assert.match(createdId, /^coder\/oneshot-cmd-/);

        const finished = await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>(`/api/terminals/${encodeURIComponent(createdId!)}`, { token });
          return r.status === 200 && r.body.running === false ? r.body : null;
        }, "one-shot terminal completion");

        assert.equal(finished.exitCode, 7);
        assert.ok(finished.lines.some((l) => l.stream === "stdout" && l.text.includes("F17_ONE_SHOT")));
      } finally {
        if (createdId) {
          await core.fetchJson(`/api/terminals/${encodeURIComponent(createdId)}`, { method: "DELETE", token }).catch(() => undefined);
        }
      }
    });
  });

  it(testId("F17", 2, 1, "Reject invalid cwd (missing dir and regular file path) with 400 without crashing Core"), async () => {
    await withCore("f17-t2-01", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const missingDir = join(sandbox.root, "missing-dir");
      const notADir = join(sandbox.root, "regular-file.txt");
      writeFileSync(notADir, "plain file", "utf8");

      const r1 = await core.fetchJson("/api/terminals", {
        method: "POST",
        token,
        body: { id: "bad-1", threadKey: "coder/bad", cwd: missingDir },
      });
      assert.equal(r1.status, 400);

      const r2 = await core.fetchJson("/api/terminals", {
        method: "POST",
        token,
        body: { threadKey: "coder/bad", cwd: missingDir, command: "echo hi" },
      });
      assert.equal(r2.status, 400);

      const r3 = await core.fetchJson("/api/terminals", {
        method: "POST",
        token,
        body: { id: "bad-2", threadKey: "coder/bad", cwd: notADir },
      });
      assert.equal(r3.status, 400);

      const health = await core.fetchJson<{ ok: boolean }>("/api/health", { token });
      assert.equal(health.status, 200);
      assert.equal(health.body.ok, true);
    });
  });

  it(testId("F17", 2, 2, "Unknown terminal id returns 404 on read/SSE/input and { ok: false } on delete"), async () => {
    await withCore("f17-t2-02", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ core, token }) => {
      const getRes = await core.fetchJson("/api/terminals/no-such-term", { token });
      assert.equal(getRes.status, 404);

      const sseRes = await core.fetchJson("/api/terminals/no-such-term/events", { token });
      assert.equal(sseRes.status, 404);

      const inputRes = await core.fetchJson<{ ok: boolean }>("/api/terminals/no-such-term/input", {
        method: "POST",
        token,
        body: { data: "hi\n" },
      });
      assert.equal(inputRes.status, 404);
      assert.equal(inputRes.body.ok, false);

      const delRes = await core.fetchJson<{ ok: boolean }>("/api/terminals/no-such-term", {
        method: "DELETE",
        token,
      });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.body.ok, false);
    });
  });

  it(testId("F17", 2, 3, "Writing input to an exited terminal is rejected (404 { ok: false })"), async () => {
    await withCore("f17-t2-03", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      let tid: string | undefined;
      try {
        const res = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: {
            threadKey: "coder/exited-input",
            cwd: termDir,
            command: terminalOneShotCommand("BYE_EXITED", 0),
          },
        });
        assert.equal(res.status, 201);
        tid = res.body.id;

        await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>(`/api/terminals/${encodeURIComponent(tid!)}`, { token });
          return r.status === 200 && r.body.running === false ? r.body : null;
        }, "one-shot exit");

        const inputRes = await core.fetchJson<{ ok: boolean }>(`/api/terminals/${encodeURIComponent(tid)}/input`, {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("SHOULD_FAIL") },
        });
        assert.equal(inputRes.status, 404);
        assert.equal(inputRes.body.ok, false);

        const after = await core.fetchJson<TerminalSnapshotView>(`/api/terminals/${encodeURIComponent(tid)}`, { token });
        assert.equal(after.body.running, false);
      } finally {
        if (tid) {
          await core.fetchJson(`/api/terminals/${encodeURIComponent(tid)}`, { method: "DELETE", token }).catch(() => undefined);
        }
      }
    });
  });

  it(testId("F17", 2, 4, "Incremental ?since= line cursor and threadKey list isolation"), async () => {
    await withCore("f17-t2-04", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      try {
        const a = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: "tA", threadKey: "coder/tk-a", cwd: termDir },
        });
        const b = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: "tB", threadKey: "coder/tk-b", cwd: termDir },
        });
        assert.equal(a.status, 201);
        assert.equal(b.status, 201);

        await core.fetchJson("/api/terminals/tA/input", {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("F17_SINCE_FIRST") },
        });

        const snap1 = await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>("/api/terminals/tA", { token });
          return r.body.lines.some((l) => l.text.includes("F17_SINCE_FIRST")) ? r.body : null;
        }, "first marker");
        const seq1 = snap1.seq;

        await core.fetchJson("/api/terminals/tA/input", {
          method: "POST",
          token,
          body: { data: terminalEchoCommand("F17_SINCE_SECOND") },
        });

        const delta = await pollUntil(async () => {
          const r = await core.fetchJson<TerminalSnapshotView>(`/api/terminals/tA?since=${seq1}`, { token });
          return r.body.lines.some((l) => l.text.includes("F17_SINCE_SECOND")) ? r.body : null;
        }, "second marker via ?since=");

        assert.equal(delta.lines.some((l) => l.text.includes("F17_SINCE_FIRST")), false);
        assert.ok(delta.lines.every((l) => l.seq > seq1));

        const listA = await core.fetchJson<{ terminals: TerminalSnapshotView[] }>(
          "/api/terminals?threadKey=coder%2Ftk-a",
          { token },
        );
        assert.equal(listA.status, 200);
        assert.deepEqual(
          listA.body.terminals.map((t) => t.id),
          ["tA"],
        );
      } finally {
        await core.fetchJson("/api/terminals/tA", { method: "DELETE", token }).catch(() => undefined);
        await core.fetchJson("/api/terminals/tB", { method: "DELETE", token }).catch(() => undefined);
      }
    });
  });

  it(testId("F17", 2, 5, "Idempotent ensure on running terminal does not spawn duplicate PID"), async () => {
    await withCore("f17-t2-05", { extraEnv: { CRANE_NO_TERMINAL: "0" } }, async ({ sandbox, core, token }) => {
      const termDir = join(sandbox.root, "term-cwd");
      mkdirSync(termDir, { recursive: true });
      const tid = "t-idem";
      try {
        const first = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: tid, threadKey: "coder/idem", cwd: termDir },
        });
        const second = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
          method: "POST",
          token,
          body: { id: tid, threadKey: "coder/idem", cwd: termDir },
        });
        assert.equal(first.status, 201);
        assert.equal(second.status, 201);
        assert.equal(second.body.pid, first.body.pid);
        assert.equal(second.body.running, true);

        const list = await core.fetchJson<{ terminals: TerminalSnapshotView[] }>(
          "/api/terminals?threadKey=coder%2Fidem",
          { token },
        );
        assert.equal(list.body.terminals.filter((t) => t.id === tid).length, 1);
      } finally {
        await core.fetchJson(`/api/terminals/${tid}`, { method: "DELETE", token }).catch(() => undefined);
      }
    });
  });

  it(testId("F17", 2, 6, "Windows/POSIX process cleanup releases cwd handle for clean sandbox removal"), async () => {
    const sandbox = createSandbox("f17-t2-06");
    const core = await startCore({ sandbox, extraEnv: { CRANE_NO_TERMINAL: "0" } });
    const termDir = join(sandbox.root, "term-cwd-lock-check");
    mkdirSync(termDir, { recursive: true });
    let token: string | undefined;
    try {
      const auth = await core.createLocalSession();
      token = auth.token;

      const t1 = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
        method: "POST",
        token,
        body: { id: "clean-1", threadKey: "coder/clean", cwd: termDir },
      });
      const t2 = await core.fetchJson<TerminalSnapshotView>("/api/terminals", {
        method: "POST",
        token,
        body: { id: "clean-2", threadKey: "coder/clean", cwd: termDir },
      });
      assert.equal(t1.status, 201);
      assert.equal(t2.status, 201);

      const d1 = await core.fetchJson<{ ok: boolean }>("/api/terminals/clean-1", { method: "DELETE", token });
      const d2 = await core.fetchJson<{ ok: boolean }>("/api/terminals/clean-2", { method: "DELETE", token });
      assert.equal(d1.body.ok, true);
      assert.equal(d2.body.ok, true);

      await core.shutdown(token);
      assert.equal(core.exited(), true);
    } finally {
      await core.kill().catch(() => undefined);
    }
    await sandbox.cleanup();
  });
});

describe("F23: R6 Capabilities (Bot Appearance, Network, Web Perms, Pairing, Backup, Worktrees/Diff, Isolation)", () => {
  it(testId("F23", 1, 1, "Bot rename, pin, group, and flat appearance editing persistence"), async () => {
    await withCore("f23-t1-01", {}, async ({ core, token }) => {
      const created = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: {
          name: "Initial Bot",
          presetId: "grok",
          avatarShape: "squircle",
          avatarColor: "#2563eb",
          avatarExpression: "calm",
          avatarAccessory: "cap",
        },
      });
      assert.equal(created.status, 201);
      const botId = created.body.id;

      const updated = await core.fetchJson<BotView>(`/api/bots/${botId}`, {
        method: "PATCH",
        token,
        body: {
          name: "Renamed Bot",
          pinned: true,
          group: "Ops",
          avatarShape: "heart",
          avatarColor: "#10a37f",
          avatarExpression: "cheery",
          avatarAccessory: "glasses",
        },
      });
      assert.equal(updated.status, 200);
      assert.equal(updated.body.name, "Renamed Bot");
      assert.equal(updated.body.pinned, true);
      assert.equal(updated.body.group, "Ops");
      assert.equal(updated.body.avatarShape, "heart");
      assert.equal(updated.body.avatarColor, "#10a37f");
      assert.equal(updated.body.avatarExpression, "cheery");
      assert.equal(updated.body.avatarAccessory, "glasses");

      const fetched = await core.fetchJson<BotView>(`/api/bots/${botId}`, { token });
      assert.equal(fetched.status, 200);
      assert.equal(fetched.body.name, "Renamed Bot");
      assert.equal(fetched.body.avatarShape, "heart");
      assert.equal(fetched.body.avatarAccessory, "glasses");

      const cleared = await core.fetchJson<BotView>(`/api/bots/${botId}`, {
        method: "PATCH",
        token,
        body: { avatarAccessory: null },
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.avatarAccessory, undefined);
    });
  });

  it(testId("F23", 1, 2, "Global & per-Bot network mode and web-session resolution"), async () => {
    await withCore("f23-t1-02", {}, async ({ core, token }) => {
      const b1Res = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: { name: "Hark One", presetId: "hark" },
      });
      const b2Res = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: { name: "Cue Two", presetId: "cue" },
      });
      assert.equal(b1Res.status, 201);
      assert.equal(b2Res.status, 201);
      const b1 = b1Res.body;
      const b2 = b2Res.body;

      const setGlobalDirect = await core.fetchJson<{ defaultMode: string }>("/api/bots/network-default", {
        method: "PUT",
        token,
        body: { mode: "direct" },
      });
      assert.equal(setGlobalDirect.status, 200);
      assert.equal(setGlobalDirect.body.defaultMode, "direct");

      const s1 = await core.fetchJson<{ url: string; partition: string; network: string }>(`/api/bots/${b1.id}/web-session`, {
        token,
      });
      assert.equal(s1.status, 200);
      assert.equal(s1.body.network, "direct");
      assert.equal(s1.body.partition, `${E2E_CONFIG.electronPartitionPrefix}${b1.id}`);
      assert.ok(s1.body.url.startsWith("https://"));

      const patchB2 = await core.fetchJson<BotView>(`/api/bots/${b2.id}`, {
        method: "PATCH",
        token,
        body: { networkMode: "system" },
      });
      assert.equal(patchB2.status, 200);

      const s2 = await core.fetchJson<{ network: string }>(`/api/bots/${b2.id}/web-session`, { token });
      assert.equal(s2.status, 200);
      assert.equal(s2.body.network, "system");

      const s1After = await core.fetchJson<{ network: string }>(`/api/bots/${b1.id}/web-session`, { token });
      assert.equal(s1After.body.network, "direct");

      const listRes = await core.fetchJson<{ network: { defaultMode: string } }>("/api/bots", { token });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.network.defaultMode, "direct");

      await core.fetchJson(`/api/bots/${b2.id}`, { method: "PATCH", token, body: { networkMode: "default" } });
      await core.fetchJson("/api/bots/network-default", { method: "PUT", token, body: { mode: "system" } });
      const s2Reset = await core.fetchJson<{ network: string }>(`/api/bots/${b2.id}/web-session`, { token });
      assert.equal(s2Reset.body.network, "system");
    });
  });

  it(testId("F23", 1, 3, "Desktop-granted Bot web permissions (POST / GET / DELETE)"), async () => {
    await withCore("f23-t1-03", { desktop: true }, async ({ core, token }) => {
      const bot = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: { name: "Perm Bot", presetId: "grok" },
      });
      assert.equal(bot.status, 201);

      const grant = await core.fetchJson<{ permissions: Array<{ origin: string; permission: string }> }>(
        `/api/bots/${bot.body.id}/web-permissions`,
        {
          method: "POST",
          token,
          body: { origin: "https://grok.com/chat/abc", permission: "microphone" },
        },
      );
      assert.equal(grant.status, 200);
      assert.equal(grant.body.permissions.length, 1);
      assert.equal(grant.body.permissions[0].origin, "https://grok.com");
      assert.equal(grant.body.permissions[0].permission, "microphone");

      const listed = await core.fetchJson<{ permissions: Array<{ origin: string; permission: string }> }>(
        `/api/bots/${bot.body.id}/web-permissions`,
        { token },
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body.permissions.length, 1);

      const revoked = await core.fetchJson<{ permissions: Array<{ origin: string; permission: string }> }>(
        `/api/bots/${bot.body.id}/web-permissions`,
        {
          method: "DELETE",
          token,
          body: { origin: "https://grok.com", permission: "microphone" },
        },
      );
      assert.equal(revoked.status, 200);
      assert.deepEqual(revoked.body.permissions, []);
    });
  });

  it(testId("F23", 1, 4, "Mobile sync connection info, device pairing, rename, and revocation"), async () => {
    await withCore("f23-t1-04", {}, async ({ core, token }) => {
      const conn = await core.fetchJson<{
        serverName: string;
        host: string;
        port: number;
        lan: boolean;
        tls: boolean;
        addresses: string[];
      }>("/api/connection", { token });
      assert.equal(conn.status, 200);
      assert.equal(conn.body.port, core.port);
      assert.ok(conn.body.addresses.length >= 1);

      const pairCreate = await core.fetchJson<{ code: string; expires: number; check: string }>("/api/devices/pair", {
        method: "POST",
        token,
        body: { local: false },
      });
      assert.equal(pairCreate.status, 200);
      assert.ok(pairCreate.body.code.length >= 8);

      const normalizedCode = pairCreate.body.code.toLowerCase().replace("-", " ");
      const pairRedeem = await core.fetchJson<{ deviceId: string; token: string; check: string }>("/api/pair", {
        method: "POST",
        body: { code: normalizedCode, name: "Phone One" },
      });
      assert.equal(pairRedeem.status, 200);
      assert.ok(pairRedeem.body.token.startsWith("crd_"));
      const phoneTok = pairRedeem.body.token;

      const devices = await core.fetchJson<Array<{ id: string; name: string; current: boolean; hash?: string }>>("/api/devices", {
        token: phoneTok,
      });
      assert.equal(devices.status, 200);
      const selfDev = devices.body.find((d) => d.id === pairRedeem.body.deviceId);
      assert.ok(selfDev);
      assert.equal(selfDev.current, true);
      assert.equal(selfDev.hash, undefined);

      const renamed = await core.fetchJson<{ id: string; name: string }>(`/api/devices/${pairRedeem.body.deviceId}`, {
        method: "PATCH",
        token,
        body: { name: "书房平板" },
      });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.body.name, "书房平板");

      const revoked = await core.fetchJson<{ ok: boolean }>(`/api/devices/${pairRedeem.body.deviceId}`, {
        method: "DELETE",
        token,
      });
      assert.equal(revoked.status, 200);
      assert.equal(revoked.body.ok, true);

      const denied = await core.fetchJson("/api/status", { token: phoneTok });
      assert.equal(denied.status, 401);
    });
  });

  it(testId("F23", 1, 5, "Encrypted workspace backup export and cross-sandbox restore round-trip"), async () => {
    const passphrase = "correct-horse-battery-99";
    let exportedBundle: Record<string, unknown> | undefined;

    await withCore("f23-t1-05-src", {}, async ({ core, token }) => {
      const botRes = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: {
          name: "Backup Bot",
          transport: "native",
          avatarShape: "gem",
          avatarExpression: "curious",
        },
      });
      assert.equal(botRes.status, 201);

      const companionRes = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: { name: "Backup Companion", transport: "native" },
      });
      assert.equal(companionRes.status, 201);

      const roomRes = await core.fetchJson<{ id: string; title: string }>("/api/rooms", {
        method: "POST",
        token,
        body: { title: "Backup Room", members: [botRes.body.id, companionRes.body.id] },
      });
      assert.equal(roomRes.status, 200);

      const exp = await core.fetchJson<{
        format: string;
        version: number;
        salt: string;
        iv: string;
        tag: string;
        data: string;
      }>("/api/bots/workspace-bundle/export", {
        method: "POST",
        token,
        body: { passphrase },
      });
      assert.equal(exp.status, 200);
      assert.equal(exp.body.format, E2E_CONFIG.backupFormat);
      assert.equal(exp.body.version, 1);
      assert.ok(exp.body.salt && exp.body.iv && exp.body.tag && exp.body.data);
      assertNoCredentialLeaks(exp.body, [passphrase], { source: "exported bundle" });
      exportedBundle = exp.body;
    });

    await withCore("f23-t1-05-dst", {}, async ({ core, token }) => {
      const imp = await core.fetchJson<{
        importedBots: string[];
        importedRooms: string[];
        importedMessages: number;
      }>("/api/bots/workspace-bundle/import", {
        method: "POST",
        token,
        body: { bundle: exportedBundle, passphrase },
      });
      assert.equal(imp.status, 200);
      assert.equal(imp.body.importedBots.length, 2);
      assert.equal(imp.body.importedRooms.length, 1);

      const botsList = await core.fetchJson<{ bots: BotView[] }>("/api/bots", { token });
      assert.equal(botsList.status, 200);
      const restoredBot = botsList.body.bots.find((b) => b.name === "Backup Bot");
      assert.ok(restoredBot);
      assert.equal(restoredBot.avatarShape, "gem");
      assert.equal(restoredBot.avatarExpression, "curious");
      const restoredCompanion = botsList.body.bots.find((b) => b.name === "Backup Companion");
      assert.ok(restoredCompanion);

      const roomsList = await core.fetchJson<Array<{ id: string; title: string; members: string[] }>>("/api/rooms", { token });
      assert.equal(roomsList.status, 200);
      const restoredRoom = roomsList.body.find((r) => r.title === "Backup Room");
      assert.ok(restoredRoom);
      assert.deepEqual(restoredRoom.members, [restoredBot.id, restoredCompanion.id]);
    });
  });

  it(testId("F23", 1, 6, "Temp Git repo project, worktree creation, Diff, stage/unstage, commit, and checkpoints"), async () => {
    await withCore("f23-t1-06", {}, async ({ sandbox, core, token }) => {
      const repoDir = join(sandbox.root, "repos", "demo");
      initTempGitRepo(repoDir);

      const proj = await core.fetchJson<{ id: string; primaryRepo: string }>("/api/projects", {
        method: "POST",
        token,
        body: { primaryRepo: repoDir, name: "Demo Repo" },
      });
      assert.equal(proj.status, 201);

      const branches = await core.fetchJson<{ current: string; branches: string[]; git: boolean }>(
        `/api/projects/${proj.body.id}/branches`,
        { token },
      );
      assert.equal(branches.status, 200);
      assert.equal(branches.body.git, true);
      assert.ok(branches.body.branches.length >= 1);

      const tk = "coder/wt-e2e";
      const encTk = encodeURIComponent(tk);
      const binding = await core.fetchJson<{ threadKey: string; worktreePath: string; mode: string }>("/api/worktrees/create", {
        method: "POST",
        token,
        body: { mode: "worktree", projectId: proj.body.id, repoPath: repoDir, threadKey: tk },
      });
      assert.equal(binding.status, 201);
      assert.equal(binding.body.mode, "worktree");

      try {
        writeFileSync(join(binding.body.worktreePath, "README.md"), "initial line\nmodified line\n", "utf8");

        const dirtyStatus = await core.fetchJson<{ git: boolean; clean: boolean; entries: unknown[] }>(
          `/api/worktrees/${encTk}/status`,
          { token },
        );
        assert.equal(dirtyStatus.status, 200);
        assert.equal(dirtyStatus.body.git, true);
        assert.equal(dirtyStatus.body.clean, false);
        assert.ok(dirtyStatus.body.entries.length >= 1);

        const diffUnstaged = await core.fetchJson<{ rawDiff: string; files: Array<{ path: string }> }>(
          `/api/worktrees/${encTk}/diff`,
          { token },
        );
        assert.equal(diffUnstaged.status, 200);
        assert.ok(diffUnstaged.body.rawDiff.includes("+modified line"));
        assert.ok(diffUnstaged.body.files.some((f) => f.path === "README.md"));

        const stageRes = await core.fetchJson(`/api/worktrees/${encTk}/stage`, {
          method: "POST",
          token,
          body: { path: "README.md" },
        });
        assert.equal(stageRes.status, 200);

        const diffStaged = await core.fetchJson<{ rawDiff: string; files: Array<{ path: string }> }>(
          `/api/worktrees/${encTk}/diff?staged=1`,
          { token },
        );
        assert.equal(diffStaged.status, 200);
        assert.ok(diffStaged.body.rawDiff.includes("+modified line"));

        const unstageRes = await core.fetchJson(`/api/worktrees/${encTk}/unstage`, {
          method: "POST",
          token,
          body: { path: "README.md" },
        });
        assert.equal(unstageRes.status, 200);

        const diffStagedEmpty = await core.fetchJson<{ rawDiff: string }>(`/api/worktrees/${encTk}/diff?staged=1`, {
          token,
        });
        assert.equal(diffStagedEmpty.status, 200);
        assert.equal(diffStagedEmpty.body.rawDiff.trim(), "");

        const cpCreate = await core.fetchJson<{ checkpoint: { id: string; treeSha: string } }>(
          `/api/worktrees/${encTk}/checkpoints`,
          { method: "POST", token, body: { label: "cp1" } },
        );
        assert.equal(cpCreate.status, 201);
        const cpId = cpCreate.body.checkpoint.id;

        const cpDiff = await core.fetchJson<{ patch: string; currentTreeSha: string }>(
          `/api/worktrees/${encTk}/checkpoints/${encodeURIComponent(cpId)}/diff`,
          { token },
        );
        assert.equal(cpDiff.status, 200);
        assert.equal(typeof cpDiff.body.patch, "string");
        assert.equal(typeof cpDiff.body.currentTreeSha, "string");

        await core.fetchJson(`/api/worktrees/${encTk}/stage`, {
          method: "POST",
          token,
          body: { path: "README.md" },
        });
        const commitRes = await core.fetchJson<{ sha: string }>(`/api/worktrees/${encTk}/commit`, {
          method: "POST",
          token,
          body: { message: "feat: e2e" },
        });
        assert.equal(commitRes.status, 200);
        assert.ok(commitRes.body.sha.length >= 7);

        const cleanStatus = await core.fetchJson<{ clean: boolean }>(`/api/worktrees/${encTk}/status`, { token });
        assert.equal(cleanStatus.status, 200);
        assert.equal(cleanStatus.body.clean, true);
      } finally {
        const rmRes = await core.fetchJson<{ removed: boolean }>(`/api/worktrees/${encTk}?force=1`, {
          method: "DELETE",
          token,
        });
        assert.equal(rmRes.status, 200);
        assert.equal(rmRes.body.removed, true);
      }
    });
  });

  it(testId("F23", 1, 7, "Temp Git worktree discard & checkpoint restore rollback"), async () => {
    await withCore("f23-t1-07", {}, async ({ sandbox, core, token }) => {
      const repoDir = join(sandbox.root, "repos", "rollback");
      initTempGitRepo(repoDir);
      writeFileSync(join(repoDir, "a.txt"), "base-a\n", "utf8");
      runGitSync(repoDir, ["add", "a.txt"]);
      runGitSync(repoDir, ["commit", "-m", "add a.txt"]);

      const tk = "coder/wt-rollback";
      const encTk = encodeURIComponent(tk);
      const binding = await core.fetchJson<{ worktreePath: string }>("/api/worktrees/create", {
        method: "POST",
        token,
        body: { mode: "worktree", projectId: "rollback-proj", repoPath: repoDir, threadKey: tk },
      });
      assert.equal(binding.status, 201);
      const wtFile = join(binding.body.worktreePath, "a.txt");

      try {
        writeFileSync(wtFile, "checkpoint-state\n", "utf8");
        const cp = await core.fetchJson<{ checkpoint: { id: string; treeSha: string } }>(
          `/api/worktrees/${encTk}/checkpoints`,
          { method: "POST", token, body: { label: "good" } },
        );
        assert.equal(cp.status, 201);

        writeFileSync(wtFile, "corrupted-state\n", "utf8");
        const cpDiff = await core.fetchJson<{ currentTreeSha: string }>(
          `/api/worktrees/${encTk}/checkpoints/${encodeURIComponent(cp.body.checkpoint.id)}/diff`,
          { token },
        );
        assert.equal(cpDiff.status, 200);

        const restoreRes = await core.fetchJson<{
          restored: { id: string };
          undoCheckpoint: { id: string };
          restoredTreeSha: string;
        }>(`/api/worktrees/${encTk}/checkpoints/restore`, {
          method: "POST",
          token,
          body: { checkpointId: cp.body.checkpoint.id, expectedTree: cpDiff.body.currentTreeSha },
        });
        assert.equal(restoreRes.status, 200);
        assert.ok(restoreRes.body.undoCheckpoint?.id);
        assert.equal(readFileSync(wtFile, "utf8"), "checkpoint-state\n");

        writeFileSync(wtFile, "discard-me\n", "utf8");
        const discardRes = await core.fetchJson<{ clean: boolean }>(`/api/worktrees/${encTk}/discard`, {
          method: "POST",
          token,
          body: { path: "a.txt" },
        });
        assert.equal(discardRes.status, 200);
        assert.equal(discardRes.body.clean, true);
        assert.equal(readFileSync(wtFile, "utf8"), "base-a\n");
      } finally {
        await core.fetchJson(`/api/worktrees/${encTk}?force=1`, { method: "DELETE", token }).catch(() => undefined);
      }
    });
  });

  it(
    testId(
      "F23",
      2,
      1,
      "Web permission security boundary: paired non-desktop token blocked (403) on POST, allowed on GET/DELETE; invalid inputs 400",
    ),
    async () => {
      await withCore("f23-t2-01", { desktop: true }, async ({ core, token: desktopTok }) => {
        const bot = await core.fetchJson<BotView>("/api/bots", {
          method: "POST",
          token: desktopTok,
          body: { name: "Boundary Bot", presetId: "grok" },
        });
        assert.equal(bot.status, 201);
        const bid = bot.body.id;

        const grantCam = await core.fetchJson(`/api/bots/${bid}/web-permissions`, {
          method: "POST",
          token: desktopTok,
          body: { origin: "https://grok.com", permission: "camera" },
        });
        assert.equal(grantCam.status, 200);

        const pairInfo = await core.fetchJson<{ code: string }>("/api/devices/pair", {
          method: "POST",
          token: desktopTok,
          body: { local: true },
        });
        assert.equal(pairInfo.status, 200);
        const paired = await core.fetchJson<{ token: string }>("/api/pair", {
          method: "POST",
          body: { code: pairInfo.body.code, name: "Paired Mobile" },
        });
        assert.equal(paired.status, 200);
        const nonDesktopTok = paired.body.token;

        const postBlocked = await core.fetchJson(`/api/bots/${bid}/web-permissions`, {
          method: "POST",
          token: nonDesktopTok,
          body: { origin: "https://grok.com", permission: "microphone" },
        });
        assert.equal(postBlocked.status, 403);

        const getAllowed = await core.fetchJson<{ permissions: Array<{ permission: string }> }>(
          `/api/bots/${bid}/web-permissions`,
          { token: nonDesktopTok },
        );
        assert.equal(getAllowed.status, 200);
        assert.equal(getAllowed.body.permissions.length, 1);

        const deleteAllowed = await core.fetchJson<{ permissions: unknown[] }>(`/api/bots/${bid}/web-permissions`, {
          method: "DELETE",
          token: nonDesktopTok,
          body: { origin: "https://grok.com", permission: "camera" },
        });
        assert.equal(deleteAllowed.status, 200);
        assert.deepEqual(deleteAllowed.body.permissions, []);

        const badPerm = await core.fetchJson(`/api/bots/${bid}/web-permissions`, {
          method: "POST",
          token: desktopTok,
          body: { origin: "https://grok.com", permission: "usb" },
        });
        assert.equal(badPerm.status, 400);

        const badOrigin = await core.fetchJson(`/api/bots/${bid}/web-permissions`, {
          method: "POST",
          token: desktopTok,
          body: { origin: "ftp://bad.example", permission: "microphone" },
        });
        assert.equal(badOrigin.status, 400);
      });
    },
  );

  it(
    testId("F23", 2, 2, "Bot validation errors (account-* ID alias, invalid avatar fields, unknown ID, non-webview web-session)"),
    async () => {
      await withCore("f23-t2-02", {}, async ({ core, token }) => {
        const accountAlias = await core.fetchJson("/api/bots", {
          method: "POST",
          token,
          body: { id: "account-123", name: "Alias Bot", presetId: "grok" },
        });
        assert.equal(accountAlias.status, 400);

        const badExpr = await core.fetchJson("/api/bots", {
          method: "POST",
          token,
          body: { name: "Bad Expr", presetId: "grok", avatarExpression: "bogus" },
        });
        assert.equal(badExpr.status, 400);

        const badAcc = await core.fetchJson("/api/bots", {
          method: "POST",
          token,
          body: { name: "Bad Acc", presetId: "grok", avatarAccessory: "jetpack" },
        });
        assert.equal(badAcc.status, 400);

        const first = await core.fetchJson<BotView>("/api/bots", {
          method: "POST",
          token,
          body: { id: "dup-bot", name: "First", presetId: "grok" },
        });
        assert.equal(first.status, 201);

        const dup = await core.fetchJson("/api/bots", {
          method: "POST",
          token,
          body: { id: "dup-bot", name: "Second", presetId: "grok" },
        });
        assert.equal(dup.status, 409);

        const missingPatch = await core.fetchJson("/api/bots/missing-bot", {
          method: "PATCH",
          token,
          body: { name: "Ghost" },
        });
        assert.equal(missingPatch.status, 404);

        const nativeBot = await core.fetchJson<BotView>("/api/bots", {
          method: "POST",
          token,
          body: { name: "Native Bot", transport: "native" },
        });
        assert.equal(nativeBot.status, 201);

        const nativeSession = await core.fetchJson(`/api/bots/${nativeBot.body.id}/web-session`, { token });
        assert.equal(nativeSession.status, 404);
      });
    },
  );

  it(testId("F23", 2, 3, "Pairing code single-use rotation and brute-force 429 rate limit"), async () => {
    await withCore("f23-t2-03-isolated", {}, async ({ core, token }) => {
      const c1 = await core.fetchJson<{ code: string }>("/api/devices/pair", { method: "POST", token, body: {} });
      const c2 = await core.fetchJson<{ code: string }>("/api/devices/pair", { method: "POST", token, body: {} });
      assert.equal(c1.status, 200);
      assert.equal(c2.status, 200);

      const ok = await core.fetchJson("/api/pair", {
        method: "POST",
        body: { code: c1.body.code, name: "Device One" },
      });
      assert.equal(ok.status, 200);

      const reuseC1 = await core.fetchJson("/api/pair", {
        method: "POST",
        body: { code: c1.body.code, name: "Replay" },
      });
      assert.equal(reuseC1.status, 401);

      const retiredC2 = await core.fetchJson("/api/pair", {
        method: "POST",
        body: { code: c2.body.code, name: "Stale Code" },
      });
      assert.equal(retiredC2.status, 401);

      // Replay and stale-code failures count toward the five attempts per client.
      for (let attempt = 3; attempt <= 5; attempt++) {
        const bad = await core.fetchJson("/api/pair", {
          method: "POST",
          body: { code: "AAAAA-BBBBB", name: `Probe ${attempt}` },
        });
        assert.equal(bad.status, 401, `Attempt ${attempt} expected 401, got ${bad.status}`);
      }
      const throttled = await core.fetchJson("/api/pair", {
        method: "POST",
        body: { code: "AAAAA-BBBBB", name: "Probe 6" },
      });
      assert.equal(throttled.status, 429);
    });
  });

  it(testId("F23", 2, 4, "Encrypted backup failure modes (short passphrase, wrong passphrase, tampered ciphertext, persona/secret exclusion)"), async () => {
    const validPass = "valid-passphrase-123";
    const botSecret = "sk-secret-backup-test-1234567890";
    let validBundle: {
      format: string;
      version: number;
      salt: string;
      iv: string;
      tag: string;
      data: string;
    } | undefined;

    await withCore("f23-t2-04-src", {}, async ({ core, token }) => {
      const apiBot = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: { name: "ApiKey Bot", presetId: "grok", botApiKey: botSecret },
      });
      assert.equal(apiBot.status, 201);

      const personaBot = await core.fetchJson<BotView>("/api/bots", {
        method: "POST",
        token,
        body: { name: "Persona Excluded", kind: "persona", transport: "native" },
      });
      assert.equal(personaBot.status, 201);

      const shortRes = await core.fetchJson("/api/bots/workspace-bundle/export", {
        method: "POST",
        token,
        body: { passphrase: "short" },
      });
      assert.equal(shortRes.status, 400);

      const exp = await core.fetchJson<typeof validBundle>("/api/bots/workspace-bundle/export", {
        method: "POST",
        token,
        body: { passphrase: validPass },
      });
      assert.equal(exp.status, 200);
      validBundle = exp.body;
      assertNoCredentialLeaks(validBundle, [botSecret, validPass], { source: "backup export" });

      const wrongPass = await core.fetchJson("/api/bots/workspace-bundle/import", {
        method: "POST",
        token,
        body: { bundle: validBundle, passphrase: "wrong-passphrase-999" },
      });
      assert.equal(wrongPass.status, 400);

      const tagBuf = Buffer.from(validBundle!.tag, "base64");
      tagBuf[0] ^= 0xff;
      const tamperedTag = { ...validBundle, tag: tagBuf.toString("base64") };
      const badTag = await core.fetchJson("/api/bots/workspace-bundle/import", {
        method: "POST",
        token,
        body: { bundle: tamperedTag, passphrase: validPass },
      });
      assert.equal(badTag.status, 400);

      const badFormat = await core.fetchJson("/api/bots/workspace-bundle/import", {
        method: "POST",
        token,
        body: { bundle: { ...validBundle, format: "wrong-format" }, passphrase: validPass },
      });
      assert.equal(badFormat.status, 400);
    });

    await withCore("f23-t2-04-dst", {}, async ({ core, token }) => {
      const imp = await core.fetchJson<{ importedBots: string[] }>("/api/bots/workspace-bundle/import", {
        method: "POST",
        token,
        body: { bundle: validBundle, passphrase: validPass },
      });
      assert.equal(imp.status, 200);

      const bots = await core.fetchJson<{ bots: BotView[] }>("/api/bots", { token });
      assert.equal(bots.status, 200);
      assert.ok(bots.body.bots.some((b) => b.name === "ApiKey Bot"));
      assert.equal(bots.body.bots.some((b) => b.name === "Persona Excluded"), false);
      assertNoCredentialLeaks(bots.body, [botSecret, validPass], { source: "restored bots list" });
    });
  });

  it(testId("F23", 2, 5, "One-Account-One-IP proxy isolation (409 conflict) and Bot/Account network boundary"), async () => {
    const proxy = await startMockProxy();
    try {
      await withCore("f23-t2-05", {}, async ({ core, token }) => {
        const login1 = await core.fetchJson<{
          account: { id: string; hasProxy: boolean };
          partition: string;
        }>("/api/bot-accounts/login", {
          method: "POST",
          token,
          body: { platformId: "hark", proxyUrl: proxy.url },
        });
        assert.equal(login1.status, 201);
        assert.equal(login1.body.account.hasProxy, true);
        assert.match(login1.body.partition, /^persist:crane-bot-account-/);

        const conflict = await core.fetchJson("/api/bot-accounts/login", {
          method: "POST",
          token,
          body: { platformId: "cue", proxyUrl: proxy.url },
        });
        assert.equal(conflict.status, 409);

        const login2 = await core.fetchJson<{
          account: { id: string };
          partition: string;
        }>("/api/bot-accounts/login", {
          method: "POST",
          token,
          body: { platformId: "cue" },
        });
        assert.equal(login2.status, 201);
        assert.notEqual(login2.body.partition, login1.body.partition);

        const acq = await core.fetchJson<{ proxyUrl?: string }>(
          `/api/bot-accounts/${login1.body.account.id}/proxy-acquire`,
          { method: "POST", token, body: {} },
        );
        assert.equal(acq.status, 200);

        const sess1 = await core.fetchJson<{ network: string; proxyPath?: string }>(
          `/api/bot-accounts/${login1.body.account.id}/login-session`,
          { token },
        );
        assert.equal(sess1.status, 200);
        assert.equal(sess1.body.network, "proxy");
        assert.ok(sess1.body.proxyPath?.includes(login1.body.account.id));

        const badNet = await core.fetchJson("/api/bots/network-default", {
          method: "PUT",
          token,
          body: { mode: "invalid" },
        });
        assert.equal(badNet.status, 400);
      });
    } finally {
      await proxy.close();
    }
  });

  it(
    testId(
      "F23",
      2,
      6,
      "Worktree dirty/ahead delete guard (409), stale checkpoint expectedTree (409), and non-existent project dir (400)",
    ),
    async () => {
      await withCore("f23-t2-06", {}, async ({ sandbox, core, token }) => {
        const missingProj = await core.fetchJson("/api/projects", {
          method: "POST",
          token,
          body: { primaryRepo: join(sandbox.root, "missing-repo") },
        });
        assert.equal(missingProj.status, 400);

        const repoDir = join(sandbox.root, "repos", "guard");
        initTempGitRepo(repoDir);

        const proj = await core.fetchJson<{ id: string }>("/api/projects", {
          method: "POST",
          token,
          body: { primaryRepo: repoDir, name: "Guard Repo" },
        });
        assert.equal(proj.status, 201);

        const tk = "coder/wt-guard";
        const encTk = encodeURIComponent(tk);
        const binding = await core.fetchJson<{ worktreePath: string }>("/api/worktrees/create", {
          method: "POST",
          token,
          body: { mode: "worktree", projectId: proj.body.id, repoPath: repoDir, threadKey: tk },
        });
        assert.equal(binding.status, 201);

        try {
          writeFileSync(join(binding.body.worktreePath, "README.md"), "dirty change\n", "utf8");

          const dirtyDel = await core.fetchJson<{ dirty?: boolean }>(`/api/worktrees/${encTk}`, {
            method: "DELETE",
            token,
          });
          assert.equal(dirtyDel.status, 409);

          const cp = await core.fetchJson<{ checkpoint: { id: string } }>(`/api/worktrees/${encTk}/checkpoints`, {
            method: "POST",
            token,
            body: { label: "guard-cp" },
          });
          assert.equal(cp.status, 201);

          const staleRestore = await core.fetchJson(`/api/worktrees/${encTk}/checkpoints/restore`, {
            method: "POST",
            token,
            body: {
              checkpointId: cp.body.checkpoint.id,
              expectedTree: "0000000000000000000000000000000000000000",
            },
          });
          assert.equal(staleRestore.status, 409);
        } finally {
          const forcedDel = await core.fetchJson<{ removed: boolean }>(`/api/worktrees/${encTk}?force=1`, {
            method: "DELETE",
            token,
          });
          assert.equal(forcedDel.status, 200);
          assert.equal(forcedDel.body.removed, true);
        }
      });
    },
  );
});
