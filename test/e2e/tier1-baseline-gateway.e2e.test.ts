import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  addAnthropicVaultProvider,
  addOpenAiVaultProvider,
  createAgentSession,
  e2eTestId,
  pollUntil,
  rawHttpRequest,
  sendSessionMessage,
  startCustomSseServer,
  withCoreSandbox,
  type RecordedCustomReq,
} from "./helpers/e2e-harness.ts";
import { REPO_ROOT } from "./support/core-harness.ts";
import { startMockLlm } from "./support/mock-llm.ts";
import { assertFileNoCredentialLeaks, assertNoCredentialLeaks } from "./support/redaction-guard.ts";
import { createSandbox } from "./support/sandbox.ts";

describe("F01: Workspace Init & Baseline", () => {
  it(e2eTestId("F01", 1, 1, "CLI --help, init, roles, and presets operate strictly inside sandbox CRANE_HOME"), async () => {
    const sandbox = createSandbox("f01-t1-01");
    try {
      const cliBin = join(REPO_ROOT, "bin", "crane.js");

      const help = spawnSync(process.execPath, [cliBin, "--help"], {
        cwd: REPO_ROOT,
        env: sandbox.env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(help.status, 0, `crane --help failed: ${help.stderr}`);
      assert.match(help.stdout, /crane/i);
      assert.ok(help.stdout.includes(sandbox.craneHome), "help output should reference sandbox CRANE_HOME");

      const init = spawnSync(process.execPath, [cliBin, "init"], {
        cwd: REPO_ROOT,
        env: sandbox.env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(init.status, 0, `crane init failed: ${init.stderr}`);
      assert.equal(existsSync(join(sandbox.craneHome, ".initialized")), true);
      assert.equal(existsSync(join(sandbox.craneHome, "roles.d", "coder.json")), true);
      assert.equal(existsSync(join(sandbox.craneHome, "roles.d", "companion.json")), true);

      const roles = spawnSync(process.execPath, [cliBin, "roles"], {
        cwd: REPO_ROOT,
        env: sandbox.env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(roles.status, 0, `crane roles failed: ${roles.stderr}`);
      assert.match(roles.stdout, /coder/);
      assert.match(roles.stdout, /companion/);

      const presets = spawnSync(process.execPath, [cliBin, "presets"], {
        cwd: REPO_ROOT,
        env: sandbox.env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(presets.status, 0, `crane presets failed: ${presets.stderr}`);
      assert.match(presets.stdout, /openai/);
      assert.match(presets.stdout, /anthropic/);
    } finally {
      await sandbox.cleanup();
    }
  });

  it(e2eTestId("F01", 1, 2, "Core HTTP boot exposes /api/ping, /api/health, /api/host, and /api/roles"), async () => {
    await withCoreSandbox("f01-t1-02", async ({ core, token }) => {
      const ping = await core.fetchJson<{ ok: boolean }>("/api/ping");
      assert.equal(ping.status, 200);
      assert.equal(ping.body.ok, true);

      const health = await core.fetchJson<{ ok: boolean; recovered: unknown[] }>("/api/health", { token });
      assert.equal(health.status, 200);
      assert.equal(health.body.ok, true);
      assert.equal(Array.isArray(health.body.recovered), true);

      const host = await core.fetchJson<{
        name: string;
        platform: string;
        arch: string;
        node: string;
        cpus: number;
      }>("/api/host", { token });
      assert.equal(host.status, 200);
      assert.equal(host.body.platform, process.platform);
      assert.equal(host.body.arch, process.arch);
      assert.equal(host.body.node, process.version);
      assert.ok(host.body.cpus > 0);

      const roles = await core.fetchJson<Array<{ id: string }>>("/api/roles", { token });
      assert.equal(roles.status, 200);
      assert.ok(roles.body.some((r) => r.id === "coder"));
      assert.ok(roles.body.some((r) => r.id === "companion"));
    });
  });

  it(e2eTestId("F01", 1, 3, "Desktop bootstrap authentication writes state/desktop.json and registers desktop device"), async () => {
    await withCoreSandbox(
      "f01-t1-03",
      async ({ sandbox, core, token }) => {
        const statePath = join(sandbox.craneHome, "state", "desktop.json");
        assert.equal(existsSync(statePath), true);
        const state = JSON.parse(readFileSync(statePath, "utf8")) as { pid: number; port: number };
        assert.equal(state.pid, core.pid);
        assert.equal(state.port, core.port);

        assert.ok(token.startsWith("crd_"));
        const status = await core.fetchJson<{ runningRoles: string[]; pendingApprovals: number }>("/api/status", { token });
        assert.equal(status.status, 200);

        const devices = await core.fetchJson<Array<{ id: string; desktop?: boolean }>>("/api/devices", { token });
        assert.equal(devices.status, 200);
        assert.ok(devices.body.some((d) => d.id === "desktop" || d.desktop === true));

        // Secret is single-use; re-redeeming bootstrap fails
        const secondBoot = await core.fetchJson("/api/desktop/bootstrap", {
          method: "POST",
          body: { secret: "already-consumed-secret-value-123456" },
        });
        assert.equal(secondBoot.status, 403);
      },
      { desktop: true },
    );
  });

  it(e2eTestId("F01", 1, 4, "Local workbench session & single-use SSE ticket handshake emits ready frame"), async () => {
    await withCoreSandbox("f01-t1-04", async ({ core, token }) => {
      const { ticket } = await core.issueTicket(token);
      assert.ok(ticket.length > 0);

      const events = await core.openSse("/api/events", {
        ticket,
        stopWhen: (ev) => ev.type === "ready",
      });
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "ready");
      assert.equal(events[0].pendingApprovals, 0);
    });
  });

  it(e2eTestId("F01", 1, 5, "Session creation & basic Agent chat turn via mock OpenAI provider"), async () => {
    const llm = await startMockLlm([{ text: "hello-from-f01", chunk: 6 }], { models: ["mock-gpt-4o"] });
    try {
      await withCoreSandbox("f01-t1-05", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, {
          baseUrl: llm.baseUrl,
          models: ["mock-gpt-4o"],
        });
        const { roleId, sessionId } = await createAgentSession(core, token, {
          roleId: "companion",
          model: "mock-gpt-4o",
          title: "F01 Chat",
        });

        const turn = await sendSessionMessage(core, token, roleId, sessionId, { text: "hello" });
        assert.equal(turn.status, 200);
        const assistantEv = turn.events.find((e) => e.type === "assistant");
        const doneEv = turn.events.find((e) => e.type === "done");
        assert.ok(assistantEv, `Expected assistant event, got: ${turn.raw}`);
        assert.equal(assistantEv.text, "hello-from-f01");
        assert.ok(doneEv, `Expected done event, got: ${turn.raw}`);
        assert.equal(doneEv.status, "done");
      });
    } finally {
      await llm.close();
    }
  });
});

describe("F02: Update Notice / Changelog Fix", () => {
  it(e2eTestId("F02", 1, 1, "GET /api/release serves shipped CHANGELOG.md version, date, and clean highlights"), async () => {
    await withCoreSandbox("f02-t1-01", async ({ core, token }) => {
      const rel = await core.fetchJson<{ version: string | null; date?: string; highlights: string[] }>("/api/release", {
        token,
      });
      assert.equal(rel.status, 200);
      assert.ok(rel.body.version && /^\d+\.\d+\.\d+/.test(rel.body.version), `Unexpected version: ${rel.body.version}`);
      assert.match(rel.body.date ?? "", /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(Array.isArray(rel.body.highlights) && rel.body.highlights.length >= 1 && rel.body.highlights.length <= 3);
      for (const h of rel.body.highlights) {
        assert.equal(h.includes("**"), false, `Highlight should strip bold markers: ${h}`);
        assert.equal(h.includes("`"), false, `Highlight should strip backticks: ${h}`);
      }
    });
  });

  it(e2eTestId("F02", 1, 2, "GET /api/release version matches package.json major.minor.patch baseline"), async () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
    const baseVer = pkg.version.split("-")[0];
    await withCoreSandbox("f02-t1-02", async ({ core, token }) => {
      const rel = await core.fetchJson<{ version: string | null }>("/api/release", { token });
      assert.equal(rel.status, 200);
      assert.ok(rel.body.version?.startsWith(baseVer), `Expected ${rel.body.version} to match ${baseVer}`);
    });
  });

  it(e2eTestId("F02", 1, 3, "GET /api/release returns identical payload under desktop-bootstrap and local-session auth"), async () => {
    let desktopPayload: unknown;
    await withCoreSandbox(
      "f02-t1-03-desk",
      async ({ core, token }) => {
        const rel = await core.fetchJson("/api/release", { token });
        assert.equal(rel.status, 200);
        desktopPayload = rel.body;
      },
      { desktop: true },
    );

    await withCoreSandbox("f02-t1-03-local", async ({ core, token }) => {
      const rel = await core.fetchJson("/api/release", { token });
      assert.equal(rel.status, 200);
      assert.deepEqual(rel.body, desktopPayload);
    });
  });

  it(e2eTestId("F02", 1, 4, "GET /api/release picks only the newest CHANGELOG.md section (<=3 highlights)"), async () => {
    const md = readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8");
    const firstHeaderMatch = /^## \[([^\]]+)\]/m.exec(md);
    assert.ok(firstHeaderMatch);
    await withCoreSandbox("f02-t1-04", async ({ core, token }) => {
      const rel = await core.fetchJson<{ version: string; highlights: string[] }>("/api/release", { token });
      assert.equal(rel.status, 200);
      assert.equal(rel.body.version, firstHeaderMatch[1]);
      assert.ok(rel.body.highlights.length <= 3);
    });
  });

  it(e2eTestId("F02", 1, 5, "GET /api/release rejects unauthenticated callers with 401 and is idempotent"), async () => {
    await withCoreSandbox("f02-t1-05", async ({ core, token }) => {
      const unauth = await core.fetchJson("/api/release");
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers.get("www-authenticate") ?? "", /Bearer realm="Crane Core"/);

      const first = await core.fetchJson("/api/release", { token });
      const second = await core.fetchJson("/api/release", { token });
      assert.equal(first.status, 200);
      assert.deepEqual(first.body, second.body);
    });
  });
});

describe("F03: CI & Windows Baseline Fixes", () => {
  it(e2eTestId("F03", 1, 1, "CI workflow and package.json define full install, build:ui, typecheck, lint, and test gates"), () => {
    const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "test.yml"), "utf8");
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    assert.match(ci, /npm ci/);
    assert.match(ci, /npm --prefix ui ci/);
    assert.match(ci, /npm run build:ui/);
    assert.match(ci, /npm run typecheck/);
    assert.match(ci, /npm --prefix ui run typecheck/);
    assert.match(ci, /npm run lint/);
    assert.match(ci, /npm test/);
    assert.match(pkg.scripts.test ?? "", /test:core/);
    assert.match(pkg.scripts["test:core"] ?? "", /scripts\/test-core\.mjs/);
  });

  it(e2eTestId("F03", 1, 2, "Home isolation & Windows-safe workspace file path normalization"), async () => {
    await withCoreSandbox("f03-t1-02", async ({ sandbox, core, token }) => {
      const wsDir = join(sandbox.root, "ws-f03");
      mkdirSync(join(wsDir, "nested"), { recursive: true });
      writeFileSync(join(wsDir, "nested", "hello.txt"), "ok\n", "utf8");

      await addOpenAiVaultProvider(core, token, {
        baseUrl: "http://127.0.0.1:1/v1",
        models: ["mock-gpt-4o"],
      });
      const { roleId, sessionId } = await createAgentSession(core, token, {
        roleId: "coder",
        workspace: wsDir,
      });

      const listRes = await core.fetchJson<{ path: string; dir: boolean; items: Array<{ name: string }> }>(
        `/api/roles/${roleId}/files?session=${encodeURIComponent(sessionId)}&path=nested`,
        { token },
      );
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.path, "nested");
      assert.equal(listRes.body.dir, true);
      assert.ok(listRes.body.items.some((i) => i.name === "hello.txt"));

      assert.equal(existsSync(join(sandbox.craneHome, "providers.json")), true);
      assert.equal(existsSync(join(sandbox.craneHome, "devices.json")), true);
      assert.equal(existsSync(join(sandbox.craneHome, "secrets", "keys.json")), true);
    });
  });

  it(e2eTestId("F03", 1, 3, "Secret store encrypts keys on disk and /api/security reports platform status"), async () => {
    const fakeKey = "sk-e2e-f03-secret-key-9876543210";
    await withCoreSandbox("f03-t1-03", async ({ sandbox, core, token }) => {
      await addOpenAiVaultProvider(core, token, {
        baseUrl: "http://127.0.0.1:1/v1",
        models: ["mock-gpt-4o"],
        apiKey: fakeKey,
      });

      const keysPath = join(sandbox.craneHome, "secrets", "keys.json");
      const raw = readFileSync(keysPath, "utf8");
      const parsed = JSON.parse(raw) as { format?: string; algorithm?: string };
      assert.equal(parsed.format, "crane-secrets");
      assert.equal(parsed.algorithm, process.platform === "win32" ? "dpapi-current-user" : "aes-256-gcm");
      assertFileNoCredentialLeaks(keysPath, [fakeKey]);

      const sec = await core.fetchJson<{ supported: boolean; ok: boolean; files: unknown[] }>("/api/security", { token });
      assert.equal(sec.status, 200);
      assert.equal(sec.body.supported, process.platform !== "win32");
      assert.equal(typeof sec.body.ok, "boolean");
      assert.equal(Array.isArray(sec.body.files), true);
    });
  });

  it(e2eTestId("F03", 1, 4, "Built ui/dist bundle is served at / with mandatory security headers"), async () => {
    await withCoreSandbox("f03-t1-04", async ({ core }) => {
      const res = await rawHttpRequest(core.port, "GET", "/");
      assert.equal(res.status, 200);
      assert.match(String(res.headers["content-type"] ?? ""), /text\/html/);
      assert.match(String(res.headers["content-security-policy"] ?? ""), /frame-ancestors 'none'/);
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["referrer-policy"], "no-referrer");
      assert.equal(res.headers["cache-control"], "no-cache");
    });
  });

  it(e2eTestId("F03", 1, 5, "Graceful shutdown removes desktop.json and exits cleanly with code 0"), async () => {
    await withCoreSandbox(
      "f03-t1-05",
      async ({ sandbox, core, token }) => {
        const deskJson = join(sandbox.craneHome, "state", "desktop.json");
        assert.equal(existsSync(deskJson), true);

        const shutRes = await core.fetchJson<{ ok: boolean }>("/api/shutdown", {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(shutRes.status, 202);
        assert.equal(shutRes.body.ok, true);

        const exitState = await core.waitForExit(5000);
        assert.equal(exitState.code, 0);
        assert.equal(existsSync(deskJson), false, "state/desktop.json must be removed on graceful shutdown");
      },
      { desktop: true },
    );
  });
});

describe("F04: Region Refusal Handling", () => {
  it(e2eTestId("F04", 1, 1, "Gateway rotates on 403 unsupported_country_region_territory to backup provider"), async () => {
    const llmA = await startMockLlm([
      {
        status: 403,
        body: JSON.stringify({
          error: {
            code: "unsupported_country_region_territory",
            message: "Country, region, or territory not supported",
          },
        }),
      },
    ]);
    const llmB = await startMockLlm([{ text: "from-backup-geo", json: true }]);
    try {
      await withCoreSandbox("f04-t1-01", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, {
          id: "geo-a",
          baseUrl: llmA.baseUrl,
          models: ["mock-gpt-4o"],
          apiKey: "sk-e2e-geo-a-1234567890",
        });
        await addOpenAiVaultProvider(core, token, {
          id: "geo-b",
          baseUrl: llmB.baseUrl,
          models: ["mock-gpt-4o"],
          apiKey: "sk-e2e-geo-b-1234567890",
        });

        const res = await core.fetchJson<{ choices: Array<{ message: { content: string } }> }>("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] },
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.choices[0].message.content, "from-backup-geo");
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F04", 1, 2, "Geo-refused key is NOT permanently disabled and succeeds on next direct request"), async () => {
    const llm = await startMockLlm([
      {
        status: 403,
        body: JSON.stringify({
          error: {
            code: "unsupported_country_region_territory",
            message: "Country, region, or territory not supported",
          },
        }),
      },
      { text: "recovered-ok", json: true },
    ]);
    try {
      await withCoreSandbox("f04-t1-02", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, {
          id: "geo-single",
          baseUrl: llm.baseUrl,
          models: ["mock-gpt-4o"],
          apiKey: "sk-e2e-geo-single-123456",
        });

        const first = await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "1" }] },
        });
        assert.equal(first.status, 403);

        const second = await core.fetchJson<{ choices: Array<{ message: { content: string } }> }>("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "2" }] },
        });
        assert.equal(second.status, 200);
        assert.equal(second.body.choices[0].message.content, "recovered-ok");
        assert.equal(llm.requests.length, 2);
      });
    } finally {
      await llm.close();
    }
  });

  it(e2eTestId("F04", 1, 3, "Agent role session rotates on 403 geo-refusal while /api/pool keeps key live.state === ok"), async () => {
    const llmA = await startMockLlm([
      {
        status: 403,
        body: JSON.stringify({ error: { code: "unsupported_country_region_territory", message: "region not supported" } }),
      },
    ]);
    const llmB = await startMockLlm([{ text: "role-geo-fallback", chunk: 6 }]);
    try {
      await withCoreSandbox("f04-t1-03", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, {
          id: "role-geo-a",
          baseUrl: llmA.baseUrl,
          models: ["mock-gpt-4o"],
          apiKey: "sk-e2e-role-geo-a-123456",
        });
        await addOpenAiVaultProvider(core, token, {
          id: "role-geo-b",
          baseUrl: llmB.baseUrl,
          models: ["mock-gpt-4o"],
          apiKey: "sk-e2e-role-geo-b-123456",
        });

        const { roleId, sessionId } = await createAgentSession(core, token, {
          roleId: "companion",
          model: "mock-gpt-4o",
        });
        const turn = await sendSessionMessage(core, token, roleId, sessionId, { text: "geo test" });
        assert.equal(turn.status, 200);
        const asst = turn.events.find((e) => e.type === "assistant");
        assert.equal(asst?.text, "role-geo-fallback");

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { state?: string; cooldownMs?: number } | null }> }>;
        }>("/api/pool", { token });
        assert.equal(pool.status, 200);
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.ok(provA);
        assert.equal(provA.keys[0]?.live?.state, "ok");
        assert.equal(provA.keys[0]?.live?.cooldownMs ?? 0, 0);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F04", 1, 4, "Gateway rotates on HTTP 400 FAILED_PRECONDITION User location is not supported"), async () => {
    const llmA = await startMockLlm([
      {
        status: 400,
        body: JSON.stringify({
          error: {
            code: 400,
            status: "FAILED_PRECONDITION",
            message: "User location is not supported for the API use.",
          },
        }),
      },
    ]);
    const llmB = await startMockLlm([{ text: "ok-400-geo", json: true }]);
    try {
      await withCoreSandbox("f04-t1-04", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, {
          id: "geo-400-a",
          baseUrl: llmA.baseUrl,
          models: ["mock-gpt-4o"],
          apiKey: "sk-e2e-geo-400-a-123456",
        });
        await addOpenAiVaultProvider(core, token, {
          id: "geo-400-b",
          baseUrl: llmB.baseUrl,
          models: ["mock-gpt-4o"],
          apiKey: "sk-e2e-geo-400-b-123456",
        });

        const res = await core.fetchJson<{ choices: Array<{ message: { content: string } }> }>("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] },
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.choices[0].message.content, "ok-400-geo");
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F04", 1, 5, "Gateway rotates across HTTP 451 legal refusal and Chinese 403 region refusal"), async () => {
    const llmA = await startMockLlm([{ status: 451, body: JSON.stringify({ error: { message: "Unavailable For Legal Reasons" } }) }]);
    const llmB = await startMockLlm([{ status: 403, body: JSON.stringify({ error: { message: "当前地区不支持此服务" } }) }]);
    const llmC = await startMockLlm([{ text: "ok-c-geo", json: true }]);
    try {
      await withCoreSandbox("f04-t1-05", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, { id: "geo-c-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-c-a-1234567890" });
        await addOpenAiVaultProvider(core, token, { id: "geo-c-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-c-b-1234567890" });
        await addOpenAiVaultProvider(core, token, { id: "geo-c-c", baseUrl: llmC.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-c-c-1234567890" });

        const res = await core.fetchJson<{ choices: Array<{ message: { content: string } }> }>("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] },
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.choices[0].message.content, "ok-c-geo");
      });
    } finally {
      await llmA.close();
      await llmB.close();
      await llmC.close();
    }
  });
});

