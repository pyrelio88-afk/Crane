import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome, fakeModel, readSSE } from "./helpers.ts";

const acct = (url: string) => [{ id: "m", provider: "openai" as const, baseUrl: url, apiKey: "k", model: "m" }];

/**
 * Seed the state an earlier Crane version left after migrating an OpenCode OAuth plugin account (the removed Magpie
 * import wrote exactly this): a package staged under <home>/plugins/imported/, an installed-plugin record with the
 * `magpie-oauth-<provider>` id, the account secret in the plugin host and a plugin account in providers.json.
 * Those users keep their accounts, so the migrated state must keep serving without the import code.
 */
function seedMigratedPluginAccount(crane: Crane, home: string, opts: {
  providerId: string; name: string; baseUrl: string; wireProtocol: "openai" | "openai-responses"; models: string[];
  credentials: Record<string, unknown>; entrySource: string;
}) {
  const pluginId = `magpie-oauth-${opts.providerId}`;
  const installDir = join(home, "plugins", "imported", `${opts.providerId}-legacy`);
  mkdirSync(installDir, { recursive: true });
  writeFileSync(join(installDir, "package.json"), JSON.stringify({ name: opts.providerId, version: "1.0.0", main: "index.mjs" }));
  writeFileSync(join(installDir, "index.mjs"), opts.entrySource);
  const now = Date.now();
  crane.plugins.recordInstall({
    id: pluginId, kind: "provider-auth", name: `${opts.name} (Crane Native OAuth)`, version: "1.0.0",
    installDir, entryPath: join(installDir, "index.mjs"), enabled: true, source: { type: "local", path: installDir },
    riskStatus: "active", egressAllow: [new URL(opts.baseUrl).host], agents: ["*"], providerId: opts.providerId,
    wireProtocol: opts.wireProtocol, baseUrl: opts.baseUrl, models: opts.models, defaultModel: opts.models[0],
    installedAt: now, updatedAt: now,
  } as any);
  const ref = crane.pluginHost.saveAccountSecret(pluginId, opts.credentials, opts.name, "fp-legacy-fixture", true);
  crane.changePool((vault) => vault.upsertPluginAccount({
    id: opts.providerId, name: opts.name, protocol: opts.wireProtocol, baseUrl: opts.baseUrl, pluginId, handle: ref.handle,
    fp: "fp-legacy-fixture", accountLabel: opts.name, models: opts.models, defaultModel: opts.models[0],
  }));
  crane.syncSchedulerTasks();
  return pluginId;
}

test("A Responses plugin account migrated by an earlier version still serves a role", async (t) => {
  const dirs = tempHome([{
    id: "coder", name: "Coder", persona: "Answer briefly", runtime: "chat",
    accounts: [{ id: "shared", use: "*" }],
  }]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => {
    await crane.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dirs.home, { recursive: true, force: true });
  });
  const headers = { authorization: `Bearer ${devices.create("migration-test").token}`, "content-type": "application/json" };
  const api = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers });
  await api("/gateway/config", { method: "PATCH", body: JSON.stringify({ enabled: false, port: 0 }) });
  const pluginId = seedMigratedPluginAccount(crane, dirs.home, {
    providerId: "migration-fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", wireProtocol: "openai-responses",
    models: ["fixture-default", "fixture-model"], credentials: { token: "fixture-token", accountId: "fixture-id" },
    entrySource: [
      "export default { async translateAndFetch(_ctx, req, creds) {",
      "  if (creds?.token !== 'fixture-token') throw new Error('unexpected credential');",
      "  return { text: 'completed with ' + req.model, toolCalls: [] };",
      "} };",
    ].join("\n"),
  });
  assert.ok(crane.plugins.getInstalled(pluginId)?.entryPath?.startsWith(join(dirs.home, "plugins", "imported")));
  assert.equal(crane.vault.get("migration-fixture")?.accounts?.length, 1);
  const poolRaw = await (await api("/pool")).text();
  assert.ok(!poolRaw.includes("fixture-token"));
  crane.reload();
  const role = await (await api("/roles/coder")).json();
  assert.ok(role.availableModels.includes("fixture-model"));
  crane.changePool((vault) => {
    const other = vault.add({ name: "Other provider", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", keyOptional: true, defaultModel: "other" });
    vault.update(other.id, { useFirst: true });
  });
  await crane.saveRole({ model: "fixture-model" }, "coder");
  assert.deepEqual(crane.agent("coder").pool.order("fixture-model").map((slot) => slot.cfg.poolProvider), ["migration-fixture"]);
  assert.equal(await crane.send("coder", "migration-test", "Complete the task."), "completed with fixture-model");
});

