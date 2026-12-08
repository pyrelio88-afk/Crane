import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { E2E_CONFIG } from "./support/config.ts";
import { startCore, type CoreHandle, type StartCoreOptions } from "./support/core-harness.ts";
import { startMockLlm } from "./support/mock-llm.ts";
import { startMockProxy } from "./support/mock-proxy.ts";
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
    const local = await core.createLocalSession();
    token = local.token;
    return await fn({ sandbox, core, token });
  } finally {
    if (core) {
      await core.shutdown(token || undefined).catch(() => undefined);
      await core.kill().catch(() => undefined);
    }
    await sandbox.cleanup();
  }
}

function seedBotArkFixture(sandbox: Sandbox): {
  trustedDir: string;
  noteSecret: string;
} {
  const trustedDir = join(sandbox.root, "trusted-project");
  const noteSecret = "sk-ant-botark-note-secret-1234567890";
  mkdirSync(trustedDir, { recursive: true });
  mkdirSync(join(sandbox.botarkDir, "Partitions", "bothub-account-acc-hark-1"), { recursive: true });
  mkdirSync(join(sandbox.userHome, ".botark"), { recursive: true });

  writeFileSync(
    join(sandbox.botarkDir, "bothub-workspace-v1.json"),
    JSON.stringify(
      {
        state: {
          accounts: [
            {
              id: "acc-hark-1",
              platformId: "hark",
              displayName: "google-oauth2|user998877",
              handle: "hark-user@example.test",
              status: "signed-in",
            },
          ],
          groups: [{ id: "grp-1", name: "Work" }],
          bots: [
            {
              id: "ba-hark-bot",
              name: "Migrated Hark",
              platformId: "hark",
              description: "Synthetic Hark bot",
              avatarShape: "squircle",
              avatarColor: "blue",
              groupId: "grp-1",
              pinned: true,
              notes: `Remember ${noteSecret}`,
              accountIds: ["acc-hark-1"],
              activeAccountId: "acc-hark-1",
            },
          ],
          messages: {
            "ba-hark-bot": [
              { id: "m1", role: "user", text: "Hello migrated bot", createdAt: 1732000000000 },
              { id: "m2", role: "assistant", text: "Migrated reply", createdAt: 1732000001000 },
            ],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  writeFileSync(
    join(sandbox.botarkDir, "mcp-registry.json"),
    JSON.stringify(
      {
        trustedDirectories: { [trustedDir]: { realpath: trustedDir } },
        scopes: { "ba-hark-bot": { directory: trustedDir } },
      },
      null,
      2,
    ),
    "utf8",
  );

  writeFileSync(
    join(sandbox.userHome, ".botark", "dot-accounts.json"),
    JSON.stringify(
      {
        accounts: {
          "acc-dot-1": { id: "acc-dot-1", email: "dot1@example.test", name: "DotOne" },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  return { trustedDir, noteSecret };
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

async function dialHttpViaProxy(
  proxyPort: number,
  targetUrl: string,
  auth?: { user: string; secret: string },
): Promise<{ status: number; body: string }> {
  const parsed = new URL(targetUrl);
  const headers: Record<string, string> = {
    host: parsed.host,
  };
  if (auth) {
    headers["proxy-authorization"] = `Basic ${Buffer.from(`${auth.user}:${auth.secret}`, "utf8").toString("base64")}`;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: proxyPort,
        path: targetUrl,
        method: "GET",
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.setTimeout(8000, () => req.destroy(new Error("Proxy HTTP request timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function dialConnectViaProxy(
  proxyPort: number,
  targetAuthority: string,
  auth?: { user: string; secret: string },
): Promise<string> {
  const authLine = auth
    ? `Proxy-Authorization: Basic ${Buffer.from(`${auth.user}:${auth.secret}`, "utf8").toString("base64")}\r\n`
    : "";
  return new Promise((resolve, reject) => {
    const sock = netConnect(proxyPort, "127.0.0.1", () => {
      sock.write(`CONNECT ${targetAuthority} HTTP/1.1\r\nHost: ${targetAuthority}\r\n${authLine}\r\n`);
    });
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("CONNECT handshake timed out"));
    }, 8000);
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n") || buf.includes("\n")) {
        clearTimeout(timer);
        const firstLine = buf.split(/\r?\n/)[0] ?? "";
        sock.destroy();
        resolve(firstLine);
      }
    });
    sock.on("end", () => {
      clearTimeout(timer);
      resolve(buf.split(/\r?\n/)[0] ?? "");
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("F2: BotArk Import, URI import & leftovers of the removed Magpie integration", () => {
  test(testId("F2", 1, 1, "Leftover Magpie data (preset channel, x-magpie-account account, sync state, imported usage) loads without loss and is marked retired"), async () => {
    const llm = await startMockLlm([{ text: "direct-ok", json: true }], { models: ["mock-gpt-4o"] });
    try {
      const usageLine = { ts: new Date(Date.UTC(2026, 10, 16, 12)).toISOString(), role: "magpie:codex", account: "magpie:openai", provider: "openai", model: "gpt-5",
        input: 1200, output: 300, latencyMs: 420, status: "ok", cost: null, source: "magpie", sourceId: "legacy-1" };
      const syncState = JSON.stringify({ version: 1, autoSync: true, totalImported: 1 });
      await withCoreSandbox(
        "f2-t1-01",
        async ({ sandbox, core, token }) => {
          const poolRes = await core.fetchJson<{ providers: Array<{ id: string; retired?: boolean; retiredReason?: string; accounts?: unknown[] }> }>("/api/pool", { token });
          assert.equal(poolRes.status, 200);
          const legacy = poolRes.body.providers.find((p) => p.id === "legacy-magpie");
          const direct = poolRes.body.providers.find((p) => p.id === "direct-openai");
          assert.equal(legacy?.retired, true);
          assert.match(legacy?.retiredReason ?? "", /旧版网关已停用/);
          assert.equal(legacy?.accounts?.length, 2, "legacy accounts are kept for display");
          assert.ok(direct && !direct.retired);
          const usage = await core.fetchJson<{ totals: { calls: number; input: number } }>("/api/usage?since=all", { token });
          assert.equal(usage.status, 200);
          assert.equal(usage.body.totals.calls, 1);
          assert.equal(usage.body.totals.input, 1200);
          for (const [method, path] of [["GET", "/api/pool/discover-magpie"], ["POST", "/api/pool/import-magpie"], ["POST", "/api/usage/import-magpie"]] as const) {
            const res = await core.fetchJson(path, { method, token, ...(method === "POST" ? { body: {} } : {}) });
            assert.equal(res.status, 404, `${method} ${path} must be gone`);
          }
          assert.equal(existsSync(join(sandbox.craneHome, "state", "magpie-usage-sync.json")), true);
          const removed = await core.fetchJson(`/api/pool/legacy-magpie`, { method: "DELETE", token });
          assert.equal(removed.status, 200);
        },
        {
          beforeStart: (sandbox) => {
            mkdirSync(join(sandbox.craneHome, "state"), { recursive: true });
            mkdirSync(join(sandbox.craneHome, "usage"), { recursive: true });
            writeFileSync(join(sandbox.craneHome, "state", "magpie-usage-sync.json"), syncState);
            writeFileSync(join(sandbox.craneHome, "usage", "2026-11.jsonl"), JSON.stringify(usageLine) + "\n");
            writeFileSync(join(sandbox.craneHome, "providers.json"), JSON.stringify({ version: 1, providers: [
              { id: "legacy-magpie", name: "Legacy Magpie", preset: "magpie", protocol: "openai", baseUrl: "http://127.0.0.1:3425/v1",
                enabled: true, keyOptional: true, mode: "rotate", defaultModel: "gpt-5", models: ["gpt-5"], keys: [], added: 1,
                accounts: [{ id: "a1", name: "Codex", enabled: true, agent: "codex", ref: "abc" }, { id: "a2", name: "Hdr", enabled: true, header: "x-magpie-account", value: "acct" }] },
              { id: "direct-openai", name: "Direct", protocol: "openai", baseUrl: llm.baseUrl, enabled: true, keyOptional: true,
                mode: "rotate", defaultModel: "mock-gpt-4o", models: ["mock-gpt-4o"], keys: [], added: 1 },
            ] }));
          },
        },
      );
    } finally {
      await llm.close();
    }
  });

  test(testId("F2", 1, 3, "POST /api/pool/import-uri imports crane://import-provider URIs (query and data= payload)"), async () => {
    await withCoreSandbox("f2-t1-03", async ({ core, token }) => {
      const key1 = "sk-uri-payload-secret-1234567890";
      const key2 = "sk-uri-crane-secret-0987654321";

      const b64Payload = Buffer.from(
        JSON.stringify({
          name: "UriPayload",
          protocol: "openai",
          baseUrl: "https://api.example.test/v1",
          key: key1,
          models: ["gpt-4.1-mini"],
        }),
        "utf8",
      ).toString("base64url");

      const payloadRes = await core.fetchJson<{ id: string; name: string }>("/api/pool/import-uri", {
        method: "POST",
        token,
        body: { uri: `${E2E_CONFIG.legacyUriScheme}://import-provider?data=${b64Payload}` },
      });
      assert.equal(payloadRes.status, 200);
      assert.equal(payloadRes.body.name, "UriPayload");
      assertNoCredentialLeaks(payloadRes.body, [key1]);

      const craneUri = `${E2E_CONFIG.legacyUriScheme}://import-provider?name=UriCrane&protocol=openai&baseUrl=${encodeURIComponent("https://crane.example.test/v1")}&key=${encodeURIComponent(key2)}&models=gpt-4o`;
      const craneRes = await core.fetchJson<{ id: string; name: string }>("/api/pool/import-uri", {
        method: "POST",
        token,
        body: { uri: craneUri },
      });
      assert.equal(craneRes.status, 200);
      assert.equal(craneRes.body.name, "UriCrane");
      assertNoCredentialLeaks(craneRes.body, [key1, key2]);
    });
  });

  test(testId("F2", 1, 5, "GET /api/bots/discover-botark & POST /api/bots/import-botark preview & real import with isolation"), async () => {
    let fixture!: ReturnType<typeof seedBotArkFixture>;
    await withCoreSandbox(
      "f2-t1-05",
      async ({ sandbox, core, token }) => {
        const discRes = await core.fetchJson<{
          bothubDir: string | null;
          bots: unknown[];
          accounts: unknown[];
          trustedDirectories: string[];
        }>("/api/bots/discover-botark", { token });
        assert.equal(discRes.status, 200);
        assert.ok(discRes.body.bothubDir);
        assert.ok(discRes.body.bots.length >= 2);
        assert.ok(discRes.body.accounts.length >= 2);
        assertNoCredentialLeaks(discRes.body, [fixture.noteSecret]);

        const prevRes = await core.fetchJson<{
          source: string | null;
          bots: unknown[];
          accounts: number;
          directories: string[];
        }>("/api/bots/import-botark", {
          method: "POST",
          token,
          body: { preview: true },
        });
        assert.equal(prevRes.status, 200);
        assert.ok(prevRes.body.bots.length >= 2);
        assert.ok(prevRes.body.accounts >= 2);
        assert.equal(prevRes.body.directories.length, 1);

        const botsBefore = await core.fetchJson<{ bots: unknown[] }>("/api/bots", { token });
        const poolBefore = await core.fetchJson<{ providers: unknown[] }>("/api/pool", { token });
        const initialBotCount = botsBefore.body.bots.length;
        const initialPoolCount = poolBefore.body.providers.length;

        const impRes = await core.fetchJson<{
          ok: boolean;
          sourceFound: boolean;
          importedBots: Array<{ id: string; name: string; vaultMountIds?: string[] }>;
          importedMessages: number;
          importedMounts: Array<{ id: string; rootPath: string }>;
          botPoolAdded: number;
        }>("/api/bots/import-botark", {
          method: "POST",
          token,
          body: { includeDirectories: true },
        });
        assert.equal(impRes.status, 200);
        assert.equal(impRes.body.ok, true);
        assert.equal(impRes.body.sourceFound, true);
        assert.ok(impRes.body.importedBots.length >= 2);
        assert.equal(impRes.body.importedMessages, 2);
        assert.equal(impRes.body.importedMounts.length, 1);
        assert.ok(impRes.body.botPoolAdded >= 2);

        const botsAfter = await core.fetchJson<{ bots: Array<{ id: string; name: string }> }>("/api/bots", { token });
        assert.ok(botsAfter.body.bots.length >= initialBotCount + 2);
        const harkBot = botsAfter.body.bots.find((b) => b.name === "Migrated Hark");
        assert.ok(harkBot);

        const msgsRes = await core.fetchJson<{ messages: Array<{ text: string }> }>(
          `/api/bots/${encodeURIComponent(harkBot.id)}/messages`,
          { token },
        );
        assert.equal(msgsRes.status, 200);
        assert.equal(msgsRes.body.messages.length, 2);

        const accountsRes = await core.fetchJson<{
          accounts: Array<{ source: string; platformId: string; partition: string }>;
        }>("/api/bot-accounts", { token });
        assert.equal(accountsRes.status, 200);
        assert.ok(accountsRes.body.accounts.some((a) => a.source === "botark" && a.platformId === "hark"));
        for (const acc of accountsRes.body.accounts) {
          assert.ok(acc.partition.startsWith(`${E2E_CONFIG.electronPartitionPrefix}account-`));
        }

        // BotArk platform accounts MUST NOT leak into the Code pool (/api/pool)
        const poolAfter = await core.fetchJson<{ providers: unknown[] }>("/api/pool", { token });
        assert.equal(poolAfter.body.providers.length, initialPoolCount);
        assertNoCredentialLeaks(impRes.body, [fixture.noteSecret]);
        assertNoCredentialLeaks(botsAfter.body, [fixture.noteSecret]);
        assert.equal(existsSync(sandbox.botarkDir), true);
      },
      {
        beforeStart: (sandbox) => {
          fixture = seedBotArkFixture(sandbox);
        },
      },
    );
  });

  test(testId("F2", 2, 1, "POST /api/bots/import-botark returns 404 on missing or markerless empty directory"), async () => {
    await withCoreSandbox("f2-t2-01", async ({ sandbox, core, token }) => {
      assert.equal(existsSync(sandbox.botarkDir), false);

      const missingPrev = await core.fetchJson<{ source: string | null; bots: unknown[] }>("/api/bots/import-botark", {
        method: "POST",
        token,
        body: { preview: true },
      });
      assert.equal(missingPrev.status, 200);
      assert.equal(missingPrev.body.source, null);
      assert.deepEqual(missingPrev.body.bots, []);

      const missingImp = await core.fetchJson<{ error?: string }>("/api/bots/import-botark", {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(missingImp.status, 404);

      // Empty dir lacking Local Storage/leveldb, Partitions, and bothub-workspace-v1.json
      mkdirSync(sandbox.botarkDir, { recursive: true });
      const emptyImp = await core.fetchJson<{ error?: string }>("/api/bots/import-botark", {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(emptyImp.status, 404);
    });
  });

  test(testId("F2", 2, 2, "POST /api/bots/import-botark survives malformed bothub-workspace-v1.json without 500"), async () => {
    await withCoreSandbox(
      "f2-t2-02",
      async ({ core, token }) => {
        const res = await core.fetchJson<{
          ok: boolean;
          importedBots: unknown[];
          accountsFound: number;
        }>("/api/bots/import-botark", {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.deepEqual(res.body.importedBots, []);
        assert.equal(res.body.accountsFound, 0);
      },
      {
        beforeStart: (sandbox) => {
          mkdirSync(sandbox.botarkDir, { recursive: true });
          writeFileSync(join(sandbox.botarkDir, "bothub-workspace-v1.json"), "{broken-json", "utf8");
        },
      },
    );
  });

  test(testId("F2", 2, 3, "POST /api/bots and PATCH /api/bots/:id strip BotArk migration metadata & raw botApiKey"), async () => {
    await withCoreSandbox("f2-t2-03", async ({ core, token }) => {
      const botKey = "sk-proj-strippedbotkey1234567890";
      const createRes = await core.fetchJson<Record<string, unknown>>("/api/bots", {
        method: "POST",
        token,
        body: {
          name: "StrippedBot",
          transport: "native",
          botApiKey: botKey,
          migratedFrom: "botark",
          externalId: "ext-123",
          externalAccountId: "ext-acc-123",
          botArkNotes: "should-be-stripped",
        },
      });
      assert.equal(createRes.status, 201);
      assert.equal(createRes.body.hasBotApiKey, true);
      assert.equal(createRes.body.botApiKey, undefined);
      assert.equal(createRes.body.migratedFrom, undefined);
      assert.equal(createRes.body.externalId, undefined);
      assert.equal(createRes.body.externalAccountId, undefined);
      assert.equal(createRes.body.botArkNotes, undefined);

      const botId = String(createRes.body.id);
      const patchRes = await core.fetchJson<Record<string, unknown>>(`/api/bots/${encodeURIComponent(botId)}`, {
        method: "PATCH",
        token,
        body: {
          name: "StrippedBotUpdated",
          externalId: "ext-456",
          externalAccountId: "ext-acc-456",
          botArkNotes: "patched-notes",
          webPermissions: [{ origin: "https://evil.example", permission: "camera", grantedAt: 1 }],
        },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.body.name, "StrippedBotUpdated");
      assert.equal(patchRes.body.externalId, undefined);
      assert.equal(patchRes.body.externalAccountId, undefined);
      assert.equal(patchRes.body.botArkNotes, undefined);
      assert.equal(patchRes.body.webPermissions, undefined);
      assertNoCredentialLeaks(createRes.body, [botKey]);
      assertNoCredentialLeaks(patchRes.body, [botKey]);
    });
  });

  test(testId("F2", 2, 5, "POST /api/pool/import-uri rejects malformed URIs, non-crane schemes (incl. the removed magpie://), and bad base64 payloads"), async () => {
    await withCoreSandbox("f2-t2-05", async ({ core, token }) => {
      const badUris = [
        "",
        "http://api.example.test/import?key=sk-123456",
        "magpie://import?baseUrl=https://api.example.test/v1",
        "crane://unknown?baseUrl=https://api.example.test/v1",
        "crane://import-provider?data=not-valid-json-$$$",
        "crane://import-provider?name=NoBaseUrl",
      ];
      for (const uri of badUris) {
        const res = await core.fetchJson("/api/pool/import-uri", {
          method: "POST",
          token,
          body: { uri },
        });
        assert.equal(res.status, 400, `Expected 400 for URI: ${uri}`);
      }
    });
  });

});

describe("F3: OAuth/Proxy/Partition Isolation & Zero UA Spoofing", () => {
  test(testId("F3", 1, 1, "POST /api/bots rejects account-* Bot IDs with 400 to prevent partition aliasing"), async () => {
    await withCoreSandbox("f3-t1-01", async ({ core, token }) => {
      for (const badId of ["account-grok1", "ACCOUNT-upper"]) {
        const res = await core.fetchJson("/api/bots", {
          method: "POST",
          token,
          body: { id: badId, name: "AliasAttempt", transport: "webview" },
        });
        assert.equal(res.status, 400);
      }

      const okRes = await core.fetchJson<{ id: string; partition: string }>("/api/bots", {
        method: "POST",
        token,
        body: { id: "my-grok-1", name: "SafeGrok", presetId: "grok", transport: "webview" },
      });
      assert.equal(okRes.status, 201);
      assert.equal(okRes.body.partition, `${E2E_CONFIG.electronPartitionPrefix}my-grok-1`);
    });
  });

  test(testId("F3", 1, 2, "POST /api/bot-accounts/login enforces 1-account-1-IP proxy conflict (409)"), async () => {
    await withCoreSandbox("f3-t1-02", async ({ core, token }) => {
      const accARes = await core.fetchJson<{ account: { id: string; hasProxy: boolean } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok", proxyUrl: "http://user1:p1@127.0.0.1:19001" },
      });
      assert.equal(accARes.status, 201);
      assert.equal(accARes.body.account.hasProxy, true);

      const conflict1 = await core.fetchJson("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok", proxyUrl: "http://user2:p2@127.0.0.1:19001" },
      });
      assert.equal(conflict1.status, 409);

      const conflict2 = await core.fetchJson("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "muse", proxyUrl: "http://127.0.0.1:19001/" },
      });
      assert.equal(conflict2.status, 409);

      const accCRes = await core.fetchJson<{ account: { id: string; hasProxy: boolean } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok", proxyUrl: "http://user3:p3@127.0.0.1:19002" },
      });
      assert.equal(accCRes.status, 201);

      // Bound proxy always overrides networkMode in login-session
      const setModeA = await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(accARes.body.account.id)}/network`, {
        method: "PUT",
        token,
        body: { mode: "direct" },
      });
      assert.equal(setModeA.status, 200);
      const sessA = await core.fetchJson<{ network: string }>(
        `/api/bot-accounts/${encodeURIComponent(accARes.body.account.id)}/login-session`,
        { token },
      );
      assert.equal(sessA.status, 200);
      assert.equal(sessA.body.network, "proxy");

      // Unproxied account updates networkMode cleanly
      const accDRes = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok" },
      });
      assert.equal(accDRes.status, 201);
      const setModeD = await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(accDRes.body.account.id)}/network`, {
        method: "PUT",
        token,
        body: { mode: "direct" },
      });
      assert.equal(setModeD.status, 200);
      const sessD = await core.fetchJson<{ network: string }>(
        `/api/bot-accounts/${encodeURIComponent(accDRes.body.account.id)}/login-session`,
        { token },
      );
      assert.equal(sessD.status, 200);
      assert.equal(sessD.body.network, "direct");
    });
  });

  test(
    testId("F3", 1, 3, "Proxy fail-closed via POST /api/bots/:id/proxy-acquire & POST /api/bot-accounts/:id/proxy-acquire"),
    async () => {
      const llm = await startMockLlm([{ text: "via-bridge", json: true }], { models: ["mock-gpt-4o"] });
      const proxy = await startMockProxy({ auth: { username: "upuser", password: "uppass99" } });
      const closedPort = await getClosedLoopbackPort();
      try {
        await withCoreSandbox("f3-t1-03", async ({ core, token }) => {
          const botRes = await core.fetchJson<{ id: string }>("/api/bots", {
            method: "POST",
            token,
            body: {
              name: "ProxiedBot",
              presetId: "grok",
              transport: "webview",
              proxyUrl: `http://upuser:uppass99@127.0.0.1:${proxy.port}`,
            },
          });
          assert.equal(botRes.status, 201);

          const acqRes = await core.fetchJson<{
            listenPort: number;
            proxyServerUri: string;
            bridgeUser: string;
            bridgeSecret: string;
          }>(`/api/bots/${encodeURIComponent(botRes.body.id)}/proxy-acquire`, {
            method: "POST",
            token,
            body: {},
          });
          assert.equal(acqRes.status, 200);
          assert.ok(acqRes.body.listenPort > 0);
          const auth = { user: acqRes.body.bridgeUser, secret: acqRes.body.bridgeSecret };

          const httpOk = await dialHttpViaProxy(acqRes.body.listenPort, `${llm.baseUrl}/models`, auth);
          assert.equal(httpOk.status, 200);
          assert.ok(httpOk.body.includes("mock-gpt-4o"));
          assert.ok(proxy.events.some((ev) => ev.kind === "http" && ev.allowed));

          const connectOk = await dialConnectViaProxy(acqRes.body.listenPort, `127.0.0.1:${llm.port}`, auth);
          assert.ok(connectOk.includes("200"));
          assert.ok(proxy.events.some((ev) => ev.kind === "connect" && ev.allowed));

          const baselineLlmHits = llm.requests.length;

          // Upstream proxy rejects with 502 -> bridge must fail closed (502), zero direct fallback
          proxy.setFailMode("reject-502");
          const httpBlocked502 = await dialHttpViaProxy(acqRes.body.listenPort, `${llm.baseUrl}/models`, auth);
          assert.equal(httpBlocked502.status, 502);
          const connectBlocked502 = await dialConnectViaProxy(acqRes.body.listenPort, `127.0.0.1:${llm.port}`, auth);
          assert.ok(connectBlocked502.includes("502"), `Expected 502, got ${connectBlocked502}`);
          assert.equal(llm.requests.length, baselineLlmHits);

          // Upstream proxy drops connection -> bridge must fail closed (502)
          proxy.setFailMode("drop");
          const httpBlockedDrop = await dialHttpViaProxy(acqRes.body.listenPort, `${llm.baseUrl}/models`, auth);
          assert.equal(httpBlockedDrop.status, 502);
          assert.equal(llm.requests.length, baselineLlmHits);

          // Account bound to an unreachable closed port -> bridge must fail closed (502), zero direct fallback
          const deadAccRes = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
            method: "POST",
            token,
            body: { platformId: "grok", proxyUrl: `http://127.0.0.1:${closedPort}` },
          });
          assert.equal(deadAccRes.status, 201);
          const deadAcq = await core.fetchJson<{
            listenPort: number;
            bridgeUser: string;
            bridgeSecret: string;
          }>(`/api/bot-accounts/${encodeURIComponent(deadAccRes.body.account.id)}/proxy-acquire`, {
            method: "POST",
            token,
            body: {},
          });
          assert.equal(deadAcq.status, 200);
          const deadDial = await dialHttpViaProxy(deadAcq.body.listenPort, `${llm.baseUrl}/models`, {
            user: deadAcq.body.bridgeUser,
            secret: deadAcq.body.bridgeSecret,
          });
          assert.equal(deadDial.status, 502);
          assert.equal(llm.requests.length, baselineLlmHits);
        });
      } finally {
        await proxy.close();
        await llm.close();
      }
    },
  );

  test(testId("F3", 1, 4, "Bot webSession & webSessionKey partition isolation across multiple Bots & linked accounts"), async () => {
    await withCoreSandbox("f3-t1-04", async ({ core, token }) => {
      const botARes = await core.fetchJson<{ id: string; partition: string }>("/api/bots", {
        method: "POST",
        token,
        body: { id: "iso-bot-a", name: "IsoBotA", presetId: "grok", transport: "webview" },
      });
      assert.equal(botARes.status, 201);

      const botBRes = await core.fetchJson<{ id: string; partition: string }>("/api/bots", {
        method: "POST",
        token,
        body: { id: "iso-bot-b", name: "IsoBotB", presetId: "grok", transport: "webview" },
      });
      assert.equal(botBRes.status, 201);

      const sessA1 = await core.fetchJson<{ partition: string }>("/api/bots/iso-bot-a/web-session", { token });
      const sessB1 = await core.fetchJson<{ partition: string }>("/api/bots/iso-bot-b/web-session", { token });
      assert.equal(sessA1.status, 200);
      assert.equal(sessB1.status, 200);
      assert.equal(sessA1.body.partition, `${E2E_CONFIG.electronPartitionPrefix}iso-bot-a`);
      assert.equal(sessB1.body.partition, `${E2E_CONFIG.electronPartitionPrefix}iso-bot-b`);
      assert.notEqual(sessA1.body.partition, sessB1.body.partition);

      const list1 = await core.fetchJson<{ bots: Array<{ id: string; webSessionKey?: string }> }>("/api/bots", { token });
      const keyA1 = list1.body.bots.find((b) => b.id === "iso-bot-a")?.webSessionKey;
      const keyB1 = list1.body.bots.find((b) => b.id === "iso-bot-b")?.webSessionKey;
      assert.ok(keyA1 && keyB1 && keyA1 !== keyB1);

      // Link signed-in account to Bot A -> Bot A switches to account partition while Bot B stays isolated
      const loginRes = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok", botId: "iso-bot-a" },
      });
      assert.equal(loginRes.status, 201);
      const accId = loginRes.body.account.id;
      const compRes = await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(accId)}/complete`, {
        method: "POST",
        token,
        body: { displayName: "GrokAccount1" },
      });
      assert.equal(compRes.status, 200);

      const sessA2 = await core.fetchJson<{ partition: string; accountId?: string }>("/api/bots/iso-bot-a/web-session", {
        token,
      });
      const sessB2 = await core.fetchJson<{ partition: string; accountId?: string }>("/api/bots/iso-bot-b/web-session", {
        token,
      });
      assert.equal(sessA2.status, 200);
      assert.equal(sessA2.body.partition, `${E2E_CONFIG.electronPartitionPrefix}account-${accId}`);
      assert.equal(sessA2.body.accountId, accId);
      assert.equal(sessB2.status, 200);
      assert.equal(sessB2.body.partition, `${E2E_CONFIG.electronPartitionPrefix}iso-bot-b`);
      assert.equal(sessB2.body.accountId, undefined);
    });
  });

  test(testId("F3", 1, 5, "Zero UA spoofing across Vault probe, Bot native chat, and Gateway /v1/chat/completions"), async () => {
    const llm = await startMockLlm(
      [
        { text: "probe-ok", json: true },
        { text: "bot-chat-ok", json: true },
        { text: "gw-chat-ok", json: true },
      ],
      { models: ["mock-gpt-4o"] },
    );
    try {
      await withCoreSandbox("f3-t1-05", async ({ core, token }) => {
        const provRes = await core.fetchJson("/api/pool", {
          method: "POST",
          token,
          body: {
            id: "ua-prov",
            name: "UaProv",
            protocol: "openai",
            baseUrl: llm.baseUrl,
            key: "sk-proj-uaprobe1234567890abcdef",
            models: ["mock-gpt-4o"],
            defaultModel: "mock-gpt-4o",
          },
        });
        assert.equal(provRes.status, 200);

        const probeRes = await core.fetchJson<{ ok: boolean }>("/api/pool/ua-prov/test", {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(probeRes.status, 200);
        assert.equal(probeRes.body.ok, true);

        const botRes = await core.fetchJson<{ id: string }>("/api/bots", {
          method: "POST",
          token,
          body: {
            name: "UaBot",
            transport: "native",
            botApiKey: "sk-proj-uabotsecret1234567890ab",
            runtimeBinding: {
              mode: "chat",
              credentialSource: "bot-api",
              botApiProvider: "openai",
              botApiModel: "mock-gpt-4o",
              botApiBaseUrl: llm.baseUrl,
            },
          },
        });
        assert.equal(botRes.status, 201);

        const botChatRes = await fetch(`${core.baseUrl}/api/bots/${encodeURIComponent(botRes.body.id)}/chat`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: "check ua" }),
          signal: AbortSignal.timeout(15_000),
        });
        assert.equal(botChatRes.status, 200);
        const botChatText = await botChatRes.text();
        assert.ok(botChatText.includes("bot-chat-ok"));

        const gwRes = await core.fetchJson("/v1/chat/completions", {
          method: "POST",
          token,
          body: {
            model: "mock-gpt-4o",
            stream: false,
            messages: [{ role: "user", content: "check gateway ua" }],
          },
        });
        assert.equal(gwRes.status, 200);

        assert.ok(llm.requests.length >= 3);
        const browserUaRe = /mozilla\/|chrome\/|applewebkit\/|safari\/|edg\//i;
        for (const req of llm.requests) {
          const ua = Array.isArray(req.headers["user-agent"])
            ? req.headers["user-agent"].join(" ")
            : String(req.headers["user-agent"] ?? "");
          assert.equal(browserUaRe.test(ua), false, `Spoofed browser User-Agent detected: ${ua}`);
          assert.equal(req.headers["x-magpie-account"], undefined);
        }
      });
    } finally {
      await llm.close();
    }
  });

  test(testId("F3", 2, 1, "GET /api/bots/:id/web-session fails closed (409) on account-proxy origin mismatch"), async () => {
    await withCoreSandbox("f3-t2-01", async ({ core, token }) => {
      const botRes = await core.fetchJson<{ id: string }>("/api/bots", {
        method: "POST",
        token,
        body: { id: "mismatch-bot", name: "MismatchBot", presetId: "grok", transport: "webview" },
      });
      assert.equal(botRes.status, 201);

      const loginRes = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok", botId: "mismatch-bot", proxyUrl: "http://127.0.0.1:19005" },
      });
      assert.equal(loginRes.status, 201);
      await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(loginRes.body.account.id)}/complete`, {
        method: "POST",
        token,
        body: { displayName: "ProxiedGrok" },
      });

      const okSession = await core.fetchJson<{ network: string }>("/api/bots/mismatch-bot/web-session", { token });
      assert.equal(okSession.status, 200);
      assert.equal(okSession.body.network, "proxy");

      const patchRes = await core.fetchJson("/api/bots/mismatch-bot", {
        method: "PATCH",
        token,
        body: { url: "https://other-origin.example" },
      });
      assert.equal(patchRes.status, 200);

      const blockedSession = await core.fetchJson("/api/bots/mismatch-bot/web-session", { token });
      assert.equal(blockedSession.status, 409);

      const botView = await core.fetchJson<{ webNetworkMode?: string; webSessionKey?: string }>(
        "/api/bots/mismatch-bot",
        { token },
      );
      assert.equal(botView.status, 200);
      assert.equal(botView.body.webNetworkMode, "blocked");
      assert.ok(botView.body.webSessionKey?.endsWith(":blocked"));
    });
  });

  test(testId("F3", 2, 2, "proxy-acquire rejects unproxied Bot/Account (400) and bridge rejects missing Basic auth (407)"), async () => {
    const proxy = await startMockProxy();
    try {
      await withCoreSandbox("f3-t2-02", async ({ core, token }) => {
        const plainBot = await core.fetchJson<{ id: string }>("/api/bots", {
          method: "POST",
          token,
          body: { name: "NoProxyBot", presetId: "grok", transport: "webview" },
        });
        assert.equal(plainBot.status, 201);
        const botAcqFail = await core.fetchJson(`/api/bots/${encodeURIComponent(plainBot.body.id)}/proxy-acquire`, {
          method: "POST",
          token,
          body: {},
        });
        assert.equal(botAcqFail.status, 400);

        const plainAcc = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
          method: "POST",
          token,
          body: { platformId: "grok" },
        });
        assert.equal(plainAcc.status, 201);
        const accAcqFail = await core.fetchJson(
          `/api/bot-accounts/${encodeURIComponent(plainAcc.body.account.id)}/proxy-acquire`,
          { method: "POST", token, body: {} },
        );
        assert.equal(accAcqFail.status, 400);

        const pxBot = await core.fetchJson<{ id: string }>("/api/bots", {
          method: "POST",
          token,
          body: {
            name: "AuthCheckProxyBot",
            presetId: "grok",
            transport: "webview",
            proxyUrl: proxy.url,
          },
        });
        assert.equal(pxBot.status, 201);
        const acq = await core.fetchJson<{ listenPort: number }>(
          `/api/bots/${encodeURIComponent(pxBot.body.id)}/proxy-acquire`,
          { method: "POST", token, body: {} },
        );
        assert.equal(acq.status, 200);

        const noAuthRes = await dialHttpViaProxy(acq.body.listenPort, "http://127.0.0.1:80/test");
        assert.equal(noAuthRes.status, 407);
        const badAuthRes = await dialHttpViaProxy(acq.body.listenPort, "http://127.0.0.1:80/test", {
          user: "wrong",
          secret: "creds",
        });
        assert.equal(badAuthRes.status, 407);
      });
    } finally {
      await proxy.close();
    }
  });

  test(testId("F3", 2, 3, "GET /api/bots/:id/web-session rejects native Bot (404) and non-http(s)/credential URLs (400)"), async () => {
    await withCoreSandbox("f3-t2-03", async ({ core, token }) => {
      const nativeBot = await core.fetchJson<{ id: string }>("/api/bots", {
        method: "POST",
        token,
        body: { name: "NativeOnly", transport: "native" },
      });
      assert.equal(nativeBot.status, 201);
      const nativeSess = await core.fetchJson(`/api/bots/${encodeURIComponent(nativeBot.body.id)}/web-session`, {
        token,
      });
      assert.equal(nativeSess.status, 404);

      const webBot = await core.fetchJson<{ id: string }>("/api/bots", {
        method: "POST",
        token,
        body: { name: "BadUrlWebBot", presetId: "grok", transport: "webview", url: "javascript:alert(1)" },
      });
      assert.equal(webBot.status, 201);
      const jsSess = await core.fetchJson(`/api/bots/${encodeURIComponent(webBot.body.id)}/web-session`, { token });
      assert.equal(jsSess.status, 400);

      await core.fetchJson(`/api/bots/${encodeURIComponent(webBot.body.id)}`, {
        method: "PATCH",
        token,
        body: { url: "https://u:p@grok.com" },
      });
      const credSess = await core.fetchJson(`/api/bots/${encodeURIComponent(webBot.body.id)}/web-session`, { token });
      assert.equal(credSess.status, 400);
    });
  });

  test(testId("F3", 2, 4, "Core bot-accounts OAuth/login-session/paste/cancel lifecycle & redaction"), async () => {
    await withCoreSandbox("f3-t2-04", async ({ core, token }) => {
      const login1 = await core.fetchJson<{
        account: { id: string; status: string };
        loginUrl: string;
        partition: string;
      }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "antigravity-web" },
      });
      assert.equal(login1.status, 201);
      assert.equal(login1.body.account.status, "pending");
      assert.equal(login1.body.loginUrl, "https://antigravity.google.com");

      // Pending accounts are hidden from GET /api/bot-accounts
      const listPending = await core.fetchJson<{ accounts: Array<{ id: string }> }>("/api/bot-accounts", { token });
      assert.equal(listPending.status, 200);
      assert.equal(listPending.body.accounts.some((a) => a.id === login1.body.account.id), false);

      const loginSess = await core.fetchJson<{
        accountId: string;
        partition: string;
        loginUrl: string;
        platformName: string;
        network: string;
      }>(`/api/bot-accounts/${encodeURIComponent(login1.body.account.id)}/login-session`, { token });
      assert.equal(loginSess.status, 200);
      assert.equal(loginSess.body.loginUrl, "https://antigravity.google.com");
      assert.equal(loginSess.body.partition, login1.body.partition);

      const cancelPending = await core.fetchJson<{ ok: boolean }>(
        `/api/bot-accounts/${encodeURIComponent(login1.body.account.id)}/cancel`,
        { method: "POST", token, body: {} },
      );
      assert.equal(cancelPending.status, 200);
      assert.equal(cancelPending.body.ok, true);

      const afterCancel = await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(login1.body.account.id)}`, {
        token,
      });
      assert.equal(afterCancel.status, 404);

      const login2 = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "antigravity-web" },
      });
      assert.equal(login2.status, 201);
      const accId2 = login2.body.account.id;

      const badKind = await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(accId2)}/import`, {
        method: "POST",
        token,
        body: { kind: "yaml", value: "abc" },
      });
      assert.equal(badKind.status, 400);

      const badJson = await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(accId2)}/import`, {
        method: "POST",
        token,
        body: { kind: "json", value: "{bad" },
      });
      assert.equal(badJson.status, 400);

      const pastedSecret = "tok-antigravity-paste-secret-987654321";
      const okPaste = await core.fetchJson<{ status: string; hasCredential: boolean }>(
        `/api/bot-accounts/${encodeURIComponent(accId2)}/import`,
        {
          method: "POST",
          token,
          body: { kind: "token", value: pastedSecret },
        },
      );
      assert.equal(okPaste.status, 200);
      assert.equal(okPaste.body.status, "signed-in");
      assert.equal(okPaste.body.hasCredential, true);

      const cancelSignedIn = await core.fetchJson<{ ok: boolean }>(
        `/api/bot-accounts/${encodeURIComponent(accId2)}/cancel`,
        { method: "POST", token, body: {} },
      );
      assert.equal(cancelSignedIn.status, 200);
      assert.equal(cancelSignedIn.body.ok, false);

      const listAfter = await core.fetchJson("/api/bot-accounts", { token });
      assertNoCredentialLeaks(okPaste.body, [pastedSecret]);
      assertNoCredentialLeaks(listAfter.body, [pastedSecret]);
      assertNoCredentialLeaks(core.stdout(), [pastedSecret]);
      assertNoCredentialLeaks(core.stderr(), [pastedSecret]);
    });
  });

  test(testId("F3", 2, 5, "PUT /api/bot-accounts/:id/network and POST /api/bot-accounts/login input validation (400/404)"), async () => {
    await withCoreSandbox("f3-t2-05", async ({ core, token }) => {
      const badPlatform = await core.fetchJson("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "openai" },
      });
      assert.equal(badPlatform.status, 400);

      const loginRes = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok" },
      });
      assert.equal(loginRes.status, 201);

      const badMode = await core.fetchJson(
        `/api/bot-accounts/${encodeURIComponent(loginRes.body.account.id)}/network`,
        {
          method: "PUT",
          token,
          body: { mode: "tor" },
        },
      );
      assert.equal(badMode.status, 400);

      const unknownAcc = await core.fetchJson("/api/bot-accounts/bacc_nonexistent_0000/network", {
        method: "PUT",
        token,
        body: { mode: "direct" },
      });
      assert.equal(unknownAcc.status, 404);
    });
  });

  test(testId("F3", 2, 6, "Bot botApiKey and proxy credentials stay redacted across API responses and Core logs"), async () => {
    await withCoreSandbox("f3-t2-06", async ({ core, token }) => {
      const botKey = "sk-proj-isolationbotkey9988776655";
      const botProxyPass = "proxypass";
      const accSecret = "cookie-secret-session-abcdef123456";

      const botRes = await core.fetchJson<{ id: string }>("/api/bots", {
        method: "POST",
        token,
        body: {
          name: "CredRedactedBot",
          presetId: "grok",
          transport: "webview",
          botApiKey: botKey,
          proxyUrl: `http://proxyuser:${botProxyPass}@127.0.0.1:19003`,
        },
      });
      assert.equal(botRes.status, 201);

      const accRes = await core.fetchJson<{ account: { id: string } }>("/api/bot-accounts/login", {
        method: "POST",
        token,
        body: { platformId: "grok", proxyUrl: "http://accuser:accpass99@127.0.0.1:19004" },
      });
      assert.equal(accRes.status, 201);

      await core.fetchJson(`/api/bot-accounts/${encodeURIComponent(accRes.body.account.id)}/import`, {
        method: "POST",
        token,
        body: { kind: "cookie", value: accSecret },
      });

      const botsRes = await core.fetchJson("/api/bots", { token });
      const accountsRes = await core.fetchJson("/api/bot-accounts", { token });
      const forbidden = [botKey, botProxyPass, "accpass99", accSecret];

      assertNoCredentialLeaks(botsRes.body, forbidden);
      assertNoCredentialLeaks(accountsRes.body, forbidden);
      assertNoCredentialLeaks(core.stdout(), forbidden);
      assertNoCredentialLeaks(core.stderr(), forbidden);
    });
  });
});
