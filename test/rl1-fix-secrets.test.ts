// RL1 复审修复 S-5/S-6/N-1/N-5/N-7/N-9（docs/architecture/PROGRESS.md「RL1 实测凭证 bug」复审修复，TASKS.md RL1-01/07/09，docs/reviews/RL1-review.md）。
// 合成数据：假 Key、假代理、假 DPAPI 信封；Windows 解密器用计数的假 spawnSync 代替，从不真的起 PowerShell。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { AccountPool, PoolError } from "../src/accounts.ts";
import { ProviderVault } from "../src/vault.ts";
import { CREDENTIAL_STORE_FILES, PROXY_UNAVAILABLE, readSecrets, SecretStoreError, tryReadSecrets, writeSecrets } from "../src/security/secret-store.ts";
import { lockedCredentialStores, resetLockedCredentials, RESET_CONFIRMATION } from "../src/security/credential-reset.ts";
import { RESET_CONFIRMATION as SHARED_CONFIRMATION } from "../src/security/reset-confirmation.ts";
import { PluginRegistry, type InstalledPlugin } from "../src/plugins/registry.ts";
import { tempHome } from "./helpers.ts";

const envelope = (tag: string) => JSON.stringify({ format: "crane-secrets", version: 1, algorithm: "dpapi-current-user", ciphertext: Buffer.from(`not-decryptable-${tag}`).toString("base64") });
const tmp = (t: TestContext, p: string) => { const d = mkdtempSync(join(tmpdir(), p)); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

/** Pretend to be Windows with a PowerShell that runs but whose DPAPI refuses (another machine / OS account). */
function fakeWindows(t: TestContext, outcome: () => { status: number | null; error?: Error }) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  const root = process.env.SystemRoot;
  process.env.SystemRoot = tmp(t, "crane-fake-windows-"); // must be absolute on this OS
  const calls = { n: 0 };
  const spy = t.mock.method(childProcess, "spawnSync", () => { calls.n++; return { stdout: "", stderr: "DPAPI operation failed", ...outcome() } as any; });
  const restore = () => {
    spy.mock.restore();
    Object.defineProperty(process, "platform", platform);
    if (root === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = root;
  };
  t.after(restore);
  return { calls, restore };
}

test("RL1 S-5: a DPAPI refusal is cached per envelope: N reads of a locked store start PowerShell once", (t) => {
  const home = tmp(t, "crane-rl1-neg-");
  mkdirSync(join(home, "secrets"));
  const file = join(home, "secrets", "keys.json");
  writeFileSync(file, envelope("a"));
  const { calls } = fakeWindows(t, () => ({ status: 1 }));
  for (let i = 0; i < 5; i++) assert.throws(() => readSecrets(file), (e) => e instanceof SecretStoreError && /DPAPI decryption failed/.test(e.message));
  for (let i = 0; i < 5; i++) assert.equal(tryReadSecrets(file).locked, true);
  for (let i = 0; i < 3; i++) assert.deepEqual(lockedCredentialStores(home), ["keys.json"]);
  assert.equal(calls.n, 1, "one PowerShell for 13 reads of the same bytes");

  // Re-saved / replaced bytes: decrypt again once, then cached again.
  writeFileSync(file, envelope("b"));
  assert.equal(tryReadSecrets(file).locked, true);
  assert.equal(tryReadSecrets(file).locked, true);
  assert.equal(calls.n, 2);
  // Reset moves the store away: the entry is forgotten; the same bytes coming back are decrypted afresh.
  rmSync(file);
  assert.deepEqual(readSecrets(file), {});
  writeFileSync(file, envelope("b"));
  assert.equal(tryReadSecrets(file).locked, true);
  assert.equal(calls.n, 3);
  // A refusal is retried after a minute.
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 61_000);
  assert.equal(tryReadSecrets(file).locked, true);
  assert.equal(calls.n, 4);
});