test("Crane's gateway calls an OpenCode OAuth plugin account migrated by an earlier version directly", async (t) => {
  const dirs = tempHome([]);
  const upstream = await fakeModel([
    { text: "NATIVE_GATEWAY_OK", json: true },
    { text: "NATIVE_GATEWAY_ALIAS_OK", json: true },
  ]);
  const providerId = "native-oauth-fixture";
  const model = "native-fixture-model";
  const fakeToken = "fake-native-migration-token";

  const crane = new Crane({ ...dirs, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false, recover: false });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await crane.close();
    await upstream.close();
    rmSync(dirs.home, { recursive: true, force: true });
  });

  const auth = { authorization: `Bearer ${devices.create("native-gateway-test").token}`, "content-type": "application/json" };
  const api = (path: string, method: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body),
  });
  seedMigratedPluginAccount(crane, dirs.home, {
    providerId, name: "Native fixture", baseUrl: upstream.url, wireProtocol: "openai", models: [model],
    credentials: { token: fakeToken, accountId: "test-account" },
    entrySource: `export default () => ({ auth: {
    provider: ${JSON.stringify(providerId)},
    async loader(getAuth, provider) { return { baseURL: provider.api, apiKey: (await getAuth()).token }; }
  } });`,
  });

  const enabled = await api("/gateway/config", "PATCH", { enabled: true, port: 0 });
  assert.equal(enabled.status, 200);
  const { baseUrl } = await enabled.json();
  const { token } = await (await api("/gateway/rotate-token", "POST")).json();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const models = await fetch(`${baseUrl}/models`, { headers });
  assert.equal(models.status, 200);
  const alias = `plugin:magpie-oauth-${providerId}/${model}`;
  const listedModels = (await models.json()).data.map((entry: { id: string }) => entry.id);
  assert.ok(listedModels.includes(model));
  assert.ok(listedModels.includes(alias));
  const complete = (requestedModel: string) => fetch(`${baseUrl}/chat/completions`, {
    method: "POST", headers, body: JSON.stringify({ model: requestedModel, messages: [{ role: "user", content: "Fixture check" }] }),
  });
  const response = await complete(model);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, "NATIVE_GATEWAY_OK");
  const aliased = await complete(alias);
  assert.equal(aliased.status, 200);
  assert.equal((await aliased.json()).choices[0].message.content, "NATIVE_GATEWAY_ALIAS_OK");
  assert.equal((await complete("auto:missing")).status, 404);
  assert.equal((await complete("group/missing")).status, 404);
  assert.deepEqual(upstream.requests.map((request) => [request.path, request.headers.authorization]), [
    ["/v1/chat/completions", `Bearer ${fakeToken}`],
    ["/v1/chat/completions", `Bearer ${fakeToken}`],
  ]);
  const malformed = await api("/gateway/config", "PATCH", { enabled: false, autoPickGroups: [{ id: "broken" }] });
  assert.equal(malformed.status, 400);
  assert.equal((await fetch(`${baseUrl}/models`, { headers })).status, 200);
});

