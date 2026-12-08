import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { finalizeHome, migrateLegacyHome, prepareHome } from "../src/home-init.ts";
import { SettingsError, SettingsStore } from "../src/settings.ts";
import { startServer } from "../src/server.ts";
import { writeSecrets } from "../src/security/secret-store.ts";
import { ProviderVault } from "../src/vault.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

function makeTempHome(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), "crane-home-init-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", CLI, ...args],
      { env: { ...process.env, ...env }, timeout: 20_000 },
      (err, stdout, stderr) => resolve({
        code: err ? ((err as any).code ?? 1) : 0,
        stdout: String(stdout),
        stderr: String(stderr),
      }),
    );
  });
}

const LEGACY_DAEMON_SETTINGS = {
  port: 7317,
  host: "0.0.0.0",
  token: "legacy-daemon-token-do-not-retain",
  defaultPersonaId: null,
  allowRemote: true,
  defaultCwd: "C:\\Users\\example",
  permissionMode: "allowlist",
  allowedCommands: ["ls", "dir", "git status"],
  maxSteps: 60,
};

test("home-init: upgrades pre-v0.10 home (`providers.json: []` + legacy `settings.json`) and preserves usage imported by older versions (incl. the removed Magpie import)", async (t) => {
  const home = makeTempHome(t);
  mkdirSync(join(home, "usage"), { recursive: true });
  mkdirSync(join(home, "state"), { recursive: true });

  writeFileSync(join(home, "providers.json"), "[]");
  writeFileSync(join(home, "settings.json"), JSON.stringify(LEGACY_DAEMON_SETTINGS, null, 2));
  const usageLine = JSON.stringify({
    ts: "2026-11-17T00:00:00.000Z", role: "magpie:codex", account: "magpie:openai", provider: "openai", model: "gpt-5",
    input: 1200, output: 300, cacheRead: 100, cacheWrite: 0, latencyMs: 420, status: "ok", cost: null, source: "magpie",
  }) + "\n";
  const syncMeta = JSON.stringify({ version: 1, autoSync: true, totalImported: 27598 });
  writeFileSync(join(home, "usage", "2026-11.jsonl"), usageLine);
  writeFileSync(join(home, "state", "magpie-usage-sync.json"), syncMeta);

  // Run CLI `init` through the real entry point
  const initRes = await runCli(["init"], { CRANE_HOME: home });
  assert.equal(initRes.code, 0, initRes.stderr);
  assert.match(initRes.stdout, /Created .*roles\.d with example roles/);

  // Verify upgraded files and zero backup/temp clutter
  assert.deepEqual(JSON.parse(readFileSync(join(home, "providers.json"), "utf8")), { version: 1, providers: [] });
  const settingsText = readFileSync(join(home, "settings.json"), "utf8");
  assert.ok(!settingsText.includes("legacy-daemon-token-do-not-retain"), "stale daemon token scrubbed");
  const settings = new SettingsStore(home).read();
  assert.equal(settings.revision, 1);
  assert.equal(settings.values.serverName, "我的 Crane");
  assert.equal(readFileSync(join(home, "usage", "2026-11.jsonl"), "utf8"), usageLine);
  assert.equal(readFileSync(join(home, "state", "magpie-usage-sync.json"), "utf8"), syncMeta);
  assert.ok(readdirSync(home).every((f) => !f.endsWith(".bak") && !f.endsWith(".tmp")));

  // Verify full desktop server boot + /api/settings + /api/connection + /api/pool + /api/roles
  const crane = new Crane({ home, rolesDir: join(home, "roles.d"), userHome: home });
  const secret = randomBytes(32).toString("base64url");
  const srv = await startServer(crane, { port: 0, desktop: true, desktopSecret: secret, automations: false });
  t.after(async () => {
    await crane.close();
    srv.server.closeAllConnections();
    await new Promise<void>((done) => srv.server.close(() => done()));
  });

  const boot = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ secret }));
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: srv.port,
      path: "/api/desktop/bootstrap",
      method: "POST",
      agent: false,
      headers: {
        host: `127.0.0.1:${srv.port}`,
        "content-type": "application/json",
        "content-length": payload.length,
      },
    }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (out += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 500, body: JSON.parse(out) }));
    });
    req.on("error", reject);
    req.end(payload);
  });
  assert.equal(boot.status, 200);
  const { token } = boot.body as { token: string };
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  for (const endpoint of ["/api/health", "/api/settings", "/api/connection", "/api/pool", "/api/roles"]) {
    const res = await fetch(`http://127.0.0.1:${srv.port}${endpoint}`, { headers: auth });
    assert.equal(res.status, 200, `${endpoint} failed`);
  }
  // Lines imported by the removed Magpie integration still count; the leftover sync-state file is left untouched.
  const usageSummary = crane.ledger.summary({ since: new Date(0) });
  assert.equal(usageSummary.totals.calls, 1);
  assert.equal(usageSummary.totals.input, 1200);
  assert.equal(readFileSync(join(home, "state", "magpie-usage-sync.json"), "utf8"), syncMeta);
});