test("RL1 S-5: a transient PowerShell failure (spawn error / timeout) is never cached", (t) => {
  const home = tmp(t, "crane-rl1-transient-");
  mkdirSync(join(home, "secrets"));
  const file = join(home, "secrets", "keys.json");
  writeFileSync(file, envelope("t"));
  const { calls } = fakeWindows(t, () => ({ status: null, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }));
  assert.equal(tryReadSecrets(file).locked, true);
  assert.equal(tryReadSecrets(file).locked, true);
  assert.equal(calls.n, 2);
});

// ---- S-6: every credential store ----

test("RL1 S-6: CREDENTIAL_STORE_FILES lists every secrets/<name>.json any module opens", () => {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.ts$/.test(e.name)) for (const m of readFileSync(p, "utf8").matchAll(/"secrets",\s*"([^"]+\.json)"/g)) found.add(m[1]);
    }
  };
  walk(join(import.meta.dirname, "..", "src"));
  assert.ok(found.size >= 10, [...found].join(","));
  for (const name of found) assert.ok((CREDENTIAL_STORE_FILES as readonly string[]).includes(name), `${name} missing from CREDENTIAL_STORE_FILES`);
  assert.deepEqual([...CREDENTIAL_STORE_FILES].sort(), [...found].sort());
});

test("RL1 S-6: every locked store (ChatGPT, channels, Bot accounts…) is listed and backed up byte for byte; readable ones stay", (t) => {
  const home = tmp(t, "crane-rl1-all-");
  const dir = join(home, "secrets");
  mkdirSync(dir);
  const locked = CREDENTIAL_STORE_FILES.filter((n) => n !== "room-mcp.json");
  for (const name of locked) writeFileSync(join(dir, name), envelope(name));
  writeSecrets(join(dir, "room-mcp.json"), { r1: "tok-synthetic" }); // decrypts here: must stay
  writeFileSync(join(dir, "notes.json"), envelope("not-a-store")); // not on the list: never touched
  assert.deepEqual(lockedCredentialStores(home), locked);
  assert.throws(() => resetLockedCredentials(home, "yes"), (e: any) => e.status === 400, "still needs the explicit confirmation");
  const r = resetLockedCredentials(home, RESET_CONFIRMATION, new Date(Date.UTC(2026, 10, 30, 8, 0, 0)));
  assert.deepEqual(r, { backupDir: "secrets/locked-backup-20261130T080000Z", moved: locked });
  for (const name of locked) {
    assert.equal(existsSync(join(dir, name)), false);
    assert.equal(readFileSync(join(home, r.backupDir, name), "utf8"), envelope(name));
  }
  assert.deepEqual(readSecrets(join(dir, "room-mcp.json")), { r1: "tok-synthetic" });
  assert.equal(readFileSync(join(dir, "notes.json"), "utf8"), envelope("not-a-store"));
  // ChatGPT / channel / Bot account credentials can be written again.
  writeSecrets(join(dir, "chatgpt.json"), { p: "x" });
  writeSecrets(join(dir, "channels.json"), { c: "y" });
  writeSecrets(join(dir, "bot-account-credentials.json"), { b: "z" });
  // Never overwrites: a second reset in the same second gets its own directory.
  writeFileSync(join(dir, "hermes-bots.json"), envelope("again"));
  assert.equal(resetLockedCredentials(home, RESET_CONFIRMATION, new Date(Date.UTC(2026, 10, 30, 8, 0, 0))).backupDir, "secrets/locked-backup-20261130T080000Z-2");
  assert.equal(readFileSync(join(home, r.backupDir, "hermes-bots.json"), "utf8"), envelope("hermes-bots.json"));
});

// ---- N-1: one confirmation constant ----

