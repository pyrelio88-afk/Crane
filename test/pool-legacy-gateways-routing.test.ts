import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountPool } from "../src/accounts.ts";
import { Crane } from "../src/engine.ts";
import { getPreset, PRESETS } from "../src/providers/presets.ts";
import {
  effectiveRateAt,
  keyAllowsModel,
  parseBatchCredentials,
  parseProviderImportUri,
  planProxyPoolAssignment,
  redactProxyUrl,
  resolveMappedModel,
  validateRateWindows,
} from "../src/routing.ts";
import { GatewayServer } from "../src/gateway/server.ts";
import { startServer } from "../src/server.ts";
import { UsageLedger } from "../src/usage.ts";
import { LEGACY_GATEWAY_PRESETS, ProviderVault } from "../src/vault.ts";
import { fakeModel, tempHome } from "./helpers.ts";

test("legacy gateway presets (magpie/hark/bothub…) and aliases are removed while new-api resolves cleanly", () => {
  assert.equal(PRESETS.magpie, undefined);
  assert.equal(PRESETS.hark2api, undefined);
  assert.equal(PRESETS["muse-local"], undefined);
  assert.equal(getPreset("magpie"), undefined);
  assert.equal(getPreset("hark2api"), undefined);
  assert.equal(getPreset("hark"), undefined);
  assert.equal(getPreset("muse-local"), undefined);
  assert.equal(getPreset("muse"), undefined);
  assert.equal(getPreset("bothub"), undefined);

  assert.equal(PRESETS["new-api"].baseUrl, "http://127.0.0.1:3000/v1");
  assert.equal(getPreset("oneapi")?.id, "new-api");
  assert.equal(getPreset("newapi")?.id, "new-api");
});