describe("F05: 429 RPM vs 30m Credit Sleep", () => {
  it(e2eTestId("F05", 1, 1, "Gemini-style 429 PerMinute with quota/billing text classifies as rate_limit (not 30m)"), async () => {
    const llmA = await startMockLlm([
      {
        status: 429,
        body: JSON.stringify({
          error: {
            message:
              "You exceeded your current quota, please check your plan and billing details. Quota exceeded for quota metric 'GenerateContentPaidTierInputTokensPerModelPerMinute'. Please retry in 1s.",
          },
        }),
      },
    ]);
    const llmB = await startMockLlm([{ text: "rpm-backup", chunk: 6 }]);
    try {
      await withCoreSandbox("f05-t1-01", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "rpm-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-rpm-a-12345678" });
        await addOpenAiVaultProvider(core, token, { id: "rpm-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-rpm-b-12345678" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        const turn = await sendSessionMessage(core, token, roleId, sessionId, { text: "rpm" });
        assert.equal(turn.events.find((e) => e.type === "assistant")?.text, "rpm-backup");

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { state?: string; reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.state, "rest");
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        assert.ok((provA?.keys[0]?.live?.cooldownMs ?? 999_999) <= 2000);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F05", 1, 2, "Short 429 RPM key recovers after cooldown and serves subsequent request"), async () => {
    const llm = await startMockLlm([
      { status: 429, retryAfter: 1, body: JSON.stringify({ error: { message: "Rate limit per minute (RPM) reached" } }) },
      { text: "after-rpm", json: true },
    ]);
    try {
      await withCoreSandbox("f05-t1-02", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, { id: "rpm-rec", baseUrl: llm.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-rpm-rec-123456" });

        const first = await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "1" }] },
        });
        assert.equal(first.status, 429);

        const second = await pollUntil(async () => {
          const r = await core.fetchJson<{ choices?: Array<{ message: { content: string } }> }>("/v1/chat/completions", {
            method: "POST",
            token,
            body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "2" }] },
          });
          return r.status === 200 ? r.body : null;
        }, 5000, 150);
        assert.equal(second.choices?.[0]?.message.content, "after-rpm");
        assert.equal(llm.requests.length, 2);
      });
    } finally {
      await llm.close();
    }
  });

  it(e2eTestId("F05", 1, 3, "429 with docs URL containing /quota and /billing stays rate_limit (URL stripped)"), async () => {
    const llmA = await startMockLlm([
      {
        status: 429,
        retryAfter: 1,
        body: JSON.stringify({
          error: { message: "Rate limit exceeded. See https://example.com/docs/quota and https://example.com/billing" },
        }),
      },
    ]);
    const llmB = await startMockLlm([{ text: "url-strip-ok", chunk: 6 }]);
    try {
      await withCoreSandbox("f05-t1-03", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "url-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-url-a-12345678" });
        await addOpenAiVaultProvider(core, token, { id: "url-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-url-b-12345678" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        const turn = await sendSessionMessage(core, token, roleId, sessionId, { text: "url test" });
        assert.equal(turn.events.find((e) => e.type === "assistant")?.text, "url-strip-ok");

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { state?: string; reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        assert.ok((provA?.keys[0]?.live?.cooldownMs ?? 999_999) <= 2000);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F05", 1, 4, "DashScope Throttling.AllocationQuota 429 classifies as rate_limit (not no_credit)"), async () => {
    const llmA = await startMockLlm([
      {
        status: 429,
        body: JSON.stringify({ code: "Throttling.AllocationQuota", message: "Allocated quota exceeded, please try again in 1s." }),
      },
    ]);
    const llmB = await startMockLlm([{ text: "dash-ok", chunk: 6 }]);
    try {
      await withCoreSandbox("f05-t1-04", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "dash-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-dash-a-123456" });
        await addOpenAiVaultProvider(core, token, { id: "dash-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-dash-b-123456" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        const turn = await sendSessionMessage(core, token, roleId, sessionId, { text: "dash test" });
        assert.equal(turn.events.find((e) => e.type === "assistant")?.text, "dash-ok");

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { state?: string; reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        assert.ok((provA?.keys[0]?.live?.cooldownMs ?? 999_999) <= 2000);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F05", 1, 5, "402 billing / pure insufficient_quota sleeps 30m (no_credit)"), async () => {
    const llmA = await startMockLlm([
      { status: 402, body: JSON.stringify({ error: { message: "余额不足，请充值" } }) },
    ]);
    const llmB = await startMockLlm([{ text: "credit-backup-ok", chunk: 6 }]);
    try {
      await withCoreSandbox("f05-t1-05", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "cred-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-cred-a-123456" });
        await addOpenAiVaultProvider(core, token, { id: "cred-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-cred-b-123456" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        const turn = await sendSessionMessage(core, token, roleId, sessionId, { text: "credit test" });
        assert.equal(turn.events.find((e) => e.type === "assistant")?.text, "credit-backup-ok");

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { state?: string; reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.state, "rest");
        assert.equal(provA?.keys[0]?.live?.reason, "no_credit");
        assert.ok((provA?.keys[0]?.live?.cooldownMs ?? 0) >= 1_700_000, `Expected ~30m sleep, got ${provA?.keys[0]?.live?.cooldownMs}`);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });
});

describe("F06: Error-Body Retry-After Parse & Clamping", () => {
  it(e2eTestId("F06", 1, 1, "Parses retry-after-ms header accurately and recovers when cooldown elapses"), async () => {
    const llmA = await startMockLlm([
      { status: 429, headers: { "retry-after-ms": "1200" }, body: JSON.stringify({ error: { message: "slow down" } }) },
    ]);
    const llmB = await startMockLlm([{ text: "ra-ms-backup", chunk: 6 }]);
    try {
      await withCoreSandbox("f06-t1-01", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "ra-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-ra-a-123456789" });
        await addOpenAiVaultProvider(core, token, { id: "ra-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-ra-b-123456789" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        await sendSessionMessage(core, token, roleId, sessionId, { text: "ra ms" });

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { state?: string; reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        const cd = provA?.keys[0]?.live?.cooldownMs ?? 0;
        assert.ok(cd > 0 && cd <= 2000, `Expected cooldownMs in (0, 2000], got ${cd}`);

        const recovered = await pollUntil(async () => {
          const p = await core.fetchJson<{
            providers: Array<{ id: string; keys: Array<{ live?: { state?: string } }> }>;
          }>("/api/pool", { token });
          const st = p.body.providers.find((x) => x.id === pidA)?.keys[0]?.live?.state;
          return st === "ok" ? st : null;
        }, 5000, 150);
        assert.equal(recovered, "ok");
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F06", 1, 2, "Parses x-ratelimit-reset-requests duration header (1s) on 429"), async () => {
    const llmA = await startMockLlm([
      { status: 429, headers: { "x-ratelimit-reset-requests": "1s" }, body: JSON.stringify({ error: { message: "rate limited" } }) },
    ]);
    const llmB = await startMockLlm([{ text: "rl-reset-ok", chunk: 6 }]);
    try {
      await withCoreSandbox("f06-t1-02", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "rl-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-rl-a-123456789" });
        await addOpenAiVaultProvider(core, token, { id: "rl-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-rl-b-123456789" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        await sendSessionMessage(core, token, roleId, sessionId, { text: "rl reset" });

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        assert.ok((provA?.keys[0]?.live?.cooldownMs ?? 999_999) <= 2000);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F06", 1, 3, "Parses Google RPC RetryInfo.retryDelay even in >500-char JSON error body"), async () => {
    const longPad = "x".repeat(650);
    const llmA = await startMockLlm([
      {
        status: 429,
        body: JSON.stringify({
          error: {
            code: 429,
            message: `Rate limit per minute exceeded ${longPad}`,
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1.5s" }],
          },
        }),
      },
    ]);
    const llmB = await startMockLlm([{ text: "rpc-retry-ok", chunk: 6 }]);
    try {
      await withCoreSandbox("f06-t1-03", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "rpc-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-rpc-a-12345678" });
        await addOpenAiVaultProvider(core, token, { id: "rpc-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-rpc-b-12345678" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        await sendSessionMessage(core, token, roleId, sessionId, { text: "rpc retry" });

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        const cd = provA?.keys[0]?.live?.cooldownMs ?? 0;
        assert.ok(cd > 400 && cd <= 2500, `Expected cooldownMs near 1500ms, got ${cd}`);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F06", 1, 4, "Parses English and Chinese natural-language retry phrases in error body"), async () => {
    const llmA = await startMockLlm([
      { status: 429, body: JSON.stringify({ error: { message: "请求太快，2秒后重试" } }) },
    ]);
    const llmB = await startMockLlm([{ text: "zh-retry-ok", chunk: 6 }]);
    try {
      await withCoreSandbox("f06-t1-04", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "zh-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-zh-a-123456789" });
        await addOpenAiVaultProvider(core, token, { id: "zh-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-zh-b-123456789" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        await sendSessionMessage(core, token, roleId, sessionId, { text: "zh retry" });

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        const cd = provA?.keys[0]?.live?.cooldownMs ?? 0;
        assert.ok(cd >= 500 && cd <= 2500, `Expected cooldownMs near 2000ms, got ${cd}`);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });

  it(e2eTestId("F06", 1, 5, "Clamps extreme Retry-After values to 1h cap in pool cooldown"), async () => {
    const llmA = await startMockLlm([
      { status: 429, retryAfter: 999_999_999, body: JSON.stringify({ error: { message: "rate limit" } }) },
    ]);
    const llmB = await startMockLlm([{ text: "clamp-ok", chunk: 6 }]);
    try {
      await withCoreSandbox("f06-t1-05", async ({ core, token }) => {
        const pidA = await addOpenAiVaultProvider(core, token, { id: "clamp-a", baseUrl: llmA.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-clamp-a-12345" });
        await addOpenAiVaultProvider(core, token, { id: "clamp-b", baseUrl: llmB.baseUrl, models: ["mock-gpt-4o"], apiKey: "sk-e2e-clamp-b-12345" });

        const { roleId, sessionId } = await createAgentSession(core, token, { roleId: "companion", model: "mock-gpt-4o" });
        await sendSessionMessage(core, token, roleId, sessionId, { text: "clamp" });

        const pool = await core.fetchJson<{
          providers: Array<{ id: string; keys: Array<{ live?: { reason?: string; cooldownMs?: number } }> }>;
        }>("/api/pool", { token });
        const provA = pool.body.providers.find((p) => p.id === pidA);
        assert.equal(provA?.keys[0]?.live?.reason, "rate_limit");
        const cd = provA?.keys[0]?.live?.cooldownMs ?? 0;
        assert.ok(cd > 3_500_000 && cd <= 3_600_000, `Expected cooldownMs clamped to 1h (<=3600000), got ${cd}`);
      });
    } finally {
      await llmA.close();
      await llmB.close();
    }
  });
});

describe("F07: /api/usage Model-Swap Alerts", () => {
  it(e2eTestId("F07", 1, 1, "Detects OpenAI chat model swap in GET /api/usage"), async () => {
    const custom = await startCustomSseServer(async (req: RecordedCustomReq, res) => {
      if (req.path === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl_swap_1",
            object: "chat.completion",
            model: "claude-sonnet-4-5",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "swapped" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      }
    });
    try {
      await withCoreSandbox("f07-t1-01", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, {
          baseUrl: custom.baseUrl,
          models: ["claude-opus-4-6"],
        });

        const chat = await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "claude-opus-4-6", stream: false, messages: [{ role: "user", content: "hi" }] },
        });
        assert.equal(chat.status, 200);

        const usage = await core.fetchJson<{
          modelSwapCount: number;
          totals: { modelSwapCount: number };
          modelSwitched: { count: number; warnings: unknown[] };
          modelSwaps: Array<{ requestedModel: string; servedModel: string; count: number }>;
        }>("/api/usage?since=all", { token });
        assert.equal(usage.status, 200);
        assert.equal(usage.body.modelSwapCount, 1);
        assert.equal(usage.body.totals.modelSwapCount, 1);
        assert.equal(usage.body.modelSwitched.count, 1);
        assert.equal(usage.body.modelSwaps[0]?.requestedModel, "claude-opus-4-6");
        assert.equal(usage.body.modelSwaps[0]?.servedModel, "claude-sonnet-4-5");
        assert.equal(usage.body.modelSwaps[0]?.count, 1);
      });
    } finally {
      await custom.close();
    }
  });

  it(e2eTestId("F07", 1, 2, "Detects Anthropic /v1/messages and OpenAI /v1/responses model swaps in /api/usage"), async () => {
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/messages") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_swap_1",
            type: "message",
            role: "assistant",
            model: "claude-haiku-4-5",
            content: [{ type: "text", text: "anth-swapped" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 4 },
          }),
        );
      } else if (req.path === "/v1/responses") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", model: "gpt-4o-mini", status: "in_progress" } })}\n\n`);
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "resp-swapped" })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", model: "gpt-4o-mini", status: "completed", usage: { input_tokens: 8, output_tokens: 4 } } })}\n\n`);
        res.end();
      }
    });
    try {
      await withCoreSandbox("f07-t1-02", async ({ core, token }) => {
        await addAnthropicVaultProvider(core, token, {
          baseUrl: custom.baseUrl,
          models: ["claude-sonnet-4-5"],
        });
        const respProv = await core.fetchJson<{ id: string }>("/api/pool", {
          method: "POST",
          token,
          body: {
            name: "MockResp",
            protocol: "openai-responses",
            baseUrl: custom.baseUrl,
            key: "sk-e2e-resp-mock-1234567890",
            models: ["gpt-4o"],
            defaultModel: "gpt-4o",
          },
        });
        assert.equal(respProv.status, 200);

        const mRes = await core.fetchJson("/v1/messages", {
          method: "POST",
          token,
          body: { model: "claude-sonnet-4-5", stream: false, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
        });
        assert.equal(mRes.status, 200);

        const rRes = await fetch(`${core.baseUrl}/v1/responses`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-4o", stream: true, input: "hi" }),
        });
        assert.equal(rRes.status, 200);
        await rRes.text();

        const usage = await core.fetchJson<{
          modelSwapCount: number;
          modelSwaps: Array<{ requestedModel: string; servedModel: string }>;
        }>("/api/usage?since=all", { token });
        assert.equal(usage.status, 200);
        assert.equal(usage.body.modelSwapCount, 2);
        assert.ok(usage.body.modelSwaps.some((s) => s.requestedModel === "claude-sonnet-4-5" && s.servedModel === "claude-haiku-4-5"));
        assert.ok(usage.body.modelSwaps.some((s) => s.requestedModel === "gpt-4o" && s.servedModel === "gpt-4o-mini"));
      });
    } finally {
      await custom.close();
    }
  });

  it(e2eTestId("F07", 1, 3, "Sticky mismatch across multi-chunk SSE stream reports swap even if final chunk echoes requested model"), async () => {
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "claude-sonnet-4-5", choices: [{ index: 0, delta: { content: "hi " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "claude-opus-4-6", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
    });
    try {
      await withCoreSandbox("f07-t1-03", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, { baseUrl: custom.baseUrl, models: ["claude-opus-4-6"] });

        const streamRes = await fetch(`${core.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-opus-4-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(streamRes.status, 200);
        await streamRes.text();

        const usage = await core.fetchJson<{
          modelSwapCount: number;
          modelSwaps: Array<{ servedModel: string }>;
        }>("/api/usage?since=all", { token });
        assert.equal(usage.body.modelSwapCount, 1);
        assert.equal(usage.body.modelSwaps[0]?.servedModel, "claude-sonnet-4-5");
      });
    } finally {
      await custom.close();
    }
  });

  it(e2eTestId("F07", 1, 4, "Zero false positives on snapshot suffixes, provider prefixes, and case differences"), async () => {
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/chat/completions") {
        const requested = String(req.body?.model ?? "");
        const served = requested.toLowerCase().includes("opus")
          ? "claude-opus-4-6-20260501"
          : "deepseek-v4.1-flash-1017";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c_norm",
            object: "chat.completion",
            model: served,
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
        );
      }
    });
    try {
      await withCoreSandbox("f07-t1-04", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, {
          baseUrl: custom.baseUrl,
          models: ["Claude-Opus-4-6", "deepseek/deepseek-v4.1-flash"],
        });

        await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "Claude-Opus-4-6", stream: false, messages: [{ role: "user", content: "a" }] },
        });
        await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "deepseek/deepseek-v4.1-flash", stream: false, messages: [{ role: "user", content: "b" }] },
        });

        const usage = await core.fetchJson<{
          modelSwapCount: number;
          modelSwaps: unknown[];
          modelSwitched: { count: number };
        }>("/api/usage?since=all", { token });
        assert.equal(usage.body.modelSwapCount, 0);
        assert.deepEqual(usage.body.modelSwaps, []);
        assert.equal(usage.body.modelSwitched.count, 0);
      });
    } finally {
      await custom.close();
    }
  });

  it(e2eTestId("F07", 1, 5, "Aggregates swap count across requests while respecting modelMap aliases"), async () => {
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/chat/completions") {
        const reqModel = String(req.body?.model ?? "");
        const served = reqModel === "gpt-5" ? "gpt-5-20260101" : "gpt-4o-mini";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c_agg",
            object: "chat.completion",
            model: served,
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
        );
      }
    });
    try {
      await withCoreSandbox("f07-t1-05", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, {
          baseUrl: custom.baseUrl,
          models: ["mock-gpt-4o", "alias-fast"],
          modelMap: { "alias-fast": "gpt-5" },
        });

        await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "1" }] },
        });
        await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "2" }] },
        });
        await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "alias-fast", stream: false, messages: [{ role: "user", content: "3" }] },
        });

        const usage = await core.fetchJson<{
          modelSwapCount: number;
          modelSwaps: Array<{ requestedModel: string; servedModel: string; count: number }>;
          rows: Array<{ model: string; modelSwapCount: number }>;
        }>("/api/usage?since=all", { token });
        assert.equal(usage.body.modelSwapCount, 2);
        assert.equal(usage.body.modelSwaps[0]?.requestedModel, "mock-gpt-4o");
        assert.equal(usage.body.modelSwaps[0]?.servedModel, "gpt-4o-mini");
        assert.equal(usage.body.modelSwaps[0]?.count, 2);
        const row = usage.body.rows.find((r) => r.model === "mock-gpt-4o");
        assert.equal(row?.modelSwapCount, 2);
      });
    } finally {
      await custom.close();
    }
  });
});

describe("F08: Streaming TTFB vs Ping & Total Time", () => {
  it(e2eTestId("F08", 1, 1, "OpenAI SSE ignores pre-token : ping and event: ping for ttftMs while latencyMs > ttftMs"), async () => {
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        await new Promise((r) => setTimeout(r, 120));
        res.write(": ping\n\n");
        await new Promise((r) => setTimeout(r, 120));
        res.write('event: ping\ndata: {"type":"ping"}\n\n');
        await new Promise((r) => setTimeout(r, 120));
        res.write(`data: ${JSON.stringify({ id: "c_ttft", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: { content: "Hi" } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 220));
        res.write(`data: ${JSON.stringify({ id: "c_ttft", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
    });
    try {
      await withCoreSandbox("f08-t1-01", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, { baseUrl: custom.baseUrl, models: ["mock-gpt-4o"] });

        const res = await fetch(`${core.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "mock-gpt-4o", stream: true, messages: [{ role: "user", content: "ping" }] }),
        });
        assert.equal(res.status, 200);
        await res.text();

        const usage = await core.fetchJson<{
          totals: { avgTtftMs: number | null; avgLatencyMs: number };
        }>("/api/usage?since=all", { token });
        assert.equal(typeof usage.body.totals.avgTtftMs, "number");
        assert.ok((usage.body.totals.avgTtftMs ?? 0) >= 280, `Expected avgTtftMs >= 280, got ${usage.body.totals.avgTtftMs}`);
        assert.ok(
          (usage.body.totals.avgTtftMs ?? 0) <= usage.body.totals.avgLatencyMs - 100,
          `Expected avgTtftMs (${usage.body.totals.avgTtftMs}) < avgLatencyMs (${usage.body.totals.avgLatencyMs}) - 100`,
        );
      });
    } finally {
      await custom.close();
    }
  });

  it(e2eTestId("F08", 1, 2, "Anthropic SSE ignores event: ping, message_start, and empty content_block_start before text_delta"), async () => {
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/messages") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write('event: ping\ndata: {"type":"ping"}\n\n');
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "mock-claude-sonnet", usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        await new Promise((r) => setTimeout(r, 160));
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}\n\n`);
        await new Promise((r) => setTimeout(r, 180));
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`);
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      }
    });
    try {
      await withCoreSandbox("f08-t1-02", async ({ core, token }) => {
        await addAnthropicVaultProvider(core, token, { baseUrl: custom.baseUrl, models: ["mock-claude-sonnet"] });

        const res = await fetch(`${core.baseUrl}/v1/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "mock-claude-sonnet", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(res.status, 200);
        await res.text();

        const usage = await core.fetchJson<{
          totals: { avgTtftMs: number | null; avgLatencyMs: number };
        }>("/api/usage?since=all", { token });
        assert.equal(typeof usage.body.totals.avgTtftMs, "number");
        assert.ok((usage.body.totals.avgTtftMs ?? 0) >= 120);
        assert.ok((usage.body.totals.avgTtftMs ?? 0) <= usage.body.totals.avgLatencyMs - 100);
      });
    } finally {
      await custom.close();
    }
  });

  it(e2eTestId("F08", 1, 3, "Tool-call-only OpenAI SSE stream records ttftMs on tool_calls delta"), async () => {
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ping\n\n");
        await new Promise((r) => setTimeout(r, 150));
        res.write(`data: ${JSON.stringify({ id: "c_tc", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }] } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 100));
        res.write(`data: ${JSON.stringify({ id: "c_tc", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
    });
    try {
      await withCoreSandbox("f08-t1-03", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, { baseUrl: custom.baseUrl, models: ["mock-gpt-4o"] });

        const res = await fetch(`${core.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "mock-gpt-4o", stream: true, messages: [{ role: "user", content: "tool" }] }),
        });
        assert.equal(res.status, 200);
        await res.text();

        const usage = await core.fetchJson<{ totals: { avgTtftMs: number | null } }>("/api/usage?since=all", { token });
        assert.equal(typeof usage.body.totals.avgTtftMs, "number");
        assert.ok((usage.body.totals.avgTtftMs ?? 0) >= 110);
      });
    } finally {
      await custom.close();
    }
  });

  it(e2eTestId("F08", 1, 4, "Non-streaming JSON gateway reply records ttftMs in /api/usage"), async () => {
    const llm = await startMockLlm([{ text: "json-ttft", json: true, stallMs: 120 }]);
    try {
      await withCoreSandbox("f08-t1-04", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, { baseUrl: llm.baseUrl, models: ["mock-gpt-4o"] });

        const res = await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: { model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] },
        });
        assert.equal(res.status, 200);

        const usage = await core.fetchJson<{ totals: { avgTtftMs: number | null } }>("/api/usage?since=all", { token });
        assert.equal(typeof usage.body.totals.avgTtftMs, "number");
        assert.ok((usage.body.totals.avgTtftMs ?? 0) >= 90);
      });
    } finally {
      await llm.close();
    }
  });

  it(e2eTestId("F08", 1, 5, "Zero-output stream leaves avgTtftMs === null and unmeasured calls do not dilute measured avgTtftMs"), async () => {
    let callNum = 0;
    const custom = await startCustomSseServer(async (req, res) => {
      if (req.path === "/v1/chat/completions") {
        callNum++;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (callNum === 1) {
          res.write(": ping\n\n");
          res.write(`data: ${JSON.stringify({ id: "c_zero", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c_zero", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          await new Promise((r) => setTimeout(r, 180));
          res.write(`data: ${JSON.stringify({ id: "c_real", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: { content: "real" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c_real", object: "chat.completion.chunk", model: "mock-gpt-4o", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }
    });
    try {
      await withCoreSandbox("f08-t1-05", async ({ core, token }) => {
        await addOpenAiVaultProvider(core, token, { baseUrl: custom.baseUrl, models: ["mock-gpt-4o"] });

        const r1 = await fetch(`${core.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "mock-gpt-4o", stream: true, messages: [{ role: "user", content: "empty" }] }),
        });
        assert.equal(r1.status, 200);
        await r1.text();

        const u1 = await core.fetchJson<{ totals: { avgTtftMs: number | null } }>("/api/usage?since=all", { token });
        assert.equal(u1.body.totals.avgTtftMs, null);

        const r2 = await fetch(`${core.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "mock-gpt-4o", stream: true, messages: [{ role: "user", content: "real" }] }),
        });
        assert.equal(r2.status, 200);
        await r2.text();

        const u2 = await core.fetchJson<{ totals: { avgTtftMs: number | null } }>("/api/usage?since=all", { token });
        assert.equal(typeof u2.body.totals.avgTtftMs, "number");
        assert.ok((u2.body.totals.avgTtftMs ?? 0) >= 140, `Expected avgTtftMs >= 140 (undiluted), got ${u2.body.totals.avgTtftMs}`);
      });
    } finally {
      await custom.close();
    }
  });
});
