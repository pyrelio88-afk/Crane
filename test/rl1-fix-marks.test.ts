// RL1 复审修复 S-1/S-2（docs/architecture/PROGRESS.md「RL1 实测凭证 bug」复审修复，TASKS.md RL1-03，docs/reviews/RL1-review.md）：
// 「模型不支持」标记属于记录它时用的那份插件凭证。合成数据：假 handle、假 token、临时插件。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { AccountPool, PoolError } from "../src/accounts.ts";
import { pluginCredKey, reboundPluginAccounts } from "../src/pool-marks.ts";
import { tryReadSecrets } from "../src/security/secret-store.ts";
import type { InstalledPlugin } from "../src/plugins/registry.ts";
import { HttpError } from "../src/types.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "test persona", runtime: "chat", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "pool", use: "*" }], model: "auto" });
const OLD = "ph_000000000000aaaa";
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
const DAY = 86_400_000;

function upsert(crane: Crane, handle: string) {
  return crane.changePool((v) => v.upsertPluginAccount({
    id: "kiro", name: "Kiro", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", pluginId: "rl1-demo",
    handle, fp: "fp-1", accountLabel: "K1", models: ["auto", "other"], defaultModel: "auto",
  }));
}

function home(t: TestContext) {
  const h = tempHome([role("coder")]);
  t.after(() => rmSync(h.home, { recursive: true, force: true }));
  return h;
}

const pluginSlot = (crane: Crane) => crane.agents.get("coder")!.pool.slots.find((s) => (s.cfg as any).pluginAccount)!;
const savedState = (homeDir: string, slotId: string) =>
  JSON.parse(readFileSync(join(homeDir, "state", "pool-coder.json"), "utf8")).accounts[slotId];

test("RL1 S-1: old handle lost → re-import gets a new handle → the polluted mark is cleared and pool-*.json no longer blocks", (t) => {
  const { home: h, rolesDir } = home(t);
  let crane = new Crane({ home: h, rolesDir, userHome: h });
  upsert(crane, OLD); // bound to a handle whose credentials are not on this machine
  const slotId = pluginSlot(crane).cfg.id;
  // The pollution LIVE found: a legacy mark (no credential identity) left by the "handle not found → 404" bug.
  const pool = crane.agents.get("coder")!.pool;
  (pluginSlot(crane) as any).st.unsupported = { auto: Date.now() + DAY };
  pool.saveState();
  crane.close();

  crane = new Crane({ home: h, rolesDir, userHome: h });
  t.after(() => crane.close());
  assert.deepEqual(crane.agents.get("coder")!.pool.status().find((s) => s.id === slotId)!.unsupported, ["auto"], "a restart alone reads the mark back");

  // Re-import: the old entry is gone, so saving the credentials yields a new handle; upsert matches the account by fp.
  const ref = crane.pluginHost.saveAccountSecret("rl1-demo", { token: "tok-new" }, "K1", "fp-1", true);
  assert.notEqual(ref.handle, OLD);
  upsert(crane, ref.handle);
  const slot = pluginSlot(crane);
  assert.equal(slot.cfg.id, slotId, "same vault account, same slot id");
  assert.equal(pluginCredKey(slot.cfg), `rl1-demo:${ref.handle}`);
  assert.deepEqual(crane.agents.get("coder")!.pool.status().find((s) => s.id === slotId)!.unsupported, []);
  assert.deepEqual(savedState(h, slotId).unsupported, {}, "persisted state is cleared too");
  crane.close();

  const again = new Crane({ home: h, rolesDir, userHome: h });
  t.after(() => again.close());
  assert.deepEqual(again.agents.get("coder")!.pool.status().find((s) => s.id === slotId)!.unsupported, [], "restart keeps it cleared");
});

