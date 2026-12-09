// The Magpie integration (import, discovery, usage sync, gateway detection, UI) is removed. Users who used it before still
// have its leftovers in their Crane home: a channel with preset "magpie" (plus accounts addressed by x-magpie-account or by
// agent/ref), the state/magpie-usage-sync.json file and usage lines tagged source "magpie". Loading must not crash, must not
// lose anything else, and the leftover channel is shown as retired (已停用) and can be deleted. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { RETIRED_GATEWAY_MESSAGE } from "../src/vault.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const SYNC_STATE = JSON.stringify({ version: 1, autoSync: true, lastSyncedAt: "2026-11-16T12:00:00.000Z", totalImported: 2 });
const usageLine = (i: number) => JSON.stringify({
  ts: new Date(Date.UTC(2026, 10, 16, 12, i)).toISOString(), role: "magpie:codex", account: "magpie:openai", provider: "openai",
  model: "gpt-5", input: 1000 + i, output: 100, latencyMs: 300, status: "ok", cost: null, source: "magpie", sourceId: `legacy-${i}`,
});

function seedLegacyHome(home: string, directUrl: string) {
  mkdirSync(join(home, "state"), { recursive: true });
  mkdirSync(join(home, "usage"), { recursive: true });
  writeFileSync(join(home, "state", "magpie-usage-sync.json"), SYNC_STATE);
  writeFileSync(join(home, "usage", "2026-11.jsonl"), `${usageLine(1)}\n${usageLine(2)}\n`);
  const direct = {
    id: "direct", name: "Direct", protocol: "openai", baseUrl: directUrl, enabled: true, keyOptional: true, mode: "rotate",
    defaultModel: "m", models: ["m"], keys: [], added: 1, useFirst: true, rateWindows: [{ hours: "00:00-08:00", rate: 0.5 }],
  };
  const legacy = {
    id: "legacy-magpie", name: "Legacy Magpie", preset: "magpie", protocol: "openai", baseUrl: "http://127.0.0.1:3425/v1",
    enabled: true, keyOptional: true, mode: "weight", defaultModel: "gpt-5", models: ["gpt-5"], keys: [], added: 1,
    accounts: [
      { id: "acct-agent", name: "Codex", enabled: true, agent: "codex", ref: "abc123" },
      { id: "acct-header", name: "Header", enabled: true, header: "x-magpie-account", value: "someone" },
    ],
  };
  writeFileSync(join(home, "providers.json"), JSON.stringify({ version: 1, providers: [legacy, direct] }, null, 2));
  return { direct, legacy };
}

test("leftover Magpie data loads without loss: retired channel, kept accounts, untouched sync state, usage still counted", async (t) => {
  const model = await fakeModel([{ text: "direct-ok" }]);
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "shared", use: "*" }] }]);
  const { direct } = seedLegacyHome(dirs.home, model.url);
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  t.after(async () => { await crane.close(); await model.close(); rmSync(dirs.home, { recursive: true, force: true }); });

  const listed = crane.vault.list();
  assert.deepEqual(listed.map((p) => p.id), ["legacy-magpie", "direct"]);
  const legacy = crane.vault.get("legacy-magpie")!;
  assert.deepEqual(legacy.accounts?.map((a) => a.id), ["acct-agent", "acct-header"], "legacy accounts are kept");
  assert.equal(crane.vault.get("direct")?.useFirst, true);
  assert.deepEqual(crane.vault.get("direct")?.rateWindows, direct.rateWindows);

  // Marked retired for the UI, never served.
  const view = crane.vault.view(legacy) as any;
  assert.equal(view.retired, true);
  assert.equal(view.retiredReason, RETIRED_GATEWAY_MESSAGE);
  assert.equal((crane.vault.view(crane.vault.get("direct")!) as any).retired, undefined);
  assert.deepEqual(crane.vault.expand({ id: "s", use: "legacy-magpie" }), []);
  assert.deepEqual(crane.vault.expand({ id: "s", use: "*" }).map((s: any) => s.poolProvider), ["direct"]);
  assert.equal(crane.gateway.supportsProvider(legacy), false);
  assert.throws(() => crane.vault.cliSnippet("legacy-magpie"), /旧版网关已停用/);
  await assert.rejects(crane.vault.test("legacy-magpie"), /旧版网关已停用/);

  // The role still runs on the direct channel.
  assert.equal(await crane.send("coder", "compat", "hi"), "direct-ok");
  assert.equal(model.requests.length, 1);

  // Usage imported by the old integration still counts; the sync-state file is left as it was.
  const summary = crane.ledger.summary({ since: new Date(Date.UTC(2026, 10, 1)) });
  assert.equal(summary.totals.calls >= 2, true);
  assert.equal(summary.rows.filter((r) => r.role === "magpie:codex").reduce((n, r) => n + r.calls, 0), 2);
  assert.equal(readFileSync(join(dirs.home, "state", "magpie-usage-sync.json"), "utf8"), SYNC_STATE);

  // Deleting the retired channel keeps everything else.
  assert.equal(crane.changePool((v) => v.remove("legacy-magpie")), true);
  assert.deepEqual(crane.vault.list().map((p) => p.id), ["direct"]);
  const saved = JSON.parse(readFileSync(join(dirs.home, "providers.json"), "utf8"));
  assert.equal(saved.providers[0].id, "direct");
  assert.deepEqual(saved.providers[0].rateWindows, direct.rateWindows);
});