test("home-init: recovers a half-initialized home where roles.d was already populated before crash", async (t) => {
  const home = makeTempHome(t);
  const rolesDir = join(home, "roles.d");
  // Simulate state after an unpatched first click copied roles.d and crashed before writing .initialized
  mkdirSync(rolesDir, { recursive: true });
  writeFileSync(join(rolesDir, "coder.json"), readFileSync(join(import.meta.dirname, "..", "roles", "coder.json"), "utf8"));
  writeFileSync(join(home, "providers.json"), "[]");
  writeFileSync(join(home, "settings.json"), JSON.stringify({ ...LEGACY_DAEMON_SETTINGS, theme: "dark", locale: "en-US", fontSize: 17, serverName: "  Studio Crane  " }));

  const rolesRes = await runCli(["roles"], { CRANE_HOME: home });
  assert.equal(rolesRes.code, 0, rolesRes.stderr);
  assert.match(rolesRes.stdout, /coder/);
  assert.equal(existsSync(join(home, ".initialized")), true);

  const settings = new SettingsStore(home).read();
  assert.deepEqual(settings.values, {
    theme: "dark",
    language: "en",
    font: "system",
    fontSize: 17,
    serverName: "Studio Crane",
  });
});

test("home-init: migrates non-empty legacy providers array and encrypts API keys", (t) => {
  const home = makeTempHome(t);
  writeFileSync(join(home, "providers.json"), JSON.stringify([
    {
      id: "my-openai",
      name: "Legacy OpenAI",
      baseUrl: "https://api.openai.com/v1/",
      type: "openai-compatible",
      apiKey: "sk-legacy-secret-key-9999",
      models: ["gpt-4o"],
      defaultModel: "gpt-4o",
      enabled: true,
    },
    {
      id: "my-responses",
      name: "Legacy Responses",
      baseUrl: "https://api.openai.com/v1",
      protocol: "openai-responses",
      apiKey: "sk-legacy-responses-key-8888",
      defaultModel: "gpt-5",
    },
    {
      preset: "ollama",
      defaultModel: "gpt-5",
    },
    {
      preset: "magpie",
      defaultModel: "ignored-gateway",
    },
  ]));

  const res = migrateLegacyHome(home);
  assert.equal(res.providersMigrated, true);

  const rawOnDisk = readFileSync(join(home, "providers.json"), "utf8");
  assert.ok(!rawOnDisk.includes("sk-legacy-secret-key-9999"), "plaintext key must never remain in providers.json");
  assert.ok(!rawOnDisk.includes("sk-legacy-responses-key-8888"), "plaintext key must never remain in providers.json");

  const vault = new ProviderVault(home);
  const list = vault.list();
  assert.equal(list.length, 3);
  assert.equal(list[0].id, "my-openai");
  assert.equal(list[0].baseUrl, "https://api.openai.com/v1");
  assert.equal(list[0].keys.length, 1);
  assert.equal(list[0].keys[0].hint, "9999");
  assert.equal(vault.secret(list[0].keys[0].id), "sk-legacy-secret-key-9999");
  assert.equal(list[1].id, "my-responses");
  assert.equal(list[1].protocol, "openai");
  assert.equal(vault.secret(list[1].keys[0].id), "sk-legacy-responses-key-8888");
  assert.equal(list[2].preset, "ollama");
  assert.equal(list[2].keyOptional, true);
  assert.equal(list.some((x) => x.preset === "magpie"), false);
});

