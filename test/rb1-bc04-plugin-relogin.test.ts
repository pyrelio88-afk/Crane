// RB1 / BC-04（BUG-AUDIT-CORE.md，改写自 bc-plugin-disabled.ts）：插件（OAuth）账号吃过一次 401 被禁用后，
// 用户重新登录（saveAccountSecret 按 fp 命中同一个 handle，onAccountSaved reason "user"）就解除禁用，运行中和重启后都可用。
// 修复前：onAccountSaved 只清 unsupported 标记，disabled 一直保留；重启后 loadState 也拿不到插件槽位的 Key 指纹去解除。
// 后台续期（reason "refresh"）不解除。合成数据：本机假插件、假 token。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { AccountPool, classify } from "../src/accounts.ts";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { PluginHost } from "../src/plugins/host-worker.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { liftPluginAccount } from "../src/pool-reset.ts";
import { HttpError } from "../src/types.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `rb1-bc04-${p}`));
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

test("BC-04 (real plugin worker): a 401-disabled plugin account works again after the user signs in, live and after restart", async (t) => {
  const home = tmp("h-");
  const dir = join(home, "plugins", "local", "oauth-demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "oauth-demo", version: "1.0.0", type: "module", main: "index.mjs" }));
  writeFileSync(join(dir, "index.mjs"), `export default { async translateAndFetch(ctx, req, creds) {
  if (creds?.token !== "fresh") throw Object.assign(new Error("401 Unauthorized: token expired"), { status: 401 });
  return { text: "ok" }; } };`);
  const reg = new PluginRegistry(home);
  reg.recordInstall({ id: "oauth-demo", kind: "provider-auth", name: "d", version: "1.0.0", enabled: true, installDir: dir, entryPath: join(dir, "index.mjs"),
    source: { type: "local", path: dir }, riskStatus: "active", egressAllow: [], agents: ["*"], installedAt: 1, updatedAt: 1 } as any);
  const host = new PluginHost(home, reg);
  t.after(() => host.closeAll());
  const ref = host.saveAccountSecret("oauth-demo", { token: "expired" }, "me", "fp-me");
  const slot = { id: "r.p.a1", provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", poolProvider: "p", poolAccount: "a1", pluginAccount: { id: "oauth-demo", handle: ref.handle } } as any;
  const stateFile = join(home, "state", "pool-r.json");
  const run = (pid: string, h: string, r: any, d: any) => host.completeAccount(pid, h, r, d);
  const pool = new AccountPool([slot], { stateFile, runPlugin: run });
  // The same wiring as engine.ts: a user save lifts the account everywhere.
  host.onAccountSaved = (pid, handle, reason) => { if (reason === "user") liftPluginAccount({ agents: new Map([["r", { pool }]]) }, pid, handle); };

  const e1: any = await pool.complete(req).catch((e: any) => e);
  assert.equal(e1?.attempts?.[0]?.kind, "auth");
  assert.ok(pool.status()[0].disabled, "401 disables the account");

  const again = host.saveAccountSecret("oauth-demo", { token: "fresh" }, "me", "fp-me"); // the user signs in again
  assert.equal(again.handle, ref.handle, "re-sign-in keeps the handle");
  assert.equal((await pool.complete(req)).text, "ok", "live pool: usable again");
  const fresh = new AccountPool([slot], { stateFile, runPlugin: run });
  assert.equal((await fresh.complete(req)).text, "ok", "after restart: usable again");
});

const role = { id: "coder", name: "coder", persona: "p", runtime: "chat", model: "m", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "pool", use: "*" }] };

function pluginHome(t: TestContext) {
  const { home, rolesDir } = tempHome([role]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  new ProviderVault(home, { userHome: home }).add({ id: "plug", name: "Plug", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", keyOptional: true, defaultModel: "m", models: ["m"] });
  const open = () => { const c = new Crane({ home, rolesDir, userHome: home }); t.after(() => c.close()); return c; };
  const crane = open();
  crane.changePool((v) => v.upsertPluginAccount({ id: "plug", name: "Plug", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", pluginId: "rb1-demo", handle: "ph_000000000000cccc", accountLabel: "P", models: ["m"], defaultModel: "m" }));
  const pluginSlot = (c: Crane) => c.agents.get("coder")!.pool.slots.find((s) => (s.cfg as any).pluginAccount)!;
  return { crane, open, pluginSlot };
}

test("BC-04 (engine wiring): onAccountSaved reason \"user\" lifts the role-pool disable and it stays lifted after restart; \"refresh\" does not", async (t) => {
  const { crane, open, pluginSlot } = pluginHome(t);
  const pool = crane.agents.get("coder")!.pool;
  const disable = () => pool.penalize(pluginSlot(crane), "m", classify(new HttpError(401, "401 Unauthorized: token expired")));
  disable();
  assert.ok(pluginSlot(crane).st.disabled, "401 disables the plugin slot");

  crane.pluginHost.onAccountSaved?.("rb1-demo", "ph_000000000000cccc", "refresh");
  assert.ok(pluginSlot(crane).st.disabled, "a background token refresh keeps the disable");

  crane.pluginHost.onAccountSaved?.("rb1-demo", "ph_000000000000cccc", "user");
  assert.equal(pluginSlot(crane).st.disabled, undefined, "a user sign-in lifts it");
  crane.close();
  assert.equal(pluginSlot(open()).st.disabled, undefined, "and it is still lifted after a restart");
});
