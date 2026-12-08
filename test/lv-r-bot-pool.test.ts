// LV-R02：普通 PATCH /api/bots/:id 可以写 runtimeBinding，绕过 /compute 的号池校验（能钉角色专属 Key、未放行的渠道）。
// LV-R04：一键迁入号池后 Bot 仍保留自己的 Key 副本（hasBotApiKey:true），号池里删掉那把 Key 也收不回。
// 合成 Key、本机假上游，不调真实 LLM。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const K1 = "sk-lv-r-botpool-k1-1111";
const K_ROLE = "sk-lv-r-botpool-role-2222";
const BOT_KEY = "sk-lv-r-bot-own-key-3333";

async function rig(t: TestContext) {
  const hits: string[] = [];
  const s = createServer((req, res) => {
    hits.push(String(req.headers.authorization ?? "")); req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } })); });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  const url = `http://127.0.0.1:${(s.address() as any).port}/v1`;
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const p = crane.changePool((v: any) => v.add({ id: "relay", name: "Relay", protocol: "openai", baseUrl: url, key: K1, keyName: "K1", defaultModel: "m", models: ["m"], purpose: "bot" })); // 统一号池: a Bot-only channel
  const kRole = crane.changePool((v: any) => v.addKey("relay", K_ROLE, "role-only"));
  crane.changePool((v: any) => v.updateKey("relay", kRole.id, { only: "coder" }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close(); });
  const headers = { authorization: `Bearer ${devices.create("lv-r").token}`, "content-type": "application/json" };
  const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
  return { crane, api, url, hits, k1: p.keys[0].id as string, kRole: kRole.id as string };
}

test("LV-R02 PATCH /api/bots/:id 写 runtimeBinding 时与 /compute 同样校验号池绑定", async (t) => {
  const r = await rig(t);
  const bot = r.crane.bots.create({ kind: "api", name: "B", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  const patch = (runtimeBinding: unknown) => r.api(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ runtimeBinding }) });
  // 渠道还没对这个 Bot 放行：拒绝。
  const closed = await patch({ mode: "chat", credentialSource: "pool", poolProvider: "relay", poolModel: "m" });
  assert.equal(closed.status, 400, await closed.clone().text());
  assert.match((await closed.json() as any).error, /放行/);
  await r.api(`/api/pool/relay/bots`, { method: "POST", body: JSON.stringify({ botId: bot.id, allow: true }) });
  // 放行后仍不能钉角色专属的 Key。
  const roleOnly = await patch({ mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: r.kRole, poolModel: "m" });
  assert.equal(roleOnly.status, 400, await roleOnly.clone().text());
  // 形状不对的绑定也拒绝（与 /compute 同一个 validateBotRuntimeBinding）。
  const bad = await patch({ mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: "bad id" });
  assert.equal(bad.status, 400);
  assert.equal((r.crane.bots.get(bot.id)!.runtimeBinding as any).credentialSource, "none", "拒绝时绑定不变");
  // 合法的照常保存。
  const good = await patch({ mode: "chat", credentialSource: "pool", poolProvider: "relay", poolCredential: r.k1, poolModel: "m" });
  assert.equal(good.status, 200, await good.clone().text());
  assert.equal((r.crane.bots.get(bot.id)!.runtimeBinding as any).poolCredential, r.k1);
  // 不带 runtimeBinding 的普通改名不受影响。
  assert.equal((await r.api(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ name: "B2" }) })).status, 200);
});

test("LV-R04 一键迁入号池后清除 Bot 自身的 Key 副本：hasBotApiKey=false，号池删 Key 即收回", async (t) => {
  const r = await rig(t);
  const bot = r.crane.bots.create({ kind: "api", name: "Own", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: r.url }, hasBotApiKey: true } as any);
  r.crane.botRuntimeCredentials.setApiKey(bot.id, BOT_KEY);
  const res = await r.api(`/api/bots/${bot.id}/move-api-key-to-pool`, { method: "POST", body: JSON.stringify({ confirm: true }) });
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.equal(body.bot.hasBotApiKey, false, "响应里的 Bot 不再有自己的 Key");
  assert.equal(r.crane.botRuntimeCredentials.getApiKey(bot.id), undefined, "Bot 的 Key 副本已删除");
  assert.equal(r.crane.bots.get(bot.id)!.hasBotApiKey, false);
  // 迁入后照常能用（走号池里的那把 Key）。
  const out = await (await r.api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "hi" }) })).text();
  assert.match(out, /OK/);
  assert.equal(r.hits.at(-1), `Bearer ${BOT_KEY}`);
  // 号池删掉这把 Key：Bot 不再能用它（不会退回自己的副本）。
  const binding = r.crane.bots.get(bot.id)!.runtimeBinding as any;
  r.crane.changePool((v: any) => v.removeKey(binding.poolProvider, binding.poolCredential));
  const n = r.hits.length;
  await (await r.api(`/api/bots/${bot.id}/chat`, { method: "POST", body: JSON.stringify({ text: "again" }) })).text();
  assert.ok(!r.hits.slice(n).includes(`Bearer ${BOT_KEY}`), "删除后不应再用这把 Key 发请求");
});