test("home-init: fails closed on corrupt files, existing v0.10 secrets, and empty homes (no eager writes)", async (t) => {
  // 1. Clean empty home: no eager providers.json or settings.json created
  const cleanHome = makeTempHome(t);
  const prep = prepareHome(cleanHome);
  finalizeHome(prep.marker);
  assert.equal(existsSync(join(cleanHome, "providers.json")), false);
  assert.equal(existsSync(join(cleanHome, "settings.json")), false);

  // 2. Existing v0.10 secrets/keys.json + providers.json="[]" must NOT overwrite providers.json
  const secretHome = makeTempHome(t);
  writeSecrets(join(secretHome, "secrets", "keys.json"), { k1: "sk-existing-secret-1234" });
  writeFileSync(join(secretHome, "providers.json"), "[]");
  assert.equal(migrateLegacyHome(secretHome).providersMigrated, false);
  assert.equal(readFileSync(join(secretHome, "providers.json"), "utf8"), "[]");
  assert.throws(() => new ProviderVault(secretHome).list(), /Invalid provider metadata/);

  // 3. Corrupt providers.json variants stay untouched
  const badProvHome = makeTempHome(t);
  for (const bad of ["{", "null", "{}", "[{}]", '[{"baseUrl":"ftp://bad.example"}]', '[{"baseUrl":"https://api.openai.com/v1","apiKey":"short"}]']) {
    writeFileSync(join(badProvHome, "providers.json"), bad);
    assert.equal(migrateLegacyHome(badProvHome).providersMigrated, false, bad);
    assert.equal(readFileSync(join(badProvHome, "providers.json"), "utf8"), bad);
  }

  // 4. Corrupt or v0.10-shaped settings.json variants stay untouched
  const badSetHome = makeTempHome(t);
  for (const bad of [
    "", "{", "null", "[]", "{}",
    '{"secret":"private-marker"}',
    '{"port":"not-a-number"}',
    '{"revision":-1,"updated":0,"values":{"theme":"dark"}}',
    '{"revision":1,"updated":1,"values":{"theme":"dark","language":"en","font":"sans","fontSize":15,"serverName":"x"},"token":"marker"}',
  ]) {
    writeFileSync(join(badSetHome, "settings.json"), bad);
    assert.equal(migrateLegacyHome(badSetHome).settingsMigrated, false, bad);
    assert.equal(readFileSync(join(badSetHome, "settings.json"), "utf8"), bad);
    assert.throws(() => new SettingsStore(badSetHome).read(), (e) => e instanceof SettingsError && e.status === 500);
  }

  // 5. `crane --help` neither creates CRANE_HOME nor crashes if CRANE_HOME has corrupt data
  const missingPath = join(badProvHome, "does-not-exist");
  const helpClean = await runCli(["--help"], { CRANE_HOME: missingPath });
  assert.equal(helpClean.code, 0);
  assert.equal(existsSync(missingPath), false);

  mkdirSync(join(badProvHome, "roles.d"), { recursive: true });
  writeFileSync(join(badProvHome, "roles.d", "coder.json"), readFileSync(join(import.meta.dirname, "..", "roles", "coder.json"), "utf8"));
  writeFileSync(join(badProvHome, "providers.json"), "{corrupt");
  const helpBroken = await runCli(["--help"], { CRANE_HOME: badProvHome });
  assert.equal(helpBroken.code, 0);
  assert.match(helpBroken.stdout, /Crane — every role is its own agent/);
});