test("ProviderVault.read() tolerates non-24-hex legacy ref and ProviderVault.expand() skips all 6 legacy gateway presets", (t) => {
  const home = mkdtempSync(join(tmpdir(), "crane-legacy-vault-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const legacyPresets = ["magpie", "hark2api", "muse-local", "hark", "muse", "bothub"];
  assert.deepEqual([...LEGACY_GATEWAY_PRESETS].sort(), [...legacyPresets].sort());

  writeFileSync(join(home, "providers.json"), JSON.stringify({
    version: 1,
    providers: [
      ...legacyPresets.map((preset) => ({
        id: `legacy-${preset}`,
        name: `Legacy ${preset}`,
        preset,
        protocol: "openai",
        baseUrl: "http://127.0.0.1:3425/v1",
        enabled: true,
        keyOptional: true,
        mode: "rotate",
        defaultModel: "gpt-5",
        models: ["gpt-5"],
        keys: [],
        accounts: [
          { id: "a1", name: "Codex", enabled: true, agent: "codex", ref: "abc" },
          { id: "a2", name: "Hdr", enabled: true, header: "x-magpie-account", value: "foo" },
        ],
      })),
      {
        id: "direct-openai",
        name: "Direct OpenAI",
        preset: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        enabled: true,
        keyOptional: true,
        mode: "rotate",
        defaultModel: "gpt-5",
        models: ["gpt-5"],
        keys: [],
      },
    ],
  }, null, 2));

  const vault = new ProviderVault(home);
  const listed = vault.list();
  assert.equal(listed.length, legacyPresets.length + 1);
  assert.deepEqual(vault.expand({ id: "s", use: "*" }).map((slot) => slot.poolProvider), ["direct-openai"]);
  for (const preset of legacyPresets) {
    assert.deepEqual(vault.expand({ id: "s", use: `legacy-${preset}` }), [], `preset ${preset} must not expand`);
  }

  const gw = new GatewayServer(home, { vault });
  for (const p of listed) {
    assert.equal(gw.supportsProvider(p), p.id === "direct-openai", `supportsProvider(${p.id})`);
  }

  // Non-string legacy ref must still be rejected.
  writeFileSync(join(home, "providers.json"), JSON.stringify({
    version: 1,
    providers: [{
      id: "bad-ref",
      name: "BadRef",
      preset: "magpie",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:3425/v1",
      enabled: true,
      mode: "rotate",
      models: [],
      keys: [],
      accounts: [{ id: "a1", name: "Codex", enabled: true, ref: 123 }],
    }],
  }));
  assert.throws(() => new ProviderVault(home).list(), /Invalid provider metadata/);
});

test("rateWindows support cross-midnight schedules, day filters, and UsageLedger discount cost", () => {
  assert.deepEqual(validateRateWindows([{ hours: "00:30-08:30", rate: 0.5, label: "off-peak" }]), []);
  assert.ok(validateRateWindows([{ hours: "bad", rate: 0.5 }]).length > 0);
  assert.ok(validateRateWindows([{ hours: "00:00-08:00", rate: -1 }]).length > 0);

  const windows = [{ hours: "23:00-07:00", days: ["mon", "tue"], rate: 0.5, label: "night" }];
  // Monday 23:30 local -> matches
  const monNight = new Date(2026, 10, 16, 23, 30, 0); // 2026-11-16 is Monday
  assert.deepEqual(effectiveRateAt(windows, monNight), { rate: 0.5, label: "night" });
  // Monday 12:00 local -> misses -> 1.0
  assert.deepEqual(effectiveRateAt(windows, new Date(2026, 10, 16, 12, 0, 0)), { rate: 1 });
  // Wednesday 23:30 local -> misses day filter -> 1.0
  assert.deepEqual(effectiveRateAt(windows, new Date(2026, 10, 18, 23, 30, 0)), { rate: 1 });

  const { home } = tempHome([]);
  writeFileSync(join(home, "prices.json"), JSON.stringify({ currency: "USD", models: { "deepseek-chat": { input: 2, output: 4 } } }));
  const ledger = new UsageLedger(home);
  const full = ledger.record("r1", {
    accountId: "a", provider: "openai", model: "deepseek-chat", latencyMs: 10, status: "ok",
    usage: { input: 500_000, output: 250_000 },
  });
  const half = ledger.record("r1", {
    accountId: "a", provider: "openai", model: "deepseek-chat", latencyMs: 10, status: "ok",
    rateMultiplier: 0.5, usage: { input: 500_000, output: 250_000 },
  });
  assert.equal(full.cost, 2);
  assert.equal(half.cost, 1);
});

test("parseBatchCredentials + ProviderVault.addKeysBatch deduplicates and preserves weights", () => {
  const raw = [
    "# BotHub / New API batch key export",
    "// ignored comment",
    "Primary | sk-alpha-1111111111 | weight=3 | expires=2099-12-31T00:00:00Z | note=tier1",
    "Backup----sk-bravo-2222222222",
    "CSVName,sk-charlie-3333333333",
    "sk-delta-4444444444",
    "PrimaryDup | sk-alpha-1111111111", // duplicate inside batch
    "short",
  ].join("\n");
  const parsed = parseBatchCredentials(raw);
  assert.equal(parsed.items.length, 5);
  assert.equal(parsed.invalidLines, 1);
  assert.equal(parsed.items[0].name, "Primary");
  assert.equal(parsed.items[0].weight, 3);
  assert.equal(parsed.items[0].note, "tier1");
  assert.equal(parsed.items[1].key, "sk-bravo-2222222222");

  const { home } = tempHome([]);
  const vault = new ProviderVault(home);
  const p = vault.add({ preset: "deepseek", defaultModel: "deepseek-chat" });
  const r1 = vault.addKeysBatch(p.id, raw);
  assert.equal(r1.added.length, 4);
  assert.equal(r1.skippedDuplicates, 1);
  assert.equal(r1.invalidLines, 1);
  const r2 = vault.addKeysBatch(p.id, "Again | sk-bravo-2222222222");
  assert.equal(r2.added.length, 0);
  assert.equal(r2.skippedDuplicates, 1);
});

test("BotHub 1-to-1 proxy pool isolates slots, releases on delete, and redacts credentials", () => {
  const p1 = "http://user1:secretpass@127.0.0.1:8001";
  const p2 = "http://user2:otherpass@127.0.0.1:8002";
  assert.equal(redactProxyUrl(p1), "http://***@127.0.0.1:8001");

  const plan1 = planProxyPoolAssignment([p1, p2], ["k1", "k2", "k3"]);
  assert.deepEqual(plan1.assigned, { k1: p1, k2: p2 });
  assert.deepEqual(plan1.unassigned, ["k3"], "must never share 1 proxy across 2 slots");

  const plan2 = planProxyPoolAssignment([p1, p2], ["k2", "k3"], plan1.assigned);
  assert.equal(plan2.assigned.k2, p2, "k2 keeps its sticky proxy slot");
  assert.equal(plan2.assigned.k3, p1, "released slot p1 moves 1-to-1 to k3");

  const { home } = tempHome([]);
  const vault = new ProviderVault(home);
  const prov = vault.add({ name: "Proxied", baseUrl: "https://api.example.com/v1", defaultModel: "m", proxies: [p1, p2] });
  const k1 = vault.addKey(prov.id, "sk-slot-key-111111", "Slot1");
  const k2 = vault.addKey(prov.id, "sk-slot-key-222222", "Slot2");
  const view = vault.view(vault.get(prov.id)!);
  assert.deepEqual(view.proxiesRedacted, ["http://***@127.0.0.1:8001", "http://***@127.0.0.1:8002"]);
  assert.equal(view.keys[0].assignedProxy, "http://***@127.0.0.1:8001");
  assert.equal(view.keys[1].assignedProxy, "http://***@127.0.0.1:8002");

  const metaDisk = readFileSync(vault.file, "utf8");
  assert.ok(!metaDisk.includes("secretpass"), "proxy password must never be written to providers.json");
  assert.ok(!metaDisk.includes("otherpass"));

  const expanded = vault.expand({ id: "ex", use: prov.id }, "coder");
  assert.equal(expanded.length, 2);
  assert.equal(expanded[0].proxyUrl, p1);
  assert.equal(expanded[1].proxyUrl, p2);

  vault.removeKey(prov.id, k1.id);
  const afterRemove = vault.get(prov.id)!;
  assert.ok(afterRemove.proxyBindings?.[k2.id], "remaining key keeps its sticky binding");
  assert.equal(afterRemove.proxyBindings?.[k1.id], undefined, "deleted key releases its proxy slot");
});

test("modelMap exact & wildcard mapping translates upstream model while useFirst/noStandIn govern wildcard expansion", async (t) => {
  const upstream = await fakeModel([{ text: "mapped ok" }]);
  t.after(() => upstream.close());

  assert.equal(resolveMappedModel("claude-sonnet-4-5", { "claude-sonnet-4-5": "anthropic/claude-3.5-sonnet" }), "anthropic/claude-3.5-sonnet");
  assert.equal(resolveMappedModel("gpt-5-mini", { "gpt-*": "azure/*" }), "azure/5-mini");
  assert.equal(keyAllowsModel("gpt-5", ["gpt-*", "!gpt-5-realtime"]), true);
  assert.equal(keyAllowsModel("gpt-5-realtime", ["gpt-*", "!gpt-5-realtime"]), false);

  const { home } = tempHome([]);
  const vault = new ProviderVault(home);
  const standInDisabled = vault.add({
    name: "PrivateGateway", baseUrl: "http://127.0.0.1:19999/v1", keyOptional: true, defaultModel: "claude-sonnet-4-5", noStandIn: true,
  });
  const backup = vault.add({
    name: "Backup", baseUrl: "http://127.0.0.1:19998/v1", defaultModel: "claude-sonnet-4-5", key: "sk-backup-12345678",
  });
  const preferred = vault.add({
    name: "Preferred", baseUrl: upstream.url, defaultModel: "claude-sonnet-4-5",
    key: "sk-pref-12345678", useFirst: true,
    modelMap: { "claude-sonnet-4-5": "upstream/sonnet-45" },
  });

  const wildcardSlots = vault.expand({ id: "w", use: "*" }, "coder");
  assert.ok(!wildcardSlots.some((s) => s.poolProvider === standInDisabled.id), "noStandIn must be excluded from use:*");
  assert.equal(wildcardSlots[0].poolProvider, preferred.id, "useFirst must rank before earlier non-useFirst providers");
  assert.ok(wildcardSlots[1].poolProvider === backup.id);

  // Explicit binding by id STILL accesses a noStandIn provider!
  assert.equal(vault.expand({ id: "ex", use: standInDisabled.id }, "coder").length, 1);

  const attempts: any[] = [];
  const pool = new AccountPool(wildcardSlots, { onAttempt: (r) => attempts.push(r) });
  const reply = await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] }, { model: "claude-sonnet-4-5" });
  assert.equal(reply.text, "mapped ok");
  assert.equal(upstream.requests[0].body.model, "upstream/sonnet-45");
  assert.equal(attempts[0].model, "claude-sonnet-4-5");
  assert.equal(attempts[0].mappedModel, "upstream/sonnet-45");
});

