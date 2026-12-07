// iter-1203 P0-1（用户第 2 条）：角色可以钉住号池里的具体 Key / 账号（accounts[].credentials），Key 也可以「只给某个角色」。
// Key 被删除后，钉住它的角色什么都匹配不到，绝不放开到整个渠道（照 Magpie：gone is kept, matching nothing）。合成 Key，不调真实 LLM。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { tempHome } from "./helpers.ts";

const K1 = "sk-iter1203-role-pin-k1-aaaa";
const K2 = "sk-iter1203-role-pin-k2-bbbb";

function vault(t: TestContext) {
  const { home } = tempHome([]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const v = new ProviderVault(home);
  const p = v.add({ name: "relay", baseUrl: "http://127.0.0.1:1/v1", defaultModel: "m", key: K1, keyName: "K1" });
  const k2 = v.addKey(p.id, K2, "K2");
  return { v, pid: p.id, k1: p.keys[0].id, k2: k2.id, home };
}

const keysOf = (slots: any[]) => slots.map((s) => s.poolKey).sort();

test("credentials:[keyId] expands only that key; use 'prov#key' is the same", (t) => {
  const { v, pid, k1 } = vault(t);
  assert.deepEqual(keysOf(v.expand({ id: "x", use: pid, credentials: [k1] }, "r")), [k1]);
  assert.deepEqual(keysOf(v.expand({ id: "x", use: `${pid}#${k1}` }, "r")), [k1]);
  const slot = v.expand({ id: "x", use: pid, credentials: [k1] }, "r")[0];
  assert.equal(slot.credentials, undefined, "the pin is not copied into the slot config");
  assert.equal(slot.poolCredential, k1, "the slot says which credential it is");
});

test("a pinned key that was deleted matches nothing — never the rest of the channel", (t) => {
  const { v, pid, k1, k2 } = vault(t);
  v.removeKey(pid, k1);
  assert.deepEqual(v.expand({ id: "x", use: pid, credentials: [k1] }, "r"), []);
  assert.deepEqual(keysOf(v.expand({ id: "x", use: pid, credentials: [k1, k2] }, "r")), [k2], "the remaining pinned key still serves");
  // A keyless local channel pinned to a credential it does not have serves nothing either.
  const local = v.add({ name: "local", baseUrl: "http://127.0.0.1:2/v1", defaultModel: "m", keyOptional: true });
  assert.equal(v.expand({ id: "y", use: local.id }, "r").length, 1);
  assert.deepEqual(v.expand({ id: "y", use: local.id, credentials: ["kgone"] }, "r"), []);
});

test("use '*' is unchanged by pins elsewhere", (t) => {
  const { v, k1, k2 } = vault(t);
  assert.deepEqual(keysOf(v.expand({ id: "x", use: "*" }, "r")), [k1, k2].sort());
});

test("Key only:<role> — other roles, the gateway and bots do not see it; clearing it opens it again", (t) => {
  const { v, pid, k1, k2 } = vault(t);
  v.updateKey(pid, k2, { only: "writer" });
  assert.deepEqual(keysOf(v.expand({ id: "x", use: pid }, "coder")), [k1]);
  assert.deepEqual(keysOf(v.expand({ id: "x", use: pid }, "writer")), [k1, k2].sort());
  assert.deepEqual(keysOf(v.expand({ id: "x", use: pid })), [k1], "no role (gateway) does not see a role-only key");
  assert.deepEqual(keysOf(v.expand({ id: "x", use: pid, credentials: [k2] }, "coder")), [], "pinning cannot widen past only");
  assert.throws(() => v.updateKey(pid, k2, { only: "bad role!" } as any), /only/);
  v.updateKey(pid, k2, { only: null });
  assert.deepEqual(keysOf(v.expand({ id: "x", use: pid }, "coder")), [k1, k2].sort());
});

test("role files: credentials are validated, and the agent's pool holds only the pinned key", (t) => {
  const { home, rolesDir } = tempHome([]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pre = new ProviderVault(home);
  const p = pre.add({ id: "relay", name: "relay", baseUrl: "http://127.0.0.1:1/v1", defaultModel: "m", key: K1 });
  const k2 = pre.addKey(p.id, K2, "K2");
  const role = (id: string, accounts: any[]) => writeFileSync(`${rolesDir}/${id}.json`, JSON.stringify({ id, name: id, persona: "p", runtime: "chat", accounts }));
  role("bad", [{ id: "a", use: "relay", credentials: "not-a-list" }]);
  assert.throws(() => new Crane({ home, rolesDir, userHome: home }), /account\.credentials must be a list/, "a malformed pin is refused");
  rmSync(`${rolesDir}/bad.json`);
  role("bad2", [{ id: "a", use: "relay#has space" }]);
  assert.throws(() => new Crane({ home, rolesDir, userHome: home }), /invalid credential id/);
  rmSync(`${rolesDir}/bad2.json`);
  role("pinned", [{ id: "a", use: "relay", credentials: [k2.id] }]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  assert.deepEqual(crane.agent("pinned").pool.slots.map((s: any) => s.cfg.poolKey), [k2.id]);
  assert.deepEqual((crane.agent("pinned").role as any).poolBindings, ["relay"], "bindings stay provider ids");
  assert.deepEqual((crane.agent("pinned").role as any).poolCredentials, { relay: [k2.id] });
});
