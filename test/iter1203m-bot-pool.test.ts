// iter-1203 P0-3（用户第 2 条「精确选用某个 API 配置」的 Bot 部分）：Bot 的凭据来源可以选「号池」，绑定渠道 / Key / 模型。
// 渠道默认不对 Bot 开放（Bot 隔离是有意设计：zero Code Vault fallback），要逐个放行（VaultProvider.botAllow）；
// Bot 专用 API 保留，并提供一键迁入号池（按 Key 指纹去重，响应不回显 Key）。合成 Key、本机假上游，不调真实 LLM。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { validateBotRuntimeBinding } from "../src/bot-compute.ts";

type H = (req: IncomingMessage, res: ServerResponse) => void;
async function up(t: TestContext, h: H) {
  const hits: string[] = [];
  const s = createServer((req, res) => { hits.push(String(req.headers.authorization ?? "")); req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits };
}
const ok = (text: string): H => (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 3, completion_tokens: 2 } })); };

const K1 = "sk-iter1203-botpool-k1-1111";
const K2 = "sk-iter1203-botpool-k2-2222";
const BOT_KEY = "sk-iter1203-bot-own-key-3333";

async function rig(t: TestContext, h: H) {
  const up1 = await up(t, h);
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const p = crane.changePool((v: any) => v.add({ id: "relay", name: "Relay", protocol: "openai", baseUrl: up1.url, key: K1, keyName: "K1", defaultModel: "m", models: ["m"], mode: "order", purpose: "bot" })); // 统一号池: only a Bot-only channel can be opened to a Bot
  const k2 = crane.changePool((v: any) => v.addKey("relay", K2, "K2"));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close(); });
  const headers = { authorization: `Bearer ${devices.create("iter1203m").token}`, "content-type": "application/json" };
  const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
  return { crane, api, up: up1, home: dirs.home, k1: p.keys[0].id as string, k2: k2.id as string };
}

const chat = async (api: (p: string, i?: RequestInit) => Promise<Response>, botId: string, text: string) => (await api(`/api/bots/${botId}/chat`, { method: "POST", body: JSON.stringify({ text }) })).text();

test("binding validation: credentialSource pool needs a channel; key and model ids are checked", () => {
  const b = validateBotRuntimeBinding({ mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: "k1a2b3c4", poolModel: "m" });
  assert.deepEqual(b, { mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: "k1a2b3c4", poolModel: "m" });
  assert.throws(() => validateBotRuntimeBinding({ mode: "chat", credentialSource: "pool" }), (e: any) => e.status === 400 && /poolProvider/.test(e.message));
  assert.throws(() => validateBotRuntimeBinding({ mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: "bad id" }), (e: any) => e.status === 400);
  assert.throws(() => validateBotRuntimeBinding({ mode: "chat", credentialSource: "pool", poolProvider: "relay", poolModel: "a b" }), (e: any) => e.status === 400);
});