test("PickModes weight, cheap, expiring plus maxImages & autoDisableAfter work as expected", async (t) => {
  const srvA = await fakeModel([{ text: "from-a" }]);
  const srvB = await fakeModel([{ status: 503 }, { status: 503 }, { text: "from-b" }]);
  t.after(async () => { await srvA.close(); await srvB.close(); });

  // 1. weight: deterministic smooth weighted round-robin
  const wPool = new AccountPool([
    { id: "w1", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-1", weight: 1, poolMode: "weight" },
    { id: "w2", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-2", weight: 3, poolMode: "weight" },
  ]);
  // okCount both 0 -> tie-breaker puts heavier weight first
  assert.deepEqual(wPool.order().map((s) => s.cfg.id), ["w2", "w1"]);
  wPool.slots[1].st.okCount = 3; // 3/3 = 1
  wPool.slots[0].st.okCount = 0; // 0/1 = 0
  assert.deepEqual(wPool.order().map((s) => s.cfg.id), ["w1", "w2"]);

  // 2. cheap: lower effective price (or lower rateWindow) comes first
  const cheapPool = new AccountPool([
    { id: "std", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-std", poolMode: "cheap" },
    { id: "offpeak", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-off", poolMode: "cheap", rateWindows: [{ hours: "00:00-23:59", rate: 0.5 }] },
  ], {
    price: (cfg) => cfg.id === "std" ? 2 : 2,
  });
  assert.deepEqual(cheapPool.order().map((s) => s.cfg.id), ["offpeak", "std"]);

  // 3. expiring: soonest future expiration first; already expired is skipped
  const soon = new Date(Date.now() + 3600_000).toISOString();
  const later = new Date(Date.now() + 7200_000).toISOString();
  const past = new Date(Date.now() - 10_000).toISOString();
  const expPool = new AccountPool([
    { id: "never", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-n", poolMode: "expiring" },
    { id: "expired", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-x", expiresAt: past, poolMode: "expiring" },
    { id: "later", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-l", expiresAt: later, poolMode: "expiring" },
    { id: "soon", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-s", expiresAt: soon, poolMode: "expiring" },
  ]);
  assert.deepEqual(expPool.order().map((s) => s.cfg.id), ["soon", "later", "never"]);

  // 4. maxImages skips slot and fails over + records trace
  const traces: any[] = [];
  const imgPool = new AccountPool([
    { id: "no-vision", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-1", maxImages: 0, priority: 0 },
    { id: "vision", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-2", maxImages: 4, priority: 1 },
  ]);
  const r = await imgPool.complete({ system: "s", messages: [{ role: "user", content: "see img" }], tools: [] }, {
    context: { images: true, imageCount: 2 },
    onTrace: (tr) => traces.push(tr),
  });
  assert.equal(r.text, "from-a");
  assert.equal(traces[0].candidates[0].code, "too_many_images");

  // 5. autoDisableAfter consecutive failures (New API pattern)
  const failPool = new AccountPool([
    { id: "flaky", provider: "openai", baseUrl: srvB.url, model: "m", apiKey: "sk-f", autoDisableAfter: 2, priority: 0 },
    { id: "ok", provider: "openai", baseUrl: srvA.url, model: "m", apiKey: "sk-ok", priority: 1 },
  ]);
  await failPool.complete({ system: "s", messages: [{ role: "user", content: "1" }], tools: [] });
  assert.equal(failPool.slots[0].st.disabled, undefined);
  failPool.slots[0].st.cooldownUntil = 0;
  await failPool.complete({ system: "s", messages: [{ role: "user", content: "2" }], tools: [] });
  assert.match((failPool.slots[0].st.disabled as any)?.reason || "", /auto_disabled after 2 consecutive server failures/);
});

test("Server HTTP endpoints: import-uri, keys/batch, found-groups, cli-snippet without leaking secrets", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "crane-pool-srv-"));
  const rolesDir = join(home, "roles.d");
  writeFileSync(join(home, ".initialized"), "1\n");
  const crane = new Crane({ home, rolesDir });
  const srv = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false });
  t.after(() => new Promise<void>((r) => srv.server.close(() => r())));

  const pairRes = await fetch(`http://127.0.0.1:${srv.port}/api/pair`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: srv.devices.createPairing().code }),
  });
  const { token } = await pairRes.json() as any;
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  // 1. Import via crane://import-provider URI (direct provider preset, never gateway)
  const uri = "crane://import-provider?preset=ollama&name=MyOllama&defaultModel=gpt-5&models=gpt-5,claude-sonnet-4-5&useFirst=true&rateWindows="
    + encodeURIComponent(JSON.stringify([{ hours: "00:00-23:59", rate: 0.5, label: "half" }]));
  const impRes = await fetch(`http://127.0.0.1:${srv.port}/api/pool/import-uri`, {
    method: "POST", headers: auth, body: JSON.stringify({ uri, purpose: "code" }),
  });
  assert.equal(impRes.status, 200);
  const imported = await impRes.json() as any;
  assert.equal(imported.preset, "ollama");
  assert.equal(imported.useFirst, true);
  assert.equal(imported.rateNow.rate, 0.5);

  // Add second provider sharing gpt-5 to trigger found-groups
  const add2 = await fetch(`http://127.0.0.1:${srv.port}/api/pool`, {
    method: "POST", headers: auth, body: JSON.stringify({ preset: "new-api", purpose: "code", name: "Relay", key: "sk-relay-secret-99999999", defaultModel: "gpt-5" }),
  });
  assert.equal(add2.status, 200);
  const relay = await add2.json() as any;

  // 2. Batch keys endpoint
  const batchRes = await fetch(`http://127.0.0.1:${srv.port}/api/pool/${relay.id}/keys/batch`, {
    method: "POST", headers: auth, body: JSON.stringify({ text: "K2 | sk-batch-secret-88888888 | weight=4\nDup | sk-relay-secret-99999999" }),
  });
  assert.equal(batchRes.status, 200);
  const batch = await batchRes.json() as any;
  assert.equal(batch.added.length, 1);
  assert.equal(batch.skippedDuplicates, 1);
  assert.ok(!JSON.stringify(batch).includes("sk-batch-secret"), "batch response must never echo raw secrets");

  // 3. found-groups discovery
  const grpRes = await fetch(`http://127.0.0.1:${srv.port}/api/pool/found-groups`, { headers: auth });
  assert.equal(grpRes.status, 200);
  const { groups } = await grpRes.json() as any;
  assert.ok(groups["auto-gpt-5"]);
  assert.equal(groups["auto-gpt-5"].members.length, 2);

  // 4. CC-Switch non-destructive CLI snippet (no secret leaked, uses isolated ~/.crane/profiles)
  const cliRes = await fetch(`http://127.0.0.1:${srv.port}/api/pool/${relay.id}/cli-snippet?agent=claude`, { headers: auth });
  assert.equal(cliRes.status, 200);
  const snippet = await cliRes.json() as any;
  assert.match(snippet.bash, /CLAUDE_CONFIG_DIR="\$HOME\/\.crane\/profiles\//);
  assert.ok(!snippet.bash.includes("sk-relay-secret"));
  assert.ok(!snippet.powershell.includes("sk-relay-secret"));
});
