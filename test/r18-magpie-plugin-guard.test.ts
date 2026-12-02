import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverMagpiePluginAccounts, discoverMagpieProviders, readMagpieGatewayPort } from "../src/profiles.ts";
import { Crane } from "../src/engine.ts";
import { probeComputeHost } from "../src/bot-compute.ts";
import { fakeModel, tempHome } from "./helpers.ts";

// R18-F1b · plugin import must never pick up Magpie's own loopback gateway, on 3425 or on the port in gateway.json.
function fixture(addr: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "crane-magpie-guard-"));
  if (addr !== null) writeFileSync(join(dir, "gateway.json"), JSON.stringify({ addr }));
  const plugins = [
    ["gw-custom-v4", "http://127.0.0.1:4555/v1"],
    ["gw-custom-localhost", "http://localhost:4555/v1"],
    ["gw-custom-v6", "http://[::1]:4555/v1"],
    ["gw-default", "http://127.0.0.1:3425/v1"],
    ["gw-default-v6", "http://[::1]:3425/v1"],
    ["gw-default-localhost", "http://localhost:3425/v1"],
    ["other-local", "http://127.0.0.1:4556/v1"],
    ["vendor", "https://api.vendor.invalid/v1"],
  ];
  const auth: Record<string, unknown> = {};
  for (const [id] of plugins) {
    const pkg = join(dir, "plugins", "node_modules", id);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: id, version: "1.0.0", main: "index.mjs" }));
    writeFileSync(join(pkg, "index.mjs"), "export default {};\n");
    auth[id] = { token: `t-${id}`, accountId: id };
  }
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(auth));
  writeFileSync(join(dir, "plugin-providers.json"), JSON.stringify(plugins.map(([id, api]) => ({ id, name: id, spec: `${id}@1.0.0`, npm: "@ai-sdk/openai-compatible", api, models: ["m1"] }))));
  return dir;
}

const ids = (list: { id: string }[]) => list.map((p) => p.id).sort();

test("plugin import skips Magpie's gateway on its configured port 4555 and on 3425 (127.0.0.1, localhost, ::1)", (t) => {
  const dir = fixture("127.0.0.1:4555");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readMagpieGatewayPort(dir), "4555");
  const found = ids(discoverMagpiePluginAccounts({ magpieDir: dir }));
  assert.ok(found.every((id) => !id.includes("gw-")), `gateway plugins leaked: ${found.join(",")}`);
  assert.equal(found.length, 2, found.join(","));
  assert.ok(found.some((id) => id.includes("other-local")));
  assert.ok(found.some((id) => id.includes("vendor")));
  // The same guard holds through the full discovery the import routes use.
  const viaProviders = ids(discoverMagpieProviders({ magpieDir: dir }).pluginProviders ?? []);
  assert.deepEqual(viaProviders, found);
});

test("without gateway.json only the default 3425 gateway is skipped", (t) => {
  const dir = fixture(null);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readMagpieGatewayPort(dir), undefined);
  const found = ids(discoverMagpiePluginAccounts({ magpieDir: dir }));
  assert.equal(found.filter((id) => id.includes("gw-default")).length, 0);
  assert.equal(found.filter((id) => id.includes("gw-custom")).length, 3);
});

test("readMagpieGatewayPort accepts the addr shapes Magpie writes", (t) => {
  for (const [addr, want] of [["[::1]:4555", "4555"], [":4555", "4555"], ["http://localhost:4555/v1", "4555"], ["localhost", undefined], ["127.0.0.1:99999", undefined]] as const) {
    const dir = mkdtempSync(join(tmpdir(), "crane-magpie-port-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "gateway.json"), JSON.stringify({ addr }));
    assert.equal(readMagpieGatewayPort(dir), want, addr);
  }
});

test("known Magpie loopback routes remain removable but cannot serve or be probed as Code or Bot models", async (t) => {
  const model = await fakeModel([{ text: "unreachable" }]);
  const inline = { id: "legacy-direct", provider: "openai", baseUrl: model.url, model: "m", keyOptional: true };
  const dirs = tempHome([{ id: "code", name: "Code", persona: "Fixture", runtime: "chat", accounts: [inline] }]);
  const magpie = join(dirs.home, ".config", "magpie");
  mkdirSync(magpie, { recursive: true });
  writeFileSync(join(magpie, "gateway.json"), JSON.stringify({ port: Number(new URL(model.url).port) }));
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  t.after(async () => {
    await crane.close();
    await model.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const removed = /旧版网关已停用/;
  for (const baseUrl of [model.url, "http://localhost:3425/v1"]) {
    const provider = crane.vault.add({ protocol: "openai", baseUrl, keyOptional: true, defaultModel: "m" });
    assert.deepEqual(crane.vault.expand({ id: "pool", use: provider.id }), []);
    assert.equal(crane.gateway.supportsProvider(provider), false);
    assert.throws(() => crane.vault.cliSnippet(provider.id), removed);
    await assert.rejects(crane.vault.test(provider.id), removed);
    assert.equal(crane.vault.remove(provider.id), true);
  }
  const allowed = crane.vault.add({ protocol: "openai", baseUrl: "http://127.0.0.1:11434/v1", keyOptional: true, defaultModel: "m" });
  assert.equal(crane.vault.expand({ id: "pool", use: allowed.id }).length, 1);
  assert.equal(crane.gateway.supportsProvider(allowed), true);

  assert.equal(crane.agent("code").pool.status()[0]?.ready, false);
  await assert.rejects(crane.send("code", "test", "hello"), /no usable account/);
  assert.match((await crane.testAccounts("code"))[0].message ?? "", /Crane 不连接 Magpie 网关/);
  const endpointBot = crane.bots.create({ name: "Endpoint", transport: "native", url: model.url });
  const apiBot = crane.bots.create({ name: "API", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiBaseUrl: model.url, botApiModel: "m" } });
  const host = { mode: "vps" as const, gatewayUrl: model.url };
  const remoteBot = crane.bots.create({ name: "Remote", transport: "native", computeHost: host });
  for (const bot of [endpointBot, apiBot, remoteBot]) {
    await assert.rejects(crane.runStandaloneBotTurn(bot.id, "hello"), /Crane 不连接 Magpie 网关/);
  }
  await assert.rejects(probeComputeHost(host, { userHome: dirs.home }), /Crane 不连接 Magpie 网关/);
  const hermes = crane.bots.create({ presetId: "hermes" });
  await assert.rejects(crane.hermesBots.configure(hermes.id, { baseUrl: model.url }), /Crane 不连接 Magpie 网关/);
  assert.equal(model.requests.length, 0);
});
