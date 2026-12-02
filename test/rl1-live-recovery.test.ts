// RL1: bugs found restoring a real ~/.crane on another machine (docs/architecture/PROGRESS.md「RL1 实测凭证 bug」，TASKS.md「RL1」RL1-01…RL1-07).
// Synthetic data only: fake keys, a fake DPAPI envelope, a throwaway local plugin.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { AccountPool, classify, PoolError, turnErrorText } from "../src/accounts.ts";
import { loadRoles } from "../src/role.ts";
import { ProviderVault } from "../src/vault.ts";
import { LOCKED_CREDENTIALS, readSecrets, writeSecrets } from "../src/security/secret-store.ts";
import { PluginRegistry, type InstalledPlugin } from "../src/plugins/registry.ts";
import { PluginHost } from "../src/plugins/host-worker.ts";
import { HttpError } from "../src/types.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string, accounts: any[], extra: any = {}) => ({ id, name: id, persona: "test persona", runtime: "chat", snapshots: { enabled: false }, projectInstructions: false, accounts, ...extra });
// What a Windows home carries: an envelope only DPAPI on the original account can open.
const DPAPI_ENVELOPE = JSON.stringify({ format: "crane-secrets", version: 1, algorithm: "dpapi-current-user", ciphertext: Buffer.from("not-decryptable-here").toString("base64") });
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function lockedHome(t: TestContext, roles = [role("coder", [{ id: "pool", use: "*" }], { model: "m" })]) {
  const { home, rolesDir } = tempHome(roles);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  new ProviderVault(home, { userHome: home }).add({ id: "keyed", name: "Keyed", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", key: "sk-test-aaaaaaaaaaaa1111", defaultModel: "m", models: ["m"] });
  const keysFile = join(home, "secrets", "keys.json");
  writeFileSync(keysFile, DPAPI_ENVELOPE);
  return { home, rolesDir, keysFile };
}

test("RL1 #1: an undecryptable keys.json no longer stops Crane; the key is locked and the store is not overwritten", async (t) => {
  const { home, rolesDir, keysFile } = lockedHome(t);
  const crane = new Crane({ home, rolesDir, userHome: home }); // used to throw "role coder: Secret store: unsupported …"
  t.after(() => crane.close());
  const slot = crane.agents.get("coder")!.pool.slots.find((s) => (s.cfg as any).poolKey);
  assert.ok(slot, "the locked key stays visible as a pool slot");
  assert.equal((slot!.cfg as any).credentialLocked, true);
  assert.equal(slot!.cfg.apiKey, undefined);
  const view: any = crane.vault.view(crane.vault.get("keyed")!);
  assert.equal(view.keys[0].credential, "locked");
  const probe = await crane.vault.test("keyed");
  assert.equal(probe.ok, false);
  assert.equal(probe.error, LOCKED_CREDENTIALS);
  // Writers keep failing closed: the encrypted original is never replaced.
  assert.throws(() => crane.changePool((v) => v.addKey("keyed", "sk-test-bbbbbbbbbbbb2222")), /Secret store/);
  assert.throws(() => writeSecrets(keysFile, { x: "y" }), /Secret store/);
  assert.equal(readFileSync(keysFile, "utf8"), DPAPI_ENVELOPE);
});

test("RL1 #1: a locked key fails as config (needs sign-in), never rests or marks the account", async () => {
  const pool = new AccountPool([{ id: "k", provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", credentialLocked: true } as any]);
  const err: any = await pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] }).catch((e) => e);
  assert.ok(err instanceof PoolError);
  assert.equal(err.attempts[0].kind, "config");
  assert.match(err.message, /无法在本机解密/);
  const st = pool.status()[0];
  assert.deepEqual(st.unsupported, []);
  assert.equal(st.disabled, undefined);
  assert.equal(st.cooldownMs, 0);
});

test("RL1 #1: role loading isolates a broken role; nothing loadable still throws", (t) => {
  const { home, rolesDir } = tempHome([role("good", [{ id: "a", provider: "openai", model: "m", keyOptional: true, baseUrl: "http://127.0.0.1:1/v1" }]),
    role("bad", [{ id: "a", use: "nope-provider" }])]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const failed: string[] = [];
  const roles = loadRoles(rolesDir, home, (id, e) => failed.push(`${id}: ${e.message}`));
  assert.deepEqual(roles.map((r) => r.id), ["good"]);
  assert.equal(failed.length, 1);
  assert.match(failed[0], /^bad: .*not in the key pool/);
  assert.throws(() => loadRoles(rolesDir, home), /not in the key pool/, "without a handler the old all-or-nothing contract stays");
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  assert.deepEqual([...crane.agents.keys()], ["good"]);
  assert.deepEqual(crane.roleLoadErrors.map((e) => e.id), ["bad"]);
  const only = tempHome([role("bad", [{ id: "a", use: "nope-provider" }])]);
  t.after(() => rmSync(only.home, { recursive: true, force: true }));
  assert.throws(() => new Crane({ home: only.home, rolesDir: only.rolesDir, userHome: only.home }), /not in the key pool/);
});

test("RL1 #1: gateway /v1/* answers a clear 401 auth error while the token store is locked (was 500)", async (t) => {
  const { home, rolesDir } = lockedHome(t);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  let status = 0, body = "";
  const res: any = { headersSent: false, writeHead(s: number) { status = s; this.headersSent = true; }, end(b?: string) { body = b ?? ""; } };
  const req: any = { url: "/v1/models", method: "GET", headers: { authorization: "Bearer crg_whatever" } };
  await crane.gateway.handleHttpRequest(req, res);
  assert.equal(status, 401);
  const parsed = JSON.parse(body);
  assert.equal(parsed.error.type, "auth_error");
  assert.equal(parsed.error.code, "credentials_locked");
  assert.match(parsed.error.message, /无法在本机解密/);
  assert.throws(() => crane.gateway.rotateToken(), (e: any) => e.status === 409 && e.code === "credentials_locked");
});

// ---- #2 / #3: plugin paths and missing plugin credentials ----

function writePlugin(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rl1-demo", version: "1.0.0", type: "module", main: "index.mjs" }));
  writeFileSync(join(dir, "index.mjs"), "export default { translateAndFetch: async () => ({ text: 'ok' }) };\n");
}

const plugin = (installDir: string): InstalledPlugin => ({
  id: "rl1-demo", kind: "provider-auth", name: "RL1 demo", version: "1.0.0", enabled: true,
  installDir, entryPath: join(installDir, "index.mjs"), source: { type: "local", path: installDir },
  riskStatus: "active", egressAllow: [], agents: ["*"], installedAt: 1, updatedAt: 1,
});

test("RL1 #2: installed.json gains CRANE_HOME-relative paths; a moved home still finds its plugin", (t) => {
  const home = tmp("crane-rl1-plug-");
  const moved = tmp("crane-rl1-moved-");
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(moved, { recursive: true, force: true }); });
  const dir = join(home, "plugins", "imported", "rl1-demo-x");
  writePlugin(dir);
  new PluginRegistry(home).recordInstall(plugin(dir));
  const saved = JSON.parse(readFileSync(join(home, "plugins", "installed.json"), "utf8")).plugins[0];
  assert.equal(saved.installDir, dir, "the absolute field keeps its meaning for old readers");
  assert.equal(saved.installRel, "plugins/imported/rl1-demo-x");
  assert.equal(saved.entryRel, "plugins/imported/rl1-demo-x/index.mjs");
  cpSync(home, moved, { recursive: true });
  rmSync(home, { recursive: true, force: true });
  const p = new PluginRegistry(moved).getInstalled("rl1-demo")!;
  assert.equal(p.installDir, join(moved, "plugins", "imported", "rl1-demo-x"));
  assert.equal(p.entryPath, join(moved, "plugins", "imported", "rl1-demo-x", "index.mjs"));
  assert.ok(existsSync(p.entryPath!));
});

test("RL1 #2: old absolute-only entries still load; a relative path cannot escape CRANE_HOME", (t) => {
  const home = tmp("crane-rl1-old-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "plugins"), { recursive: true });
  const old = { ...plugin("C:\\Users\\someone\\.crane\\plugins\\imported\\rl1-demo-x"), entryPath: "C:\\Users\\someone\\.crane\\plugins\\imported\\rl1-demo-x\\index.mjs" };
  writeFileSync(join(home, "plugins", "installed.json"), JSON.stringify({ version: 1, plugins: [old, { ...plugin("/x"), id: "escape", installRel: "../../etc", entryRel: "../../etc/x.mjs" }] }));
  const reg = new PluginRegistry(home);
  assert.equal(reg.getInstalled("rl1-demo")!.installDir, old.installDir);
  assert.equal(reg.getInstalled("rl1-demo")!.entryPath, old.entryPath);
  assert.equal(reg.getInstalled("escape")!.installDir, "/x");
});

test("RL1 #2: a plugin whose install path is gone reports plugin_missing instead of spawn ENOENT", async (t) => {
  const home = tmp("crane-rl1-gone-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const reg = new PluginRegistry(home);
  reg.recordInstall(plugin("C:\\Users\\someone\\.crane\\plugins\\imported\\rl1-demo-x"));
  const host = new PluginHost(home, reg);
  t.after(() => host.closeAll());
  const err: any = await host.completeAccount("rl1-demo", undefined, { model: "m", system: "", messages: [], tools: [] } as any).catch((e) => e);
  assert.ok(err instanceof HttpError);
  assert.doesNotMatch(err.message, /ENOENT/);
  assert.match(err.message, /not installed here or its install path is no longer valid/);
  assert.equal(classify(err).kind, "config");
});

test("RL1 #3: a missing plugin credential is auth/config, never model_not_found; re-saving clears old marks", async (t) => {
  const home = tmp("crane-rl1-cred-");
  const dir = join(home, "plugins", "local", "rl1-demo");
  writePlugin(dir);
  const reg = new PluginRegistry(home);
  reg.recordInstall(plugin(dir));
  const host = new PluginHost(home, reg);
  t.after(async () => {
    await host.closeAll();
    rmSync(home, { recursive: true, force: true });
  });
  const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
  const slot = { id: "acct", provider: "openai" as const, baseUrl: "http://127.0.0.1:1/v1", model: "auto", pluginAccount: { id: "rl1-demo", handle: "ph_000000000000abcd" } } as any;
  const stateFile = join(home, "state", "pool-x.json");
  const pool = new AccountPool([slot], { stateFile, runPlugin: (pid, handle, r, onDelta) => host.completeAccount(pid, handle, r, onDelta) });
  const err: any = await pool.complete(req).catch((e) => e);
  assert.ok(err instanceof PoolError);
  assert.equal(err.attempts[0].kind, "config", "was model_not_found (handle not found → 404)");
  assert.equal(err.attempts[0].status, 401);
  assert.match(err.attempts[0].message ?? "", /sign in again/);
  assert.deepEqual(pool.status()[0].unsupported, []);
  assert.equal(existsSync(stateFile) ? Object.keys(JSON.parse(readFileSync(stateFile, "utf8")).accounts?.acct?.unsupported ?? {}).length : 0, 0);
  assert.equal(host.credentialStates()("rl1-demo", "ph_000000000000abcd"), "missing");

  // A mark left by the old bug is lifted when the account's credentials are saved again.
  const ref = host.saveAccountSecret("rl1-demo", { token: "tok-1" }, "A", "fp-1");
  const marked = new AccountPool([{ ...slot, pluginAccount: { id: "rl1-demo", handle: ref.handle } }], { stateFile });
  (marked.slots[0] as any).st.unsupported = { auto: Date.now() + 86_400_000 };
  host.onAccountSaved = (pid, handle) => marked.clearUnsupported((cfg: any) => cfg.pluginAccount?.id === pid && cfg.pluginAccount?.handle === handle);
  assert.deepEqual(marked.status()[0].unsupported, ["auto"]);
  assert.equal(host.saveAccountSecret("rl1-demo", { token: "tok-2" }, "A", "fp-1").handle, ref.handle);
  assert.deepEqual(marked.status()[0].unsupported, []);
  assert.equal(host.credentialStates()("rl1-demo", ref.handle), "present");
});

test("RL1 #3: a locked plugin credential store says so and is still config", async (t) => {
  const home = tmp("crane-rl1-plock-");
  const dir = join(home, "plugins", "local", "rl1-demo");
  writePlugin(dir);
  const reg = new PluginRegistry(home);
  reg.recordInstall(plugin(dir));
  mkdirSync(join(home, "secrets"), { recursive: true });
  writeFileSync(join(home, "secrets", "plugin-accounts.json"), DPAPI_ENVELOPE);
  const host = new PluginHost(home, reg);
  t.after(async () => {
    await host.closeAll();
    rmSync(home, { recursive: true, force: true });
  });
  const err: any = await host.completeAccount("rl1-demo", "ph_000000000000abcd", { model: "m", system: "", messages: [], tools: [] } as any).catch((e) => e);
  assert.equal(err.status, 401);
  assert.equal(classify(err).kind, "config");
  assert.match(err.message, /无法在本机解密/);
  assert.equal(host.credentialStates()("rl1-demo", "ph_000000000000abcd"), "locked");
  assert.throws(() => readSecrets(join(home, "secrets", "plugin-accounts.json")), /Secret store/);
});

test("RL1 #6: the failed-turn error lists the tried accounts once", () => {
  const attempts = [{ accountId: "a", model: "m", kind: "config" as const }, { accountId: "b", model: "m", kind: "config" as const }];
  const exhausted = new PoolError(401, "all accounts failed (tried a:config, b:config): x", attempts, "exhausted");
  const text = turnErrorText(exhausted);
  assert.equal(text.split("a:config").length - 1, 1, text);
  assert.equal(turnErrorText(new PoolError(502, "stream broke", attempts, "server")), "stream broke [a:config, b:config]");
  assert.equal(turnErrorText(new Error("plain")), "plain");
});