test("HTTP: /api/pool marks the leftover channel retired; the removed Magpie routes and magpie:// links are gone", async (t) => {
  const dirs = tempHome([]);
  seedLegacyHome(dirs.home, "http://127.0.0.1:1/v1");
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false, recover: false });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await crane.close();
    rmSync(dirs.home, { recursive: true, force: true });
  });
  const headers = { authorization: `Bearer ${devices.create("compat").token}`, "content-type": "application/json" };
  const api = (path: string, method = "GET", body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  const pool = await (await api("/pool")).json();
  const legacy = pool.providers.find((p: any) => p.id === "legacy-magpie");
  assert.equal(legacy.retired, true);
  assert.equal(legacy.retiredReason, RETIRED_GATEWAY_MESSAGE);
  assert.equal(legacy.gatewayEligible, false);
  assert.equal(pool.providers.find((p: any) => p.id === "direct").retired, undefined);

  for (const [method, path] of [["GET", "/pool/discover-magpie"], ["POST", "/pool/import-magpie"], ["POST", "/usage/import-magpie"]] as const) {
    const res = await api(path, method, method === "POST" ? {} : undefined);
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  const usage = await (await api("/usage?since=all")).json();
  assert.equal(usage.magpie, undefined);
  assert.equal(usage.totals.magpieCalls, undefined);
  assert.equal(usage.totals.calls, 2);

  const magpieUri = await api("/pool/import-uri", "POST", { uri: "magpie://import?preset=ollama&name=Old", purpose: "code" });
  assert.equal(magpieUri.status, 400);
  const craneUri = await api("/pool/import-uri", "POST", { uri: "crane://import-provider?preset=ollama&name=New&defaultModel=m", purpose: "code" });
  assert.equal(craneUri.status, 200);
  assert.equal((await craneUri.json()).preset, "ollama");

  assert.equal((await api("/pool/legacy-magpie", "DELETE")).status, 200);
  const after = await (await api("/pool")).json();
  assert.ok(after.providers.some((p: any) => p.id === "direct"));
  assert.equal(after.providers.some((p: any) => p.id === "legacy-magpie"), false);
});

test("without Magpie gateway detection a user's own local endpoint is an ordinary channel; only the old presets are retired", async (t) => {
  const model = await fakeModel([{ text: "local-ok" }]);
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "shared", use: "*" }] }]);
  // A gateway.json from an old Magpie install no longer changes how Crane treats a local endpoint.
  mkdirSync(join(dirs.home, ".config", "magpie"), { recursive: true });
  writeFileSync(join(dirs.home, ".config", "magpie", "gateway.json"), JSON.stringify({ port: Number(new URL(model.url).port) }));
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  t.after(async () => { await crane.close(); await model.close(); rmSync(dirs.home, { recursive: true, force: true }); });

  const local = crane.changePool((v) => v.add({ protocol: "openai", baseUrl: model.url, keyOptional: true, defaultModel: "m" }));
  assert.equal(crane.vault.isRetiredGateway(local), false);
  assert.equal(crane.vault.expand({ id: "s", use: local.id }).length, 1);
  assert.equal(await crane.send("coder", "local", "hi"), "local-ok");
  for (const preset of ["magpie", "hark2api", "muse-local", "hark", "muse", "bothub"])
    assert.equal(crane.vault.isRetiredGateway({ preset, baseUrl: "https://example.test/v1" }), true, preset);
});
