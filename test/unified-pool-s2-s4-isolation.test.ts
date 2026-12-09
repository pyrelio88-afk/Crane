// 统一号池 S2–S4：运行时防串矩阵、用途锁定 API、Bot 的订阅 CLI 改用 Bot 专用 CLI 账号。
// Code 角色 / 本地网关 / 子智能体分流绝不拿到 Bot 专用的渠道或 CLI 账号；Bot 绝不拿到 Code 的渠道、CLI 账号或本机默认登录。
// 合成 Key、本机假上游，不调真实 LLM，不拉起真实 CLI。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { expandForBot, botOptions } from "../src/vault-bots.ts";
import { botPoolOptions } from "../src/bot-pool-routes.ts";
import { agentEnv } from "../src/runtimes/external.ts";
import { agentDef } from "../src/runtimes/catalog.ts";
import { botProfileDir } from "../src/bot-compute.ts";
import { botCliRuntime } from "../src/bot-cli-accounts.ts";
import { PURPOSE_LOCKED_MESSAGE } from "../src/pool-purpose.ts";

const CODE_KEY = "sk-unified-pool-code-1111", BOT_KEY = "sk-unified-pool-bot-2222";

async function rig(t: TestContext) {
  const hits: string[] = [];
  const up = createServer((req, res) => { hits.push(String(req.headers.authorization ?? "")); req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })); }); });
  await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(up.address() as any).port}/v1`;
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  crane.changePool((v: any) => v.add({ id: "codech", name: "Code 渠道", protocol: "openai", baseUrl: url, key: CODE_KEY, defaultModel: "m", purpose: "code" }));
  crane.changePool((v: any) => v.add({ id: "botch", name: "Bot 渠道", protocol: "openai", baseUrl: url, key: BOT_KEY, defaultModel: "m", purpose: "bot" }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); up.closeAllConnections?.(); up.close(); await crane.close(); });
  const headers = { authorization: `Bearer ${devices.create("unified-pool").token}`, "content-type": "application/json" };
  const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
  return { crane, api, hits, home: dirs.home };
}

test("防串矩阵 · channels: Code's \"*\" never holds a Bot channel; a role naming one is a config error; the gateway skips it", async (t) => {
  const r = await rig(t);
  const v = r.crane.vault;
  assert.deepEqual(v.expand({ id: "a", use: "*", model: "m" }, "coder").map((s: any) => s.poolProvider), ["codech"]);
  assert.throws(() => v.expand({ id: "a", use: "botch", model: "m" }, "coder"), (e: any) => e.status === 403 && /Bot 专用/.test(e.message));
  assert.throws(() => v.expand({ id: "a", use: "botch#x", model: "m" }, "coder"), (e: any) => e.code === "purpose_mismatch");
  assert.equal(r.crane.gateway.supportsProvider(v.get("botch")!), false);
  assert.equal(r.crane.gateway.supportsProvider(v.get("codech")!), true);
  assert.ok(!Object.values(v.foundModelGroups()).some((g) => g.providers.includes("botch")));
  // A role's pool picker cannot bind it either.
  await assert.rejects(r.crane.bindRolePool("coder", ["botch"]), (e: any) => e.status === 403);
  // The probe (测试连接) may reach either side: it joins no pool.
  assert.doesNotThrow(() => v.expand({ id: "probe", use: "botch", model: "m" }, undefined, "probe"));
});

test("防串矩阵 · channels: a Bot reaches only Bot channels opened to it, never Code's (even if a file says so)", async (t) => {
  const r = await rig(t);
  const bot = r.crane.bots.create({ kind: "api", name: "Pool Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  // Opening: Code channel refused, Bot channel fine.
  const no = await r.api("/api/pool/codech/bots", { method: "POST", body: JSON.stringify({ botId: bot.id, allow: true }) });
  assert.equal(no.status, 400);
  assert.match((await no.json() as any).error, /归 Code/);
  assert.equal((await r.api("/api/pool/botch/bots", { method: "POST", body: JSON.stringify({ botId: bot.id, allow: true }) })).status, 200);
  assert.deepEqual(botOptions(r.crane.vault, bot.id).map((p) => p.id), ["botch"]);
  assert.deepEqual(botPoolOptions(r.crane.vault, bot.id).closed, []); // Code channels are not even offered
  // A hand-edited botAllow on a Code channel still gets nothing.
  r.crane.vault.editProvider("codech", (p) => { p.botAllow = [bot.id]; });
  assert.throws(() => expandForBot(r.crane.vault, bot.id, { providerId: "codech" }), (e: any) => e.status === 403 && /归 Code/.test(e.message));
  assert.equal(expandForBot(r.crane.vault, bot.id, { providerId: "botch" })[0].apiKey, BOT_KEY);
  // Saving and running a pool binding to the Code channel: refused with the reason, no request upstream.
  const save = await r.api(`/api/bots/${bot.id}/compute`, { method: "PATCH", body: JSON.stringify({ runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "codech" } }) });
  assert.equal(save.status, 400);
  r.crane.bots.update(bot.id, { runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "codech" } } as any);
  const out = await (await r.api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "hi" }) })).text();
  assert.match(out, /归 Code/);
  assert.ok(!r.hits.includes(`Bearer ${CODE_KEY}`));
});

test("锁定：created with a side (HTTP requires it); any later change to the side is 409 with one message", async (t) => {
  const r = await rig(t);
  const ids = async () => ((await (await r.api("/api/pool")).json() as any).providers as Array<{ id: string }>).map((p) => p.id).sort();
  const idsBefore = await ids();
  // No silent default: a client that forgets the side gets 400 and nothing is written (a wrong default could only be undone by deleting).
  const missing = await r.api("/api/pool", { method: "POST", body: JSON.stringify({ name: "x", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1" }) });
  assert.equal(missing.status, 400);
  assert.deepEqual([(await missing.json() as any).code, await ids()], ["purpose_required", idsBefore]);
  const made = await r.api("/api/pool", { method: "POST", body: JSON.stringify({ name: "new bot", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", purpose: "bot" }) });
  const created = await made.json() as any;
  assert.deepEqual([made.status, created.purpose, typeof created.purposeSince], [200, "bot", "number"]);
  for (const patch of [{ purpose: "code" }, { purpose: "bot" }, { purposeNote: "migrated" }, { name: "n", purpose: "code" }]) {
    const res = await r.api(`/api/pool/${created.id}`, { method: "PATCH", body: JSON.stringify(patch) });
    assert.equal(res.status, 409, JSON.stringify(patch));
    assert.equal((await res.json() as any).error, PURPOSE_LOCKED_MESSAGE);
  }
  assert.equal((await r.api(`/api/pool/${created.id}`, { method: "PATCH", body: JSON.stringify({ name: "renamed" }) })).status, 200);
  assert.equal(r.crane.vault.get(created.id)?.purpose, "bot");
  assert.throws(() => r.crane.vault.editProvider("codech", (p) => { p.purpose = "bot"; }), (e: any) => e.status === 409);
  assert.throws(() => r.crane.vault.editProvider("codech", (p) => { delete p.purpose; }), (e: any) => e.status === 409);
  // A role's own channel is Code's; import links need a side too.
  assert.equal((await r.api("/api/pool", { method: "POST", body: JSON.stringify({ name: "own", baseUrl: "http://127.0.0.1:9/v1", owner: "coder", purpose: "bot" }) })).status, 400);
  const own = await (await r.api("/api/pool", { method: "POST", body: JSON.stringify({ name: "own", baseUrl: "http://127.0.0.1:9/v1", owner: "coder" }) })).json() as any;
  assert.equal(own.purpose, "code");
  const uri = "crane://import-provider?name=Imp&baseUrl=http%3A%2F%2F127.0.0.1%3A9%2Fv1&protocol=openai";
  assert.equal((await r.api("/api/pool/import-uri", { method: "POST", body: JSON.stringify({ uri }) })).status, 400);
  assert.deepEqual(await ids(), [...idsBefore, created.id, own.id].sort());
  assert.equal((await (await r.api("/api/pool/import-uri", { method: "POST", body: JSON.stringify({ uri, purpose: "bot" }) })).json() as any).purpose, "bot");
  // CLI accounts the same.
  assert.equal((await r.api("/api/provider-instances", { method: "POST", body: JSON.stringify({ agent: "codex", provision: false }) })).status, 400);
  const inst = await (await r.api("/api/provider-instances", { method: "POST", body: JSON.stringify({ agent: "codex", provision: false, purpose: "bot" }) })).json() as any;
  assert.equal(inst.purpose, "bot");
  const lock = await r.api(`/api/provider-instances/${inst.id}`, { method: "PATCH", body: JSON.stringify({ purpose: "code" }) });
  assert.deepEqual([lock.status, (await lock.json() as any).error], [409, PURPOSE_LOCKED_MESSAGE]);
});

test("moving a Bot's own key into the pool makes a Bot channel and never reuses a Code channel holding the same key", async (t) => {
  const r = await rig(t);
  const bot = r.crane.bots.create({ kind: "api", name: "Key Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiBaseUrl: r.crane.vault.get("codech")!.baseUrl, botApiModel: "m" } } as any);
  r.crane.botRuntimeCredentials.setApiKey(bot.id, CODE_KEY); // the same key the Code channel holds
  const res = await r.api(`/api/bots/${bot.id}/move-api-key-to-pool`, { method: "POST", body: JSON.stringify({ confirm: true }) });
  const body = await res.json() as any;
  assert.deepEqual([res.status, body.created], [200, true]);
  assert.notEqual(body.providerId, "codech");
  assert.equal(r.crane.vault.get(body.providerId)?.purpose, "bot");
  assert.deepEqual(r.crane.vault.get("codech")?.botAllow, undefined);
});

test("防串矩阵 · CLI accounts: Code never runs on a Bot-only account, the subagent router skips it, and the spawn gate refuses a mismatch", async (t) => {
  const r = await rig(t);
  const botInst = r.crane.providerInstances.create({ agent: "claude-code", displayName: "Bot CC", provision: false, profileDir: `${r.home}/bot-cc`, purpose: "bot", authStatus: "signed_in" });
  const codeInst = r.crane.providerInstances.create({ agent: "claude-code", displayName: "Code CC", provision: false, profileDir: `${r.home}/code-cc`, purpose: "code", authStatus: "signed_in" });
  await assert.rejects(r.crane.send("coder", "s1", "hi", { providerInstanceId: botInst.id }), (e: any) => e.status === 403 && /Bot 专用/.test(e.message));
  for (let i = 0; i < 3; i++) {
    const lease = r.crane.quotaAggregator.acquireAccountLease({ agent: "claude-code" });
    assert.equal(lease?.instance.id, codeInst.id);
    lease?.release();
  }
  const def = agentDef("claude-code")!;
  const role = { id: "x", envPassthrough: [] } as any;
  assert.throws(() => agentEnv(role, def, { kind: "external", agent: "claude-code", profileDir: `${r.home}/bot-cc`, consumer: "code", purpose: "bot" }), (e: any) => e.status === 403);
  assert.throws(() => agentEnv(role, def, { kind: "external", agent: "claude-code", profileDir: `${r.home}/code-cc`, consumer: "bot", purpose: "code" }), (e: any) => e.status === 403);
  assert.throws(() => agentEnv(role, def, { kind: "external", agent: "claude-code", consumer: "bot", purpose: "bot" }), (e: any) => e.status === 403); // never the default login
  assert.equal(agentEnv(role, def, { kind: "external", agent: "claude-code", profileDir: `${r.home}/bot-cc`, consumer: "bot", purpose: "bot" }).CLAUDE_CONFIG_DIR, `${r.home}/bot-cc`);
  assert.equal(agentEnv(role, def, { kind: "external", agent: "claude-code", profileDir: `${r.home}/code-cc`, consumer: "code", purpose: "code" }).CLAUDE_CONFIG_DIR, `${r.home}/code-cc`);
});

test("Bot 订阅 CLI: inherit (the default login, Code's) is refused on save, login and run; isolated runs on its own Bot-only account", async (t) => {
  const r = await rig(t);
  const bot = r.crane.bots.create({ kind: "api", name: "CLI Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  const inherit = { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code", cliProfileMode: "inherit" };
  const saved = await r.api(`/api/bots/${bot.id}/compute`, { method: "PATCH", body: JSON.stringify({ runtimeBinding: inherit }) });
  assert.equal(saved.status, 400);
  assert.match((await saved.json() as any).error, /归 Code/);
  assert.equal((await r.api(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ runtimeBinding: inherit }) })).status, 400);
  assert.equal((await r.api("/api/bots", { method: "POST", body: JSON.stringify({ kind: "api", name: "New", transport: "native", runtimeBinding: inherit }) })).status, 400);
  assert.ok(!r.crane.bots.list().some((b) => b.name === "New")); // refused creation leaves no Bot behind
  assert.equal((await r.api(`/api/bots/${bot.id}/compute/login-cli`, { method: "POST", body: JSON.stringify({ agent: "claude-code", cliProfileMode: "inherit", launch: false }) })).status, 400);
  // An old inherit binding (written before) stops at run time with the reason; nothing is spawned on the default login.
  r.crane.bots.update(bot.id, { runtimeBinding: inherit } as any);
  assert.throws(() => botCliRuntime(r.crane.providerInstances, r.crane.home, bot, r.crane.bots.get(bot.id)!.runtimeBinding as any), (e: any) => e.status === 503 && /归 Code/.test(e.message));

  // Isolated (also the default when unset): the binding names a Bot-only CLI account living in the Bot's own directory.
  const ok = await r.api(`/api/bots/${bot.id}/compute`, { method: "PATCH", body: JSON.stringify({ runtimeBinding: { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code" } }) });
  assert.equal(ok.status, 200);
  const binding = (await ok.json() as any).bot.runtimeBinding;
  assert.equal(binding.cliProfileMode, "isolated");
  const inst = r.crane.providerInstances.get(binding.subscriptionInstanceId)!;
  assert.deepEqual([inst.purpose, inst.agent, inst.profileDir], ["bot", "claude-code", botProfileDir(r.crane.home, bot.id, "claude-code")]);
  assert.deepEqual(botCliRuntime(r.crane.providerInstances, r.crane.home, bot, binding).profileDir, inst.profileDir);
  const login = await (await r.api(`/api/bots/${bot.id}/compute/login-cli`, { method: "POST", body: JSON.stringify({ agent: "claude-code", launch: false }) })).json() as any;
  assert.deepEqual([login.instanceId, login.profileDir, login.cliProfileMode], [inst.id, inst.profileDir, "isolated"]);
  // Code cannot run on it; and a Bot cannot be pointed at a Code account.
  await assert.rejects(r.crane.send("coder", "s2", "hi", { providerInstanceId: inst.id }), (e: any) => e.status === 403 && /Bot 专用/.test(e.message));
  const codeInst = r.crane.providerInstances.create({ agent: "claude-code", provision: false, profileDir: `${r.home}/code-cc2`, purpose: "code" });
  const cross = await r.api(`/api/bots/${bot.id}/compute`, { method: "PATCH", body: JSON.stringify({ runtimeBinding: { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code", subscriptionInstanceId: codeInst.id } }) });
  assert.equal(cross.status, 400);
  assert.match((await cross.json() as any).error, /归 Code/);
  r.crane.bots.update(bot.id, { runtimeBinding: { ...binding, subscriptionInstanceId: codeInst.id } } as any);
  assert.throws(() => botCliRuntime(r.crane.providerInstances, r.crane.home, bot, r.crane.bots.get(bot.id)!.runtimeBinding as any), (e: any) => e.status === 503 && /归 Code/.test(e.message));
});