test("RL1 S-1: a model_not_found mark records its plugin credential; it survives a restart but not a new handle", async (t) => {
  const { home: h } = home(t);
  const stateFile = join(h, "state", "pool-x.json");
  const cfg = (handle: string) => ({ id: "kiro.a1", provider: "openai" as const, baseUrl: "http://127.0.0.1:1/v1", model: "other", pluginAccount: { id: "rl1-demo", handle } }) as any;
  const runPlugin = async () => { throw new HttpError(404, "model other does not exist"); };
  const first = new AccountPool([cfg(OLD)], { stateFile, runPlugin });
  const err = await first.complete({ ...req, model: "other" } as any).catch((e) => e);
  assert.ok(err instanceof PoolError);
  assert.equal(err.attempts[0].kind, "model_not_found");
  const st = JSON.parse(readFileSync(stateFile, "utf8")).accounts["kiro.a1"];
  assert.equal(st.unsupportedCred, `rl1-demo:${OLD}`);
  assert.deepEqual(Object.keys(st.unsupported), ["other"]);
  // Same credentials after a restart: the legitimate mark stays.
  assert.deepEqual(new AccountPool([cfg(OLD)], { stateFile }).status()[0].unsupported, ["other"]);
  // Different credentials (new handle): the mark no longer applies.
  assert.deepEqual(new AccountPool([cfg("ph_000000000000bbbb")], { stateFile }).status()[0].unsupported, []);
});

test("RL1 S-1: reboundPluginAccounts only reports accounts whose handle changed", () => {
  const before = [{ id: "kiro", accounts: [{ id: "a1", plugin: { id: "p", handle: "ph_1" } }, { id: "a2", plugin: { id: "p", handle: "ph_2" } }] }];
  const after = [{ id: "kiro", accounts: [{ id: "a1", plugin: { id: "p", handle: "ph_9" } }, { id: "a2", plugin: { id: "p", handle: "ph_2" } }, { id: "a3", plugin: { id: "p", handle: "ph_3" } }] }];
  assert.deepEqual([...reboundPluginAccounts(before, after)], ["p:ph_9"]);
  assert.deepEqual([...reboundPluginAccounts(after, after)], []);
});

function writeRefreshingPlugin(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rl1-demo", version: "1.0.0", type: "module", main: "index.mjs" }));
  // Answers and hands back refreshed credentials, as an OAuth plugin does when it renews an access token.
  writeFileSync(join(dir, "index.mjs"), "export default { translateAndFetch: async () => ({ text: 'ok', refreshedCreds: { token: 'tok-refreshed' } }) };\n");
}

const plugin = (installDir: string): InstalledPlugin => ({
  id: "rl1-demo", kind: "provider-auth", name: "RL1 demo", version: "1.0.0", enabled: true,
  installDir, entryPath: join(installDir, "index.mjs"), source: { type: "local", path: installDir },
  riskStatus: "active", egressAllow: [], agents: ["*"], installedAt: 1, updatedAt: 1,
});

test("RL1 S-2: an OAuth auto-refresh keeps legitimate model marks; a user save still clears them", async (t) => {
  const { home: h, rolesDir } = home(t);
  const crane = new Crane({ home: h, rolesDir, userHome: h });
  t.after(() => crane.close());
  const dir = join(h, "plugins", "local", "rl1-demo");
  writeRefreshingPlugin(dir);
  crane.plugins.recordInstall(plugin(dir));
  const ref = crane.pluginHost.saveAccountSecret("rl1-demo", { token: "tok-1" }, "K1", "fp-1");
  upsert(crane, ref.handle);
  const slot = pluginSlot(crane);
  (slot as any).st.unsupported = { other: Date.now() + DAY };
  (slot as any).st.unsupportedCred = pluginCredKey(slot.cfg);
  crane.agents.get("coder")!.pool.saveState();

  const reply = await crane.pluginHost.completeAccount("rl1-demo", ref.handle, { ...req, model: "auto" } as any);
  assert.equal(reply.text, "ok");
  const stored = JSON.parse(tryReadSecrets(join(h, "secrets", "plugin-accounts.json")).secrets[`rl1-demo:${ref.handle}`]);
  assert.equal(stored.payload.token, "tok-refreshed", "the refresh was written (host-worker invokeStream → updateAccountSecret)");
  assert.deepEqual(crane.agents.get("coder")!.pool.status().find((s) => s.id === slot.cfg.id)!.unsupported, ["other"], "refresh must not lift the mark");
  assert.deepEqual(Object.keys(savedState(h, slot.cfg.id).unsupported), ["other"]);

  // The user saving the credentials again (same fp → same handle) is still a reason to lift it.
  assert.equal(crane.pluginHost.saveAccountSecret("rl1-demo", { token: "tok-2" }, "K1", "fp-1").handle, ref.handle);
  assert.deepEqual(crane.agents.get("coder")!.pool.status().find((s) => s.id === slot.cfg.id)!.unsupported, []);
  await crane.pluginHost.closeAll();
});