test("Plugin live SSE streaming, account secret handles, dynamic skill mounting & scheduler registration", async (t) => {
  const dirs = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "agent", accounts: [] }]);
  const pluginSrcDir = mkdtempSync(join(tmpdir(), "crane-stream-plug-"));
  writeFileSync(
    join(pluginSrcDir, "package.json"),
    JSON.stringify({ name: "local-stream-auth", version: "1.0.0", main: "index.mjs" }),
  );
  writeFileSync(
    join(pluginSrcDir, "index.mjs"),
    `export default {
      providerId: "stream-demo",
      async startSignIn() { return { credentials: { token: "tok-auto" }, label: "Auto Account" }; },
      async probeQuota() { return { remainingRatio: 0.8 }; },
      async checkIn() { return { ok: true, credits: "+10" }; },
      async translateAndFetch(ctx, req, creds) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hello "}}]}\\n\\n'));
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Stream!"}}]}\\n\\n'));
            controller.enqueue(encoder.encode('data: [DONE]\\n\\n'));
            controller.close();
          }
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    };`,
  );

  const skillSrcDir = mkdtempSync(join(tmpdir(), "crane-skill-plug-"));
  writeFileSync(
    join(skillSrcDir, "SKILL.md"),
    "---\nname: extra-audit-skill\ndescription: Dynamically mounted skill pack from PluginRegistry.\n---\nBody here.\n",
  );

  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("plug-test");
  t.after(async () => {
    await crane.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(pluginSrcDir, { recursive: true, force: true });
    rmSync(skillSrcDir, { recursive: true, force: true });
  });

  // Register local provider-auth plugin & local skill-pack plugin
  await crane.pluginInstaller.install("local-stream-auth", {
    kind: "provider-auth",
    supportsQuotaProbe: true,
    supportsCheckIn: true,
    sourceOverride: { type: "local", path: pluginSrcDir },
  });
  await crane.pluginInstaller.install("local-skill-pack", {
    kind: "skill-pack",
    agents: ["coder"],
    sourceOverride: { type: "local", path: skillSrcDir },
  });
  crane.reload();

  // Dynamic skill-pack mounted into coder role
  assert.ok(crane.agent("coder").skillList().some((s) => s.name === "extra-audit-skill"));

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const signRes = await (
    await fetch(`http://127.0.0.1:${port}/api/plugins/local-stream-auth/signin`, {
      method: "POST",
      headers,
      body: "{}",
    })
  ).json();
  assert.equal(signRes.ok, true);
  assert.ok(signRes.account?.handle.startsWith("ph_"));

  // Scheduler tasks automatically registered for quota + checkIn
  const schedRes = await (await fetch(`http://127.0.0.1:${port}/api/scheduler/tasks`, { headers })).json();
  assert.ok(schedRes.tasks.some((tk: any) => tk.taskId === "quota:unified"));
  assert.ok(schedRes.tasks.some((tk: any) => tk.kind === "checkin" && tk.targetId.startsWith("local-stream-auth:")));

  // Verify live SSE delta streaming via PluginHost.invokeStream
  const deltas: string[] = [];
  await crane.pluginHost.invokeStream(
    "local-stream-auth",
    "translateAndFetch",
    [{ client: "crane" }, { model: "default", messages: [] }],
    {
      accountHandle: signRes.account.handle,
      onDelta: (d) => deltas.push(d.text),
    },
  );
  assert.deepEqual(deltas, ["Hello ", "Stream!"]);
});