test("RL1 N-1: the reset confirmation has one definition, used by core and UI", () => {
  assert.equal(RESET_CONFIRMATION, SHARED_CONFIRMATION);
  const ui = readFileSync(join(import.meta.dirname, "..", "ui", "src", "components", "LockedCredentialsReset.tsx"), "utf8");
  assert.match(ui, /from "\.\.\/\.\.\/\.\.\/src\/security\/reset-confirmation\.ts"/);
  assert.doesNotMatch(ui, /"reset-locked-credentials"/, "no second literal in the UI");
  const core = readFileSync(join(import.meta.dirname, "..", "src", "security", "credential-reset.ts"), "utf8");
  assert.doesNotMatch(core, /"reset-locked-credentials"/, "no second literal in the core");
});

// ---- N-5: relative plugin paths stay inside plugins/ ----

test("RL1 N-5: installRel/entryRel only resolve inside <CRANE_HOME>/plugins/", (t) => {
  const home = tmp(t, "crane-rl1-rel-");
  mkdirSync(join(home, "plugins"), { recursive: true });
  const base = (id: string, extra: object): InstalledPlugin & Record<string, unknown> => ({
    id, kind: "provider-auth", name: id, version: "1.0.0", enabled: true, installDir: "/abs/x", entryPath: "/abs/x/index.mjs",
    source: { type: "local", path: "/abs/x" }, riskStatus: "active", egressAllow: [], agents: ["*"], installedAt: 1, updatedAt: 1, ...extra,
  });
  writeFileSync(join(home, "plugins", "installed.json"), JSON.stringify({ version: 1, plugins: [
    base("secretsdir", { installRel: "secrets", entryRel: "secrets/keys.json" }),
    base("bare", { installRel: "plugins", entryRel: "plugins" }),
    base("good", { installRel: "plugins/imported/good", entryRel: "plugins/imported/good/index.mjs" }),
  ] }));
  const reg = new PluginRegistry(home);
  assert.equal(reg.getInstalled("secretsdir")!.installDir, "/abs/x", "outside plugins/: falls back to the stored absolute path");
  assert.equal(reg.getInstalled("secretsdir")!.entryPath, "/abs/x/index.mjs");
  assert.equal(reg.getInstalled("bare")!.installDir, "/abs/x");
  assert.equal(reg.getInstalled("good")!.installDir, join(home, "plugins", "imported", "good"));
  // Writing: a plugin installed outside plugins/ gets no relative field.
  const outside = join(home, "elsewhere", "p");
  mkdirSync(outside, { recursive: true });
  reg.recordInstall(base("outside", { installDir: outside, entryPath: join(outside, "index.mjs") }));
  const saved = JSON.parse(readFileSync(join(home, "plugins", "installed.json"), "utf8")).plugins.find((p: any) => p.id === "outside");
  assert.equal(saved.installRel, undefined);
  assert.equal(saved.entryRel, undefined);
});

// ---- N-7: lock state only to the gateway's own client ----

async function gatewayCall(crane: Crane, authorization?: string) {
  let status = 0, body = "";
  const res: any = { headersSent: false, writeHead(s: number) { status = s; this.headersSent = true; }, end(b?: string) { body = b ?? ""; } };
  const req: any = { url: "/v1/models", method: "GET", headers: authorization ? { authorization } : {} };
  await crane.gateway.handleHttpRequest(req, res);
  return { status, error: JSON.parse(body).error };
}

