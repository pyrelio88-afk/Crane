import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { E2E_CONFIG } from "./support/config.ts";
import { startCore, type CoreHandle, type StartCoreOptions } from "./support/core-harness.ts";
import { startMockLlm } from "./support/mock-llm.ts";
import { testId } from "./support/phase-gate.ts";
import { assertNoCredentialLeaks } from "./support/redaction-guard.ts";
import { createSandbox, type Sandbox } from "./support/sandbox.ts";

async function withCoreSandbox<T>(
  label: string,
  fn: (ctx: { sandbox: Sandbox; core: CoreHandle; token: string }) => Promise<T>,
  opts: {
    coreOpts?: Omit<StartCoreOptions, "sandbox">;
    beforeStart?: (sandbox: Sandbox) => void | Promise<void>;
  } = {},
): Promise<T> {
  const sandbox = createSandbox(label);
  let core: CoreHandle | undefined;
  let token = "";
  try {
    await opts.beforeStart?.(sandbox);
    core = await startCore({ sandbox, ...(opts.coreOpts ?? {}) });
    if (opts.coreOpts?.desktop) {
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

async function rawHttpRequest(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        agent: false,
        headers: opts.headers ?? {},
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
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body });
        });
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error(`Timeout on ${opts.method ?? "GET"} ${path}`)));
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function getClosedLoopbackPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== "string");
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe("F1: Delete Magpie Gateway & Sync", () => {
  test(testId("F1", 1, 1, "POST /api/pool/sync-magpie returns 404 not found"), async () => {
    await withCoreSandbox("f1-t1-01", async ({ core, token }) => {
      const res = await core.fetchJson<{ error?: string }>("/api/pool/sync-magpie", {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(res.status, 404);
      assert.equal(res.body?.error, "not found");
    });
  });

  test(testId("F1", 1, 2, "GET/POST/DELETE /api/pool/:id/subscriptions|signin|accounts return 404"), async () => {
    await withCoreSandbox("f1-t1-02", async ({ core, token }) => {
      const created = await core.fetchJson("/api/pool", {
        method: "POST",
        token,
        body: {
          id: "p1",
          name: "DirectOpenAI",
          protocol: "openai",
          baseUrl: "https://api.openai.com/v1",
          key: "sk-test-p1-secret-1234567890",
        },
      });
      assert.equal(created.status, 200);

      for (const suffix of ["subscriptions", "signin", "accounts"]) {
        for (const method of ["GET", "POST", "DELETE"]) {
          const res = await core.fetchJson<{ error?: string }>(`/api/pool/p1/${suffix}`, {
            method,
            token,
            ...(method === "POST" ? { body: {} } : {}),
          });
          assert.equal(res.status, 404, `Expected 404 for ${method} /api/pool/p1/${suffix}`);
          assert.equal(res.body?.error, "not found");
        }
      }
    });
  });

  test(testId("F1", 1, 3, "GET /api/presets and /api/pool/presets omit legacy Magpie/BotArk gateway presets"), async () => {
    await withCoreSandbox("f1-t1-03", async ({ core, token }) => {
      const presetsRes = await core.fetchJson<Array<{ id: string }>>("/api/presets", { token });
      assert.equal(presetsRes.status, 200);
      assert.ok(Array.isArray(presetsRes.body));

      const poolPresetsRes = await core.fetchJson<Array<{ id: string }>>("/api/pool/presets", { token });
      assert.equal(poolPresetsRes.status, 200);
      assert.ok(Array.isArray(poolPresetsRes.body));

      const legacyIds = ["magpie", "hark2api", "muse-local", "hark", "muse", "bothub"];
      for (const list of [presetsRes.body, poolPresetsRes.body]) {
        const ids = new Set(list.map((p) => p.id));
        for (const legacy of legacyIds) {
          assert.equal(ids.has(legacy), false, `Legacy preset ${legacy} must not be present`);
        }
        assert.equal(ids.has("openai"), true);
        assert.equal(ids.has("anthropic"), true);
        assert.equal(ids.has("deepseek"), true);
      }
    });
  });

  test(testId("F1", 1, 4, "Gateway /v1/chat/completions and /api/* ignore x-magpie-account header"), async () => {
    const llm = await startMockLlm([{ text: "crane-gateway-reply", json: true }], {
      models: ["mock-gpt-4o"],
    });
    try {
      await withCoreSandbox("f1-t1-04", async ({ core, token }) => {
        const providerKey = "sk-proj-vaultmock1234567890abcdef";
        const addRes = await core.fetchJson("/api/pool", {
          method: "POST",
          token,
          body: {
            id: "mock-openai",
            name: "MockOpenAI",
            protocol: "openai",
            baseUrl: llm.baseUrl,
            key: providerKey,
            models: ["mock-gpt-4o"],
            defaultModel: "mock-gpt-4o",
          },
        });
        assert.equal(addRes.status, 200);

        const modelsRes = await core.fetchJson<{ object: string; data: Array<{ id: string }> }>("/v1/models", {
          token,
        });
        assert.equal(modelsRes.status, 200);
        assert.ok(modelsRes.body.data.some((m) => m.id === "mock-gpt-4o"));

        const chatRes = await core.fetchJson<{
          choices: Array<{ message: { content: string } }>;
        }>("/v1/chat/completions", {
          method: "POST",
          token,
          headers: { "x-magpie-account": "acct-legacy-99" },
          body: {
            model: "mock-gpt-4o",
            stream: false,
            messages: [{ role: "user", content: "hello crane gateway" }],
          },
        });
        assert.equal(chatRes.status, 200);
        assert.equal(chatRes.body.choices[0].message.content, "crane-gateway-reply");
        assert.ok(llm.requests.length >= 1);
        assert.equal(llm.requests.at(-1)?.headers["x-magpie-account"], undefined);

        const poolRes = await core.fetchJson("/api/pool", {
          token,
          headers: { "x-magpie-account": "acct-legacy-99" },
        });
        assert.equal(poolRes.status, 200);
        assertNoCredentialLeaks(poolRes.body, [providerKey]);
      });
    } finally {
      await llm.close();
    }
  });

  test(testId("F1", 1, 5, "Built-in Gateway handles /v1/messages and /v1/responses directly via Crane"), async () => {
    const llm = await startMockLlm(
      [
        { text: "crane-anthropic-reply", json: true },
        { text: "crane-responses-reply", json: true },
      ],
      { models: ["mock-gpt-4o", "mock-claude-sonnet"] },
    );
    try {
      await withCoreSandbox("f1-t1-05", async ({ core, token }) => {
        const providerKey = "sk-ant-directgw1234567890abcdef";
        const addRes = await core.fetchJson("/api/pool", {
          method: "POST",
          token,
          body: {
            id: "mock-direct",
            name: "MockDirect",
            protocol: "openai",
            baseUrl: llm.baseUrl,
            key: providerKey,
            models: ["mock-gpt-4o", "mock-claude-sonnet"],
            defaultModel: "mock-gpt-4o",
          },
        });
        assert.equal(addRes.status, 200);

        const msgRes = await core.fetchJson<{
          type: string;
          content: Array<{ type: string; text: string }>;
        }>("/v1/messages", {
          method: "POST",
          token,
          body: {
            model: "mock-claude-sonnet",
            max_tokens: 64,
            messages: [{ role: "user", content: "say hi" }],
          },
        });
        assert.equal(msgRes.status, 200);
        assert.equal(msgRes.body.type, "message");
        assert.equal(msgRes.body.content[0]?.text, "crane-anthropic-reply");
        assertNoCredentialLeaks(msgRes.body, [providerKey]);

        const respRes = await core.fetchJson<{
          object: string;
          output_text?: string;
          output?: Array<{ content?: Array<{ text?: string }> }>;
        }>("/v1/responses", {
          method: "POST",
          token,
          body: {
            model: "mock-gpt-4o",
            input: "ping responses",
          },
        });
        assert.equal(respRes.status, 200);
        const outText = respRes.body.output_text ?? respRes.body.output?.[0]?.content?.[0]?.text ?? "";
        assert.equal(outText, "crane-responses-reply");
        assertNoCredentialLeaks(respRes.body, [providerKey]);
      });
    } finally {
      await llm.close();
    }
  });

  test(testId("F1", 2, 1, "POST /api/pool rejects legacy gateway preset names with 400"), async () => {
    await withCoreSandbox("f1-t2-01", async ({ core, token }) => {
      for (const preset of ["magpie", "hark", "bothub"]) {
        const res = await core.fetchJson<{ error?: string }>("/api/pool", {
          method: "POST",
          token,
          body: { preset, key: "sk-legacy-1234567890" },
        });
        assert.equal(res.status, 400);
        assert.match(String(res.body?.error ?? ""), /unknown preset/i);
      }
    });
  });

  test(testId("F1", 2, 2, "Legacy loopback/preset provider in providers.json is marked gatewayEligible:false and blocked from /v1/*"), async () => {
    await withCoreSandbox(
      "f1-t2-02",
      async ({ core, token }) => {
        const poolRes = await core.fetchJson<{
          providers: Array<{ id: string; gatewayEligible: boolean }>;
        }>("/api/pool", { token });
        assert.equal(poolRes.status, 200);
        const seeded = poolRes.body.providers.find((p) => p.id === "legacy-magpie");
        assert.ok(seeded, "Seeded legacy-magpie provider should appear in /api/pool");
        assert.equal(seeded.gatewayEligible, false);

        const modelsRes = await core.fetchJson<{ data: Array<{ id: string }> }>("/v1/models", { token });
        assert.equal(modelsRes.status, 200);
        assert.equal(modelsRes.body.data.some((m) => m.id === "magpie-secret-model"), false);

        const chatRes = await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: {
            model: "magpie-secret-model",
            stream: false,
            messages: [{ role: "user", content: "blocked" }],
          },
        });
        assert.equal(chatRes.status, 404);
      },
      {
        beforeStart: (sandbox) => {
          writeFileSync(
            join(sandbox.craneHome, "providers.json"),
            JSON.stringify(
              {
                version: 1,
                providers: [
                  {
                    id: "legacy-magpie",
                    name: "LegacyMagpie",
                    preset: "magpie",
                    protocol: "openai",
                    baseUrl: "http://127.0.0.1:3425/v1",
                    enabled: true,
                    mode: "rotate",
                    models: ["magpie-secret-model"],
                    keys: [],
                    keyOptional: true,
                    added: 1732000000000,
                  },
                ],
              },
              null,
              2,
            ),
            "utf8",
          );
        },
      },
    );
  });

  test(testId("F1", 2, 3, "Invalid methods & subpaths on removed Magpie routes return 401 unauthed or 404 authed"), async () => {
    await withCoreSandbox("f1-t2-03", async ({ core, token }) => {
      const unauthRes = await core.fetchJson("/api/pool/sync-magpie", {
        method: "POST",
        body: {},
      });
      assert.equal(unauthRes.status, 401);

      for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
        const res = await core.fetchJson<{ error?: string }>("/api/pool/sync-magpie", {
          method,
          token,
        });
        assert.equal(res.status, 404);
        assert.equal(res.body?.error, "not found");
      }

      for (const subpath of ["/api/pool/sync-magpie/extra", "/api/pool/p1/subscriptions/extra"]) {
        const res = await core.fetchJson<{ error?: string }>(subpath, {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(res.status, 404);
        assert.equal(res.body?.error, "not found");
      }
    });
  });

  test(testId("F1", 2, 4, "Legacy x-magpie-account VaultAccount in providers.json is ignored by /v1/chat/completions"), async () => {
    const llm = await startMockLlm([{ text: "should-not-reach", json: true }], {
      models: ["mock-gpt-4o"],
    });
    try {
      await withCoreSandbox(
        "f1-t2-04",
        async ({ core, token }) => {
          const chatRes = await core.fetchJson("/v1/chat/completions", {
            method: "POST",
            token,
            body: {
              model: "mock-gpt-4o",
              stream: false,
              messages: [{ role: "user", content: "ping" }],
            },
          });
          assert.equal(chatRes.status, 404);
          assert.equal(llm.requests.length, 0);
        },
        {
          beforeStart: (sandbox) => {
            writeFileSync(
              join(sandbox.craneHome, "providers.json"),
              JSON.stringify(
                {
                  version: 1,
                  providers: [
                    {
                      id: "legacy-acct-prov",
                      name: "LegacyAcctProv",
                      protocol: "openai",
                      baseUrl: llm.baseUrl,
                      enabled: true,
                      mode: "rotate",
                      models: ["mock-gpt-4o"],
                      defaultModel: "mock-gpt-4o",
                      keys: [],
                      keyOptional: false,
                      accounts: [
                        {
                          id: "m1",
                          name: "M1",
                          enabled: true,
                          header: "x-magpie-account",
                          value: "acct1",
                        },
                      ],
                      added: 1732000000000,
                    },
                  ],
                },
                null,
                2,
              ),
              "utf8",
            );
          },
        },
      );
    } finally {
      await llm.close();
    }
  });

  test(testId("F1", 2, 5, "Gateway /v1/* rejects missing/invalid auth with 401 and missing model with 400"), async () => {
    await withCoreSandbox("f1-t2-05", async ({ core, token }) => {
      for (const path of ["/v1/models", "/v1/chat/completions"]) {
        const noAuth = await core.fetchJson(path, {
          method: path === "/v1/models" ? "GET" : "POST",
          ...(path === "/v1/models" ? {} : { body: { model: "mock-gpt-4o", messages: [] } }),
        });
        assert.equal(noAuth.status, 401);

        const badAuth = await core.fetchJson(path, {
          method: path === "/v1/models" ? "GET" : "POST",
          token: "crd_invalid_token_000000000000",
          ...(path === "/v1/models" ? {} : { body: { model: "mock-gpt-4o", messages: [] } }),
        });
        assert.equal(badAuth.status, 401);
      }

      for (const path of ["/v1/chat/completions", "/v1/messages", "/v1/responses"]) {
        const missingModel = await core.fetchJson(path, {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(missingModel.status, 400, `Expected 400 for missing model on ${path}`);
      }
    });
  });
});

describe("F4: Security, Hygiene, Origin/Auth/Rate-Limit, 410 & Workspace Backup", () => {
  test(testId("F4", 1, 1, "GET /api/pool and GET /api/bots redact API keys, botApiKey, and proxy credentials"), async () => {
    await withCoreSandbox("f4-t1-01", async ({ core, token }) => {
      const vaultSecret = "sk-ant-api03-vaultsecret9876543210";
      const vaultProxyPass = "pxpass99secret";
      const botSecret = "sk-proj-botsecretvalue1234567890";
      const botProxyPass = "bpxpass99secret";

      const provRes = await core.fetchJson("/api/pool", {
        method: "POST",
        token,
        body: {
          id: "vault-sec",
          name: "VaultSec",
          protocol: "openai",
          baseUrl: "https://api.openai.com/v1",
          key: vaultSecret,
          proxies: [`http://pxuser:${vaultProxyPass}@127.0.0.1:8888`],
        },
      });
      assert.equal(provRes.status, 200);

      const botRes = await core.fetchJson<{ id: string; hasBotApiKey?: boolean; hasProxy?: boolean }>("/api/bots", {
        method: "POST",
        token,
        body: {
          name: "RedactedBot",
          transport: "native",
          botApiKey: botSecret,
          proxyUrl: `http://bpxu:${botProxyPass}@127.0.0.1:8889`,
        },
      });
      assert.equal(botRes.status, 201);

      const poolList = await core.fetchJson("/api/pool", { token });
      assert.equal(poolList.status, 200);
      assertNoCredentialLeaks(poolList.body, [vaultSecret, vaultProxyPass, botSecret, botProxyPass]);

      const botsList = await core.fetchJson<{
        bots: Array<{ id: string; hasBotApiKey?: boolean; hasProxy?: boolean }>;
      }>("/api/bots", { token });
      assert.equal(botsList.status, 200);
      const foundBot = botsList.body.bots.find((b) => b.id === botRes.body.id);
      assert.ok(foundBot);
      assert.equal(foundBot.hasBotApiKey, true);
      assert.equal(foundBot.hasProxy, true);
      assertNoCredentialLeaks(botsList.body, [vaultSecret, vaultProxyPass, botSecret, botProxyPass]);
    });
  });

  test(testId("F4", 1, 2, "Core stdout/stderr and audit trail redact secrets and pass GET /api/audit/verify"), async () => {
    await withCoreSandbox(
      "f4-t1-02",
      async ({ core, token }) => {
        const key1 = "sk-ant-api03-auditbatch111111111111";
        const key2 = "sk-proj-auditbatch2222222222222222";
        const provRes = await core.fetchJson("/api/pool", {
          method: "POST",
          token,
          body: {
            id: "audit-prov",
            name: "AuditProv",
            protocol: "openai",
            baseUrl: "https://api.openai.com/v1",
          },
        });
        assert.equal(provRes.status, 200);

        const batchRes = await core.fetchJson("/api/pool/audit-prov/keys/batch", {
          method: "POST",
          token,
          body: { text: `${key1}\n${key2}` },
        });
        assert.equal(batchRes.status, 200);

        const pairRes = await core.fetchJson<{ code: string }>("/api/devices/pair", {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(pairRes.status, 200);
        assert.ok(pairRes.body.code.length >= 6);

        const auditRes = await core.fetchJson<{ entries: unknown[] }>("/api/audit?limit=50", { token });
        assert.equal(auditRes.status, 200);
        assert.ok(auditRes.body.entries.length >= 1);

        const verifyRes = await core.fetchJson<{ ok: boolean; count: number; head: string }>("/api/audit/verify", {
          token,
        });
        assert.equal(verifyRes.status, 200);
        assert.equal(verifyRes.body.ok, true);
        assert.ok(verifyRes.body.count >= 1);
        assert.match(verifyRes.body.head, /^[0-9a-f]{64}$/);

        const forbidden = [key1, key2, token];
        assertNoCredentialLeaks(auditRes.body, forbidden, { source: "audit-api" });
        assertNoCredentialLeaks(core.stdout(), forbidden, { source: "core-stdout" });
        assertNoCredentialLeaks(core.stderr(), forbidden, { source: "core-stderr" });
      },
      { coreOpts: { desktop: true } },
    );
  });

  test(
    testId(
      "F4",
      1,
      3,
      "Encrypted workspace-bundle export/import round-trips at 8-char and 256-char passphrase bounds with zero secrets",
    ),
    async () => {
      const llm = await startMockLlm([{ text: "bot-backup-reply", json: true }], {
        models: ["mock-gpt-4o"],
      });
      try {
        const botSecret = "sk-proj-backupbotkey1234567890ab";
        const botProxyPass = "backupProxySecret99";
        const pass8 = "abcd1234";
        const pass256 = "p".repeat(256);

        let bundle8: Record<string, unknown> | undefined;
        let bundle256: Record<string, unknown> | undefined;

        await withCoreSandbox("f4-t1-03-export", async ({ core, token }) => {
          const created = await core.fetchJson<{ id: string }>("/api/bots", {
            method: "POST",
            token,
            body: {
              name: "BackupBot",
              transport: "native",
              botApiKey: botSecret,
              proxyUrl: `http://pxu:${botProxyPass}@127.0.0.1:18889`,
              runtimeBinding: {
                mode: "chat",
                credentialSource: "bot-api",
                botApiProvider: "openai",
                botApiModel: "mock-gpt-4o",
                botApiBaseUrl: llm.baseUrl,
              },
            },
          });
          assert.equal(created.status, 201);
          const botId = created.body.id;

          const chatRes = await fetch(`${core.baseUrl}/api/bots/${encodeURIComponent(botId)}/chat`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ text: "remember this message" }),
            signal: AbortSignal.timeout(15_000),
          });
          assert.equal(chatRes.status, 200);
          const chatSseText = await chatRes.text();
          assert.ok(chatSseText.includes("bot-backup-reply"));

          const exp8 = await core.fetchJson<Record<string, unknown>>("/api/bots/workspace-bundle/export", {
            method: "POST",
            token,
            body: { passphrase: pass8 },
          });
          assert.equal(exp8.status, 200);
          assert.equal(exp8.body.format, E2E_CONFIG.backupFormat);
          assert.equal(exp8.body.version, 1);
          assertNoCredentialLeaks(exp8.body, [botSecret, botProxyPass, pass8]);
          bundle8 = exp8.body;

          const exp256 = await core.fetchJson<Record<string, unknown>>("/api/bots/workspace-bundle/export", {
            method: "POST",
            token,
            body: { passphrase: pass256 },
          });
          assert.equal(exp256.status, 200);
          assert.equal(exp256.body.format, E2E_CONFIG.backupFormat);
          assert.equal(exp256.body.version, 1);
          assertNoCredentialLeaks(exp256.body, [botSecret, botProxyPass, pass256]);
          bundle256 = exp256.body;
        });

        await withCoreSandbox("f4-t1-03-import-8", async ({ core, token }) => {
          const imp = await core.fetchJson<{
            importedBots: unknown[];
            importedMessages: number;
          }>("/api/bots/workspace-bundle/import", {
            method: "POST",
            token,
            body: { bundle: bundle8, passphrase: pass8 },
          });
          assert.equal(imp.status, 200);
          assert.equal(imp.body.importedBots.length, 1);
          assert.ok(imp.body.importedMessages >= 2);

          const botsRes = await core.fetchJson<{
            bots: Array<{ name: string; hasBotApiKey?: boolean; hasProxy?: boolean }>;
          }>("/api/bots", { token });
          assert.equal(botsRes.status, 200);
          const restored = botsRes.body.bots.find((b) => b.name === "BackupBot");
          assert.ok(restored);
          assert.equal(Boolean(restored.hasBotApiKey), false);
          assert.equal(Boolean(restored.hasProxy), false);
        });

        await withCoreSandbox("f4-t1-03-import-256", async ({ core, token }) => {
          const imp = await core.fetchJson<{
            importedBots: unknown[];
            importedMessages: number;
          }>("/api/bots/workspace-bundle/import", {
            method: "POST",
            token,
            body: { bundle: bundle256, passphrase: pass256 },
          });
          assert.equal(imp.status, 200);
          assert.equal(imp.body.importedBots.length, 1);
          assert.ok(imp.body.importedMessages >= 2);
        });
      } finally {
        await llm.close();
      }
    },
  );

  test(testId("F4", 1, 4, "ownOrigin permits non-browser CLI and matching loopback Origin; GET /api/security reports secret store"), async () => {
    await withCoreSandbox("f4-t1-04", async ({ core, token }) => {
      const noOriginHealth = await rawHttpRequest(core.port, "/api/health", {
        headers: {
          host: `127.0.0.1:${core.port}`,
          authorization: `Bearer ${token}`,
        },
      });
      assert.equal(noOriginHealth.status, 200);
      assert.equal(noOriginHealth.body?.ok, true);

      const sameOriginHealth = await rawHttpRequest(core.port, "/api/health", {
        headers: {
          host: `127.0.0.1:${core.port}`,
          origin: core.baseUrl,
          authorization: `Bearer ${token}`,
        },
      });
      assert.equal(sameOriginHealth.status, 200);
      assert.equal(sameOriginHealth.body?.ok, true);

      const secRes = await core.fetchJson<{
        supported: boolean;
        ok: boolean;
        files: unknown[];
      }>("/api/security", { token });
      assert.equal(secRes.status, 200);
      assert.equal(typeof secRes.body.supported, "boolean");
      assert.equal(typeof secRes.body.ok, "boolean");
      assert.ok(Array.isArray(secRes.body.files));
    });
  });

  test(testId("F4", 1, 5, "Deleting a Code session removes it from GET /api/roles/:id/sessions while sibling sessions remain writable"), async () => {
    await withCoreSandbox("f4-t1-05", async ({ core, token }) => {
      const rolesRes = await core.fetchJson<Array<{ id: string }>>("/api/roles", { token });
      assert.equal(rolesRes.status, 200);
      assert.ok(rolesRes.body.length >= 1);
      const roleId = rolesRes.body[0].id;

      const s1Res = await core.fetchJson<{ id: string }>(`/api/roles/${encodeURIComponent(roleId)}/sessions`, {
        method: "POST",
        token,
        body: { greet: false },
      });
      assert.equal(s1Res.status, 200);

      const s2Res = await core.fetchJson<{ id: string }>(`/api/roles/${encodeURIComponent(roleId)}/sessions`, {
        method: "POST",
        token,
        body: { greet: false },
      });
      assert.equal(s2Res.status, 200);

      const delRes = await core.fetchJson<{ ok: boolean }>(
        `/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(s1Res.body.id)}`,
        { method: "DELETE", token },
      );
      assert.equal(delRes.status, 200);
      assert.equal(delRes.body.ok, true);

      const listRes = await core.fetchJson<Array<{ id: string }>>(
        `/api/roles/${encodeURIComponent(roleId)}/sessions`,
        { token },
      );
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.some((s) => s.id === s1Res.body.id), false);
      assert.equal(listRes.body.some((s) => s.id === s2Res.body.id), true);

      const s2Read = await core.fetchJson(
        `/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(s2Res.body.id)}`,
        { token },
      );
      assert.equal(s2Read.status, 200);
    });
  });

  test(testId("F4", 2, 1, "ownOrigin blocks cross-origin and sec-fetch-site:cross-site /api/* requests with 403 before auth"), async () => {
    await withCoreSandbox("f4-t2-01", async ({ core, token }) => {
      const badHeadersList: Array<Record<string, string>> = [
        { host: `127.0.0.1:${core.port}`, origin: "https://evil.example", authorization: `Bearer ${token}` },
        { host: `127.0.0.1:${core.port}`, origin: "http://127.0.0.1:9999", authorization: `Bearer ${token}` },
        { host: `127.0.0.1:${core.port}`, origin: `http://u:p@127.0.0.1:${core.port}`, authorization: `Bearer ${token}` },
        { host: `127.0.0.1:${core.port}`, "sec-fetch-site": "cross-site", authorization: `Bearer ${token}` },
      ];

      for (const headers of badHeadersList) {
        for (const path of ["/api/ping", "/api/health"]) {
          const res = await rawHttpRequest(core.port, path, { headers });
          assert.equal(res.status, 403, `Expected 403 on ${path} with headers ${JSON.stringify(headers)}`);
          assert.equal(res.body?.error, "cross-origin request forbidden");
        }
      }
    });
  });

  test(testId("F4", 2, 2, "Unauthenticated /api/* requests return 401 with www-authenticate and reject ?token= query"), async () => {
    await withCoreSandbox("f4-t2-02", async ({ core, token }) => {
      for (const path of ["/api/health", "/api/pool", "/api/bots", "/api/audit"]) {
        const noAuth = await core.fetchJson<{ error?: string }>(path);
        assert.equal(noAuth.status, 401);
        assert.equal(noAuth.body?.error, "bad or missing device token");
        assert.match(noAuth.headers.get("www-authenticate") ?? "", /^Bearer realm=/i);

        const badBearer = await core.fetchJson<{ error?: string }>(path, {
          token: "crd_bad_bearer_1234567890",
        });
        assert.equal(badBearer.status, 401);
        assert.equal(badBearer.body?.error, "bad or missing device token");

        const queryToken = await core.fetchJson<{ error?: string }>(`${path}?token=${encodeURIComponent(token)}`);
        assert.equal(queryToken.status, 401);
        assert.equal(queryToken.body?.error, "bad or missing device token");
      }
    });
  });

  test(testId("F4", 2, 3, "POST /api/pair enforces per-IP rate limit (5 failures -> 6th returns 429)"), async () => {
    await withCoreSandbox("f4-t2-03", async ({ core, token }) => {
      const pairCreate = await core.fetchJson<{ code: string }>("/api/devices/pair", {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(pairCreate.status, 200);
      const validCode = pairCreate.body.code;

      for (let i = 1; i <= 5; i++) {
        const failRes = await core.fetchJson<{ error?: string }>("/api/pair", {
          method: "POST",
          body: { code: "WRONG-11111", name: `bad-${i}` },
        });
        assert.equal(failRes.status, 401, `Attempt ${i} should return 401`);
      }

      const rateLimited = await core.fetchJson<{ error?: string }>("/api/pair", {
        method: "POST",
        body: { code: validCode, name: "blocked-even-valid" },
      });
      assert.equal(rateLimited.status, 429);
      assert.equal(rateLimited.body?.error, "too many pairing attempts, wait a few minutes");
    });
  });

  test(testId("F4", 2, 4, "Deleted thread resurrection guard returns 410 on POST /api/roles/:id/sessions/:sid/messages"), async () => {
    await withCoreSandbox("f4-t2-04", async ({ core, token }) => {
      const rolesRes = await core.fetchJson<Array<{ id: string }>>("/api/roles", { token });
      assert.equal(rolesRes.status, 200);
      const roleId = rolesRes.body[0].id;

      const sRes = await core.fetchJson<{ id: string }>(`/api/roles/${encodeURIComponent(roleId)}/sessions`, {
        method: "POST",
        token,
        body: { greet: false },
      });
      assert.equal(sRes.status, 200);
      const sid = sRes.body.id;

      const delRes = await core.fetchJson<{ ok: boolean }>(
        `/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sid)}`,
        { method: "DELETE", token },
      );
      assert.equal(delRes.status, 200);
      assert.equal(delRes.body.ok, true);

      const postRes = await core.fetchJson<{ error?: string }>(
        `/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sid)}/messages`,
        {
          method: "POST",
          token,
          body: { text: "resurrect" },
        },
      );
      assert.equal(postRes.status, 410);
      assert.equal(postRes.body?.error, "会话已删除");
    });
  });

  test(
    testId("F4", 2, 5, "workspace-bundle rejects out-of-bounds passphrases (7/257 chars), wrong passphrase, and corrupt/tampered bundles with 400"),
    async () => {
      await withCoreSandbox("f4-t2-05", async ({ core, token }) => {
        for (const badPass of ["1234567", "x".repeat(257)]) {
          const expBad = await core.fetchJson<{ error?: string }>("/api/bots/workspace-bundle/export", {
            method: "POST",
            token,
            body: { passphrase: badPass },
          });
          assert.equal(expBad.status, 400);
          assert.equal(expBad.body?.error, "use a passphrase of 8 to 256 characters");
        }

        const validPass = "validPassphrase88";
        const expOk = await core.fetchJson<{
          format: string;
          version: number;
          salt: string;
          iv: string;
          tag: string;
          data: string;
        }>("/api/bots/workspace-bundle/export", {
          method: "POST",
          token,
          body: { passphrase: validPass },
        });
        assert.equal(expOk.status, 200);
        const validBundle = expOk.body;

        const wrongPass = await core.fetchJson<{ error?: string }>("/api/bots/workspace-bundle/import", {
          method: "POST",
          token,
          body: { bundle: validBundle, passphrase: "wrongPassphrase99" },
        });
        assert.equal(wrongPass.status, 400);
        assert.equal(wrongPass.body?.error, "cannot open the bundle with this passphrase");

        const tamperedDataBuf = Buffer.from(validBundle.data, "base64");
        tamperedDataBuf[0] = tamperedDataBuf[0] ^ 0xff;
        const tamperedData = await core.fetchJson<{ error?: string }>("/api/bots/workspace-bundle/import", {
          method: "POST",
          token,
          body: {
            bundle: { ...validBundle, data: tamperedDataBuf.toString("base64") },
            passphrase: validPass,
          },
        });
        assert.equal(tamperedData.status, 400);
        assert.equal(tamperedData.body?.error, "cannot open the bundle with this passphrase");

        const tamperedTagBuf = Buffer.from(validBundle.tag, "base64");
        tamperedTagBuf[0] = tamperedTagBuf[0] ^ 0xff;
        const tamperedTag = await core.fetchJson<{ error?: string }>("/api/bots/workspace-bundle/import", {
          method: "POST",
          token,
          body: {
            bundle: { ...validBundle, tag: tamperedTagBuf.toString("base64") },
            passphrase: validPass,
          },
        });
        assert.equal(tamperedTag.status, 400);
        assert.equal(tamperedTag.body?.error, "cannot open the bundle with this passphrase");

        for (const badBundle of [{ ...validBundle, format: "wrong-format" }, {}]) {
          const invRes = await core.fetchJson<{ error?: string }>("/api/bots/workspace-bundle/import", {
            method: "POST",
            token,
            body: { bundle: badBundle, passphrase: validPass },
          });
          assert.equal(invRes.status, 400);
          assert.equal(invRes.body?.error, "invalid bundle");
        }
      });
    },
  );

  test(
    testId("F4", 2, 6, "Tampered audit.jsonl is detected by GET /api/audit/verify and failed upstream/probe errors sanitize URL credentials"),
    async () => {
      const closedPort = await getClosedLoopbackPort();
      await withCoreSandbox("f4-t2-06", async ({ sandbox, core, token }) => {
        const probeSecret = "passSecret99xyz";
        const keySecret = "sk-proj-probesecret1234567890ab";

        const provRes = await core.fetchJson("/api/pool", {
          method: "POST",
          token,
          body: {
            id: "probe-fail-prov",
            name: "ProbeFailProv",
            protocol: "openai",
            baseUrl: `http://u:${probeSecret}@127.0.0.1:${closedPort}/v1`,
            key: keySecret,
          },
        });
        assert.equal(provRes.status, 200);

        const testRes = await core.fetchJson("/api/pool/probe-fail-prov/test", {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(testRes.status, 200);
        assertNoCredentialLeaks(testRes.body, [probeSecret, keySecret]);

        // Generate an audit entry, then tamper the audit log on disk
        await core.fetchJson("/api/devices/pair", { method: "POST", token, body: {} });
        const auditPath = join(sandbox.craneHome, "audit.jsonl");
        assert.equal(existsSync(auditPath), true);
        const lines = readFileSync(auditPath, "utf8").split("\n").filter((l) => l.trim());
        assert.ok(lines.length >= 1);
        const firstEntry = JSON.parse(lines[0]) as Record<string, unknown>;
        firstEntry.kind = "tampered_kind";
        lines[0] = JSON.stringify(firstEntry);
        writeFileSync(auditPath, lines.join("\n") + "\n", "utf8");

        const verifyRes = await core.fetchJson<{ ok: boolean; line?: number }>("/api/audit/verify", { token });
        assert.equal(verifyRes.status, 200);
        assert.equal(verifyRes.body.ok, false);
        assert.equal(verifyRes.body.line, 1);

        assertNoCredentialLeaks(core.stdout(), [probeSecret, keySecret]);
        assertNoCredentialLeaks(core.stderr(), [probeSecret, keySecret]);
        mkdirSync(sandbox.craneHome, { recursive: true });
      });
    },
  );
});