test("a channel not opened to the Bot is refused (400 on save, no request upstream on a turn)", async (t) => {
  const r = await rig(t, ok("POOL"));
  const bot = r.crane.bots.create({ kind: "api", name: "Pool Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  const save = await r.api(`/api/bots/${bot.id}/compute`, { method: "PATCH", body: JSON.stringify({ runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "relay", poolModel: "m" } }) });
  assert.equal(save.status, 400);
  assert.match((await save.json() as any).error, /放行/);
  // Even a binding written behind the API's back is refused at run time, before any request.
  r.crane.bots.update(bot.id, { runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "relay", poolModel: "m" } } as any);
  const out = await chat(r.api, bot.id, "hi");
  assert.match(out, /放行/);
  assert.equal(r.up.hits.length, 0);
});

test("opened channel + pinned key: the Bot uses exactly that key, usage lands under bot-<id>, roles are unaffected", async (t) => {
  const r = await rig(t, ok("POOL"));
  const bot = r.crane.bots.create({ kind: "api", name: "Pool Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  const allow = await r.api(`/api/pool/relay/bots`, { method: "POST", body: JSON.stringify({ botId: bot.id, allow: true }) });
  assert.equal(allow.status, 200);
  assert.deepEqual(r.crane.vault.get("relay")!.botAllow, [bot.id]);
  const save = await r.api(`/api/bots/${bot.id}/compute`, { method: "PATCH", body: JSON.stringify({ runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: r.k2, poolModel: "m" } }) });
  assert.equal(save.status, 200);
  const out = await chat(r.api, bot.id, "hi");
  assert.match(out, /POOL/);
  assert.equal(r.up.hits.length, 1);
  assert.equal(r.up.hits[0], `Bearer ${K2}`, "the pinned key, not the channel's first key");
  const ledger = readdirSync(join(r.home, "usage")).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(r.home, "usage", f), "utf8")).join("");
  assert.match(ledger, new RegExp(`"role":"bot-${bot.id}"`));
  assert.deepEqual(r.crane.botModels(bot.id), ["m"]);
  // The list of channels for the Bot's picker shows opened ones only, with keys and accounts but never a key's value.
  const view = await (await r.api(`/api/bots/${bot.id}/pool-options`)).json() as any;
  assert.deepEqual(view.providers.map((p: any) => p.id), ["relay"]);
  assert.ok(!JSON.stringify(view).includes(K1) && !JSON.stringify(view).includes(K2));
  // Closing the channel again stops the Bot (no silent fallback).
  await r.api(`/api/pool/relay/bots`, { method: "POST", body: JSON.stringify({ botId: bot.id, allow: false }) });
  assert.match(await chat(r.api, bot.id, "again"), /放行/);
  assert.equal(r.up.hits.length, 1);
});

test("a pinned key that was deleted stops the Bot instead of widening to the channel's other keys", async (t) => {
  const r = await rig(t, ok("POOL"));
  const bot = r.crane.bots.create({ kind: "api", name: "Pool Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  await r.api(`/api/pool/relay/bots`, { method: "POST", body: JSON.stringify({ botId: bot.id, allow: true }) });
  r.crane.bots.update(bot.id, { runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: r.k2, poolModel: "m" } } as any);
  r.crane.changePool((v: any) => v.removeKey("relay", r.k2));
  const out = await chat(r.api, bot.id, "hi");
  assert.match(out, /不在号池/);
  assert.equal(r.up.hits.length, 0);
});

test("one-click move of the Bot's own API key into the pool (dedup by fingerprint, the key never echoed)", async (t) => {
  const r = await rig(t, ok("MOVED"));
  const bot = r.crane.bots.create({ kind: "api", name: "Own Key Bot", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: r.up.url }, hasBotApiKey: true } as any);
  r.crane.botRuntimeCredentials.setApiKey(bot.id, BOT_KEY);
  const res = await r.api(`/api/bots/${bot.id}/move-api-key-to-pool`, { method: "POST", body: JSON.stringify({ confirm: true }) });
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.ok(!raw.includes(BOT_KEY), "the key is never echoed");
  const body = JSON.parse(raw);
  const binding = body.bot.runtimeBinding;
  assert.equal(binding.credentialSource, "pool");
  const prov = r.crane.vault.get(binding.poolProvider)!;
  assert.deepEqual(prov.botAllow, [bot.id], "opened to this Bot only");
  assert.equal(prov.noStandIn, true, "kept out of roles' shared '*' pool");
  assert.equal(prov.keys.find((k) => k.id === binding.poolCredential)?.hint, BOT_KEY.slice(-4));
  assert.match(await chat(r.api, bot.id, "hi"), /MOVED/);
  assert.equal(r.up.hits.at(-1), `Bearer ${BOT_KEY}`);
  // Again: same fingerprint, no second copy.
  const again = await (await r.api(`/api/bots/${bot.id}/move-api-key-to-pool`, { method: "POST", body: JSON.stringify({ confirm: true }) })).json() as any;
  assert.equal(again.bot.runtimeBinding.poolCredential, binding.poolCredential);
  const copies = r.crane.vault.list().flatMap((p) => p.keys).filter((k) => k.hint === BOT_KEY.slice(-4));
  assert.equal(copies.length, 1);
  // Without confirm: refused.
  assert.equal((await r.api(`/api/bots/${bot.id}/move-api-key-to-pool`, { method: "POST", body: "{}" })).status, 400);
  // Roles' "*" pool does not pick the moved key up.
  assert.ok(!r.crane.agent("coder").pool.slots.some((s: any) => s.cfg.poolProvider === binding.poolProvider));
});