test("Vault @file/@folder expansion, heterogeneous Bot Room [FINAL] auto-stop, non-Git snapshot fallback & PTY subscribe", async (t) => {
  const model = await fakeModel([
    { text: "[FINAL] 联合架构方案\n采用零依赖双模式架构。" },
  ]);
  const vaultRoot = mkdtempSync(join(tmpdir(), "crane-vlt-exp-"));
  writeFileSync(join(vaultRoot, "spec.md"), "SPEC_TOKEN_99");
  writeFileSync(join(vaultRoot, ".env"), "SECRET_KEY=never_expose");

  const nonGitWs = mkdtempSync(join(tmpdir(), "crane-nongit-ws-"));
  writeFileSync(join(nonGitWs, "note.txt"), "v1");

  const dirs = tempHome([
    { id: "coder", name: "码匠", persona: "p", runtime: "chat", workspace: nonGitWs, snapshots: { enabled: true }, accounts: acct(model.url) },
  ]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("room-test");
  t.after(async () => {
    await crane.close();
    await model.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    try { rmSync(vaultRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    try { rmSync(nonGitWs, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });

  const mount = crane.workspaceVault.addMount(vaultRoot, "Docs");
  const expanded = crane.workspaceVault.expandVaultMentions("请阅读 @file:spec.md 与 @file:.env", [mount.id]);
  assert.match(expanded.expandedText, /SPEC_TOKEN_99/);
  assert.doesNotMatch(expanded.expandedText, /never_expose/);

  // Heterogeneous room: Persona Bot ("coder") + standalone native Bot ("hermes-custom")
  const hermesBot = crane.bots.create({ presetId: "hermes", name: "Hermes Local", transport: "native" });
  const room = crane.rooms.create(["coder", hermesBot.id], "异构协作室");
  crane.rooms.discuss(room.id, { topic: "给出最终方案", members: ["coder", hermesBot.id], maxTurns: 4, stop: "concluded" });

  const deadline = Date.now() + 10_000;
  while (crane.rooms.isRunning(room.id) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  const updatedRoom = crane.rooms.get(room.id);
  assert.ok(updatedRoom.seal, "[FINAL] automatically sealed deliverable");
  assert.equal(updatedRoom.seal?.title, "联合架构方案");
  assert.equal(updatedRoom.discussion?.reason, "concluded", "[FINAL] stopped discussion immediately");

  // Non-Git directory checkpoint fallback via /api/worktrees/:tk/checkpoints
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const sess = crane.createSession("coder");
  const tk = encodeURIComponent(`coder/${sess.id}`);
  const cpRes = await (
    await fetch(`http://127.0.0.1:${port}/api/worktrees/${tk}/checkpoints`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Non-Git V1" }),
    })
  ).json();
  assert.ok(cpRes.checkpoint?.id.startsWith("snap:"));
  writeFileSync(join(nonGitWs, "note.txt"), "v2-modified");
  const restRes = await fetch(`http://127.0.0.1:${port}/api/worktrees/${tk}/checkpoints/restore`, {
    method: "POST",
    headers,
    body: JSON.stringify({ checkpointId: cpRes.checkpoint.id }),
  });
  assert.equal(restRes.status, 200);

  // PersistentPtyHost live subscribe callback
  const receivedLines: string[] = [];
  crane.terminals.ensure("sub-term-1", { cwd: nonGitWs });
  const unsub = crane.terminals.subscribe("sub-term-1", (ev) => receivedLines.push(ev.line.text));
  crane.terminals.write("sub-term-1", "echo PTY_STREAM_OK\n");
  const ptyDeadline = Date.now() + 10_000;
  while (!receivedLines.some((l) => l.includes("PTY_STREAM_OK")) && Date.now() < ptyDeadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  unsub();
  assert.ok(receivedLines.some((l) => l.includes("PTY_STREAM_OK")), `terminal output: ${receivedLines.join("\n")}`);
});

test("Optional Role Card Injection works in BOTH Agent Mode and Bot Mode, plus BotArk migration", async (t) => {
  const model = await fakeModel([
    { text: "PURE_AGENT_OK" },
    { text: "SWAPPED_PERSONA_AGENT_OK" },
    { text: "PURE_BOT_OK" },
    { text: "INJECTED_BOT_OK" },
  ]);

  const fakeBotHubDir = mkdtempSync(join(tmpdir(), "crane-botark-imp-"));
  writeFileSync(
    join(fakeBotHubDir, "bothub-workspace-v1.json"),
    JSON.stringify({
      accounts: [{ id: "acc-g", platformId: "grok", name: "user@x.ai", status: "online" }],
      bots: [
        {
          id: "grok-alpha",
          name: "Grok Alpha",
          platformId: "grok",
          accountId: "acc-g",
          shape: "squircle",
          color: "orange",
          messages: [{ id: "h1", role: "assistant", content: "Migrated greeting", createdAt: 1000 }],
        },
      ],
    }),
  );

  const dirs = tempHome([
    {
      id: "coder",
      name: "码匠",
      persona: "CODER_SECRET_PERSONA_MARKER",
      runtime: "chat",
      accounts: acct(model.url),
    },
    {
      id: "guard",
      name: "守卫",
      persona: "GUARD_OVERRIDE_PERSONA_MARKER",
      runtime: "chat",
      accounts: acct(model.url),
    },
  ]);

  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("persona-botark-test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  t.after(async () => {
    await crane.close();
    await model.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(fakeBotHubDir, { recursive: true, force: true });
  });

  // 2. Agent Mode Turn A: Pure mode (injectPersona: false) omits CODER_SECRET_PERSONA_MARKER
  const sess = crane.createSession("coder");
  const resPureAgent = await fetch(`http://127.0.0.1:${port}/api/roles/coder/sessions/${sess.id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Pure ping", injectPersona: false }),
  });
  assert.equal(resPureAgent.status, 200);
  await readSSE(resPureAgent);
  const sysPureAgent = String(model.requests[0].body.messages[0]?.content ?? "");
  assert.doesNotMatch(sysPureAgent, /CODER_SECRET_PERSONA_MARKER/);

  // 3. Agent Mode Turn B: Dynamic Role Card override (injectPersona: true, personaRoleId: "guard")
  const resSwapAgent = await fetch(`http://127.0.0.1:${port}/api/roles/coder/sessions/${sess.id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Guard ping", injectPersona: true, personaRoleId: "guard" }),
  });
  assert.equal(resSwapAgent.status, 200);
  await readSSE(resSwapAgent);
  const sysSwapAgent = String(model.requests[1].body.messages[0]?.content ?? "");
  assert.match(sysSwapAgent, /GUARD_OVERRIDE_PERSONA_MARKER/);

  // 4. BotArk import + Bot Mode native chat with & without Role Card injection
  const impBotRes = await (
    await fetch(`http://127.0.0.1:${port}/api/bots/import-botark`, {
      method: "POST",
      headers,
      body: JSON.stringify({ bothubDir: fakeBotHubDir }),
    })
  ).json();
  assert.equal(impBotRes.ok, true);
  assert.equal(impBotRes.importedBots.length, 1);
  const grokBot = impBotRes.importedBots[0];
  assert.equal(grokBot.avatarShape, "squircle");
  assert.equal(grokBot.avatarColor, "orange");

  // Add fake model into Code Vault: standalone Bot Mode MUST NOT fall back to Code Vault!
  crane.changePool((v) => v.add({ name: "TestPool", baseUrl: model.url, protocol: "openai", defaultModel: "m", key: "sk-test-12345678" }));

  const unconfiguredBotRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(grokBot.id)}/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Should reject Code Vault fallback", injectPersona: false }),
  });
  const unconfiguredEvents = await readSSE(unconfiguredBotRes);
  assert.ok(unconfiguredEvents.some((e) => e.type === "error" && e.deliveryStatus === "failed_not_accepted"));

  // Bind dedicated Bot-only API config in Bot Compute (isolated from Code Vault)
  const bindRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(grokBot.id)}/compute`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      transport: "native",
      runtimeBinding: {
        mode: "chat",
        credentialSource: "bot-api",
        botApiProvider: "openai",
        botApiBaseUrl: model.url,
        botApiModel: "m",
      },
      botApiKey: "sk-bot-only-12345678",
    }),
  });
  assert.equal(bindRes.status, 200);

  const botPureRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(grokBot.id)}/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Hello Bot Pure", injectPersona: false }),
  });
  assert.equal(botPureRes.status, 200);
  await readSSE(botPureRes);
  const sysPureBot = String(model.requests[2].body.messages[0]?.content ?? "");
  assert.doesNotMatch(sysPureBot, /GUARD_OVERRIDE_PERSONA_MARKER/);

  const botInjectedRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(grokBot.id)}/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Hello Bot Guard", injectPersona: true, personaRoleId: "guard" }),
  });
  assert.equal(botInjectedRes.status, 200);
  await readSSE(botInjectedRes);
  const sysInjectedBot = String(model.requests[3].body.messages[0]?.content ?? "");
  assert.match(sysInjectedBot, /GUARD_OVERRIDE_PERSONA_MARKER/);

  const historyJson = await (
    await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(grokBot.id)}/messages`, { headers })
  ).json();
  assert.equal(historyJson.messages.length, 5, "1 migrated + 2 user + 2 assistant messages persisted");
});
