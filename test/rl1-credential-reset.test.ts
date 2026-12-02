// RL1: the way out of a locked credential store — 「重置本机凭证库」 (docs/architecture/PROGRESS.md「RL1 实测凭证 bug」，TASKS.md「RL1」RL1-09).
// Synthetic data only: fake keys and a fake DPAPI envelope this machine cannot open.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { readSecrets, writeSecrets } from "../src/security/secret-store.ts";
import { lockedCredentialStores, resetLockedCredentials, RESET_CONFIRMATION } from "../src/security/credential-reset.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "test persona", runtime: "chat", model: "m", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "pool", use: "*" }] });
const envelope = (tag: string) => JSON.stringify({ format: "crane-secrets", version: 1, algorithm: "dpapi-current-user", ciphertext: Buffer.from(`not-decryptable-${tag}`).toString("base64") });

function lockedHome(t: TestContext) {
  const { home, rolesDir } = tempHome([role("coder")]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  new ProviderVault(home, { userHome: home }).add({ id: "keyed", name: "Keyed", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", key: "sk-test-aaaaaaaaaaaa1111", defaultModel: "m", models: ["m"] });
  const dir = join(home, "secrets");
  writeFileSync(join(dir, "keys.json"), envelope("keys"));
  writeFileSync(join(dir, "plugin-accounts.json"), envelope("plugins"));
  writeSecrets(join(dir, "bot-proxies.json"), { bot1: "http://user:pw@127.0.0.1:9" }); // still readable: must stay
  return { home, rolesDir, dir };
}

test("RL1 reset: refuses without explicit confirmation and default write protection is unchanged", (t) => {
  const { home, dir } = lockedHome(t);
  assert.deepEqual(lockedCredentialStores(home), ["keys.json", "plugin-accounts.json"]);
  for (const confirm of [undefined, true, "yes", ""]) {
    assert.throws(() => resetLockedCredentials(home, confirm), (e: any) => e.status === 400);
  }
  assert.equal(readFileSync(join(dir, "keys.json"), "utf8"), envelope("keys"), "nothing moved without confirmation");
  assert.equal(readdirSync(dir).filter((n) => n.startsWith("locked-backup-")).length, 0);
  assert.throws(() => writeSecrets(join(dir, "keys.json"), { x: "y" }), /Secret store/, "writes still fail closed");
});

test("RL1 reset: locked stores move byte for byte to secrets/locked-backup-<time>/, then new credentials can be written", (t) => {
  const { home, rolesDir, dir } = lockedHome(t);
  const proxiesBefore = readFileSync(join(dir, "bot-proxies.json"), "utf8");
  const r = resetLockedCredentials(home, RESET_CONFIRMATION, new Date("2026-11-30T07:15:00.123Z"));
  assert.deepEqual(r, { backupDir: "secrets/locked-backup-20261130T071500Z", moved: ["keys.json", "plugin-accounts.json"] });
  const backup = join(home, r.backupDir);
  assert.equal(readFileSync(join(backup, "keys.json"), "utf8"), envelope("keys"));
  assert.equal(readFileSync(join(backup, "plugin-accounts.json"), "utf8"), envelope("plugins"));
  if (process.platform !== "win32") assert.equal(statSync(backup).mode & 0o077, 0, "backup dir is private");
  assert.equal(existsSync(join(dir, "keys.json")), false);
  assert.equal(readFileSync(join(dir, "bot-proxies.json"), "utf8"), proxiesBefore, "a readable store is left alone");
  assert.deepEqual(lockedCredentialStores(home), []);
  assert.throws(() => resetLockedCredentials(home, RESET_CONFIRMATION), (e: any) => e.status === 409, "nothing locked: nothing to reset");
  // A second reset in the same second never overwrites the first backup.
  writeFileSync(join(dir, "keys.json"), envelope("again"));
  assert.equal(resetLockedCredentials(home, RESET_CONFIRMATION, new Date("2026-11-30T07:15:00Z")).backupDir, "secrets/locked-backup-20261130T071500Z-2");
  assert.equal(readFileSync(join(backup, "keys.json"), "utf8"), envelope("keys"));
  // Signing in again now works: the old code failed here with "Secret store: unsupported encryption algorithm".
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  crane.changePool((v) => v.addKey("keyed", "sk-test-bbbbbbbbbbbb2222", "new"));
  assert.ok(Object.values(readSecrets(join(dir, "keys.json"))).includes("sk-test-bbbbbbbbbbbb2222"));
  const slots = crane.agents.get("coder")!.pool.slots.filter((s) => (s.cfg as any).poolKey);
  assert.deepEqual(slots.map((s) => [s.cfg.apiKey, (s.cfg as any).credentialLocked]), [["sk-test-bbbbbbbbbbbb2222", undefined]]);
});

test("RL1 reset API: confirmed POST backs up, refreshes pools and records credentials_reset in the audit log", async (t) => {
  const { home, rolesDir, dir } = lockedHome(t);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false });
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const token = devices.create("reset-test").token;
  const call = async (path: string, method = "GET", body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() as any };
  };
  assert.deepEqual((await call("/pool")).body.lockedCredentialStores, ["keys.json", "plugin-accounts.json"]);
  assert.ok(crane.agents.get("coder")!.pool.slots.some((s) => (s.cfg as any).credentialLocked));
  assert.equal((await call("/pool/reset-locked-credentials", "POST", {})).status, 400);
  assert.ok(existsSync(join(dir, "keys.json")));
  const ok = await call("/pool/reset-locked-credentials", "POST", { confirm: RESET_CONFIRMATION });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.moved, ["keys.json", "plugin-accounts.json"]);
  assert.match(ok.body.backupDir, /^secrets\/locked-backup-\d{8}T\d{6}Z$/);
  assert.equal(readFileSync(join(home, ok.body.backupDir, "keys.json"), "utf8"), envelope("keys"));
  assert.deepEqual((await call("/pool")).body.lockedCredentialStores, []);
  assert.equal(crane.agents.get("coder")!.pool.slots.some((s) => (s.cfg as any).credentialLocked), false, "pools rebuilt without locked slots");
  const entry = crane.audit.tail(5).find((e) => e.kind === "credentials_reset");
  assert.ok(entry, "audit records credentials_reset");
  assert.deepEqual(entry!.data.moved, ["keys.json", "plugin-accounts.json"]);
  assert.equal(entry!.data.backupDir, ok.body.backupDir);
  assert.equal(crane.audit.verify().ok, true);
  assert.equal((await call("/pool/reset-locked-credentials", "POST", { confirm: RESET_CONFIRMATION })).status, 409);
  assert.equal((await call("/pool/keyed/keys", "POST", { key: "sk-test-cccccccccccc3333", name: "fresh" })).status, 200);
});