test("RL1 N-7: while the store is locked, only the gateway's own token learns why; others get the plain 401", async (t) => {
  const { home, rolesDir } = tempHome([{ id: "coder", name: "coder", persona: "p", runtime: "chat", model: "m", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "pool", use: "*" }] }]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  new ProviderVault(home, { userHome: home }).add({ id: "keyed", name: "Keyed", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", key: "sk-test-aaaaaaaaaaaa1111", defaultModel: "m", models: ["m"] });
  let crane = new Crane({ home, rolesDir, userHome: home });
  const token = crane.gateway.ensureToken();
  const cfg = JSON.parse(readFileSync(join(home, "gateway.json"), "utf8"));
  assert.match(cfg.tokenFp, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(cfg).includes(token), "only a fingerprint, never the token");
  crane.close();
  writeFileSync(join(home, "secrets", "keys.json"), envelope("keys")); // the home moved to another machine
  crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  for (const auth of [undefined, "Bearer crg_someoneelse_aaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Bearer sk-random"]) {
    const r = await gatewayCall(crane, auth);
    assert.equal(r.status, 401);
    assert.equal(r.error.code, undefined, `${auth}: no lock state`);
    assert.equal(r.error.message, "Invalid or missing gateway token");
  }
  const own = await gatewayCall(crane, `Bearer ${token}`);
  assert.equal(own.status, 401);
  assert.equal(own.error.code, "credentials_locked");
});

// ---- N-9: proxy metadata vs. what can actually be used ----

test("RL1 N-9: configured proxies that cannot be read here fail closed and the pool view says so", async (t) => {
  const { home, rolesDir } = tempHome([{ id: "coder", name: "coder", persona: "p", runtime: "chat", model: "m", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "pool", use: "*" }] }]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const vault = new ProviderVault(home, { userHome: home });
  const proxies = ["http://user:pw@127.0.0.1:3128"];
  vault.add({ id: "keyed", name: "Keyed", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", key: "sk-test-aaaaaaaaaaaa1111", defaultModel: "m", models: ["m"], proxies });
  vault.add({ id: "local", name: "Local", protocol: "openai", baseUrl: "http://127.0.0.1:2/v1", keyOptional: true, defaultModel: "m", models: ["m"], proxies });
  const crane0 = new Crane({ home, rolesDir, userHome: home });
  crane0.changePool((v) => v.upsertPluginAccount({ id: "keyed", name: "Keyed", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", pluginId: "rl1-demo", handle: "ph_000000000000aaaa", accountLabel: "K", models: ["m"] }));
  const present: any = crane0.vault.view(crane0.vault.get("keyed")!);
  assert.equal(present.proxyCredential, "present");
  const before = crane0.agents.get("coder")!.pool.slots;
  assert.equal(before.length, 3);
  assert.ok(before.every((s) => !(s.cfg as any).proxyUnavailable));
  assert.ok(before.filter((s) => s.cfg.proxyUrl).length >= 2, "1:1 proxies are assigned while readable");
  crane0.close();

  // After a reset the proxy URLs are gone while proxiesRedacted metadata stays.
  writeFileSync(join(home, "secrets", "keys.json"), envelope("keys"));
  resetLockedCredentials(home, RESET_CONFIRMATION);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  for (const id of ["keyed", "local"]) assert.equal((crane.vault.view(crane.vault.get(id)!) as any).proxyCredential, "missing");
  const slots = crane.agents.get("coder")!.pool.slots;
  const account = slots.find((s) => (s.cfg as any).pluginAccount)!;
  assert.equal((account.cfg as any).proxyUnavailable, true, "a plugin account behind a lost proxy never goes direct");
  assert.equal(account.cfg.proxyUrl, undefined);
  const local = slots.find((s) => s.cfg.id.endsWith("local") || s.cfg.baseUrl?.includes(":2/"))!;
  assert.equal((local.cfg as any).proxyUnavailable, true);
  assert.equal(local.cfg.proxyUrl, undefined);
  const err = await crane.agents.get("coder")!.pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] } as any).catch((e) => e);
  assert.ok(err instanceof PoolError);
  assert.ok(err.attempts.length >= 1);
  for (const a of err.attempts) { assert.equal(a.kind, "config"); assert.equal(a.message, PROXY_UNAVAILABLE); }

  // A locked store reports "locked"; a key slot there keeps the clearer credentials message.
  writeFileSync(join(home, "secrets", "keys.json"), envelope("again"));
  assert.equal((crane.vault.view(crane.vault.get("keyed")!) as any).proxyCredential, "locked");
  const pool = new AccountPool([{ id: "k", provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", credentialLocked: true, proxyUnavailable: true } as any]);
  const lockedErr: any = await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] }).catch((e) => e);
  assert.match(lockedErr.attempts[0].message, /无法在本机解密/);
});
